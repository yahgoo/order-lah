// B6b REHEARSAL mode: one full turn against THIS Mac, offline, using the
// approved recorded clips and the fixed approved lines mirrored verbatim from
// app/src/api/mock.ts. It is a rehearsal, NOT live: no Plaud capture, no mic,
// no real ASR, no NPC text call, no GPU. This module reads only the directory
// named by REHEARSAL_CLIPS_DIR and performs zero network work. Every provider
// method here refuses loudly if anything ever tries to call one.
//
// Clip identity is the sha256 in the code manifest below: a file is used ONLY
// if its digest matches exactly. A missing or hash-mismatched clip makes the
// affected turn an honest "partial" with missingAudio — never a substitute.
// Serving rides the existing signed-link machinery (src/audioRoute.ts): the
// link is HMAC-signed, short-lived and absolute when PUBLIC_BASE_URL is set.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { clipAudioId, sniffAudioContentType, type AudioUrlSigner } from "./audioRoute";
import { StubFailure, type Providers } from "./providers";
import type { MemoryStore, SessionRecord, TurnRecord } from "./store";
import type { Line, LineSource, MissingAudio, PlayerClassification, TurnResult } from "./types";
import { classifyPlayerInput } from "./classify";

// Verbatim from app/src/api/mock.ts — these are the fixed approved lines.
// The Hokkien text values are the pending-validation placeholders already in
// the mock; NO new Hokkien wording is invented here.
const JOLLY_ORDER_TEXT = "[Hokkien order line pending validation - the order is kopi kosong]";
const INTERPRET_TEXT = "[Hokkien interpretation pending validation]";
const JOLLY_ORDER_SUB = "I want one kopi kosong.";
const KOYIBOY_GLOSS = "He says the coffee has no sugar. Not no coffee.";
const JOLLY_WHERE_SUB = "Where's my kopi?";
const AH_BENG_EN = "EMPTY CUP?! Kosong means no sugar, you know!";
const AH_LIAN_EN = "Brilliant service. I love my invisible coffee.";
const KOPIBOY_ASIDE = "Boss, omg angry already.";
const AH_BENG_EMOTION = "[furious, shouting at a careless worker]";
const AH_LIAN_EMOTION = "[sarcastic, amused, mocking]";
// Fixed approved player line, exactly as the mock represents the player's
// spoken turn. No capture, no ASR: rehearsal always "hears" this line.
const PLAYER_TEXT = "ai simi";
// Recorded clips in rehearsal keep the mock's existing source badge value.
const CLIP_SOURCE: LineSource = "mock";

export interface RehearsalClipSpec {
  role: string;
  fileName: string;
  sha256: string;
}

// The role manifest. Scene 1/2 digests are the ones Sum fixed; the other four
// are the sha256 of the matching files in app/assets/audio (read-only, 27 Nov).
export const REHEARSAL_CLIP_MANIFEST: readonly RehearsalClipSpec[] = [
  { role: "s1-jolly-order", fileName: "jolly-order-v3.m4a", sha256: "21f7141129b258c0467e67a8a0e284538e66e485b26c5cbc866ef01e57e54592" },
  { role: "s2-jolly-wheres-my-kopi", fileName: "jolly-wheres-my-kopi-v3.m4a", sha256: "58b64d8b46cfbc35f040aa49a97c6a086040cddbd8c88bfcbe5d6c3c4e9863ff" },
  { role: "s3-ahbeng-english", fileName: "scene3-beng-english.m4a", sha256: "5209a8cf8c321ec39204cf1fe58d41c475deafb8b2012cb0c1c606e5ddefa0e0" },
  { role: "s3-kopiboy-beng-hokkien", fileName: "scene3-kopiboy-beng.m4a", sha256: "e9f0cd08f7a5695e9534b360822b58f17b2b6fe97f6d07ec9457aaa571c428ec" },
  { role: "s4-ahlian-english", fileName: "scene4-lian-english.m4a", sha256: "6347391f942839a52b6ba80919afa9b618d9daef7af3e55ce86243e0871e1a8d" },
  { role: "s4-kopiboy-lian-hokkien", fileName: "scene4-kopiboy-lian.m4a", sha256: "1a83e0d36fb50ea6ceafd84383f2f5a157eaf10415f58760fc27df09baed099e" },
];

export interface RehearsalClip extends RehearsalClipSpec {
  bytes: Uint8Array;
}

export interface RehearsalBundle {
  // Only clips whose file digest matched the manifest, keyed by role.
  clips: Map<string, RehearsalClip>;
  // Roles with no matching-by-hash file in the directory (missing or altered).
  missingRoles: string[];
}

// Load and verify the clips. Fail closed: rehearsal without a configured
// directory is a startup refusal, never a silent stub fallback.
export function loadRehearsalClips(dir: string): RehearsalBundle {
  if (dir === "") {
    throw new Error("REHEARSAL_MODE=YES but REHEARSAL_CLIPS_DIR is not set — refusing to start (fail closed)");
  }
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    names = [];
  }
  const bySha = new Map<string, { name: string; bytes: Uint8Array }>();
  for (const name of names) {
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const bytes = new Uint8Array(readFileSync(full));
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (!bySha.has(sha)) bySha.set(sha, { name, bytes });
  }
  const clips = new Map<string, RehearsalClip>();
  const missingRoles: string[] = [];
  for (const spec of REHEARSAL_CLIP_MANIFEST) {
    const hit = bySha.get(spec.sha256);
    if (hit === undefined) {
      missingRoles.push(spec.role);
      console.log(`[rehearsal] clip unavailable role=${spec.role} expected=${spec.sha256} — turns needing it end partial, never substituted`);
      continue;
    }
    clips.set(spec.role, { ...spec, fileName: hit.name, bytes: hit.bytes });
  }
  return { clips, missingRoles };
}

// The signed route's byte backing for rehearsal: ids derived from the matched
// file names, content type sniffed from the bytes themselves.
export function makeRehearsalAudioSource(bundle: RehearsalBundle) {
  const byId = new Map<string, { bytes: Uint8Array; contentType: string }>();
  for (const clip of bundle.clips.values()) {
    byId.set(clipAudioId(clip.fileName), {
      bytes: clip.bytes,
      contentType: sniffAudioContentType(clip.bytes) ?? "application/octet-stream",
    });
  }
  return {
    async lookup(id: string) {
      return byId.get(id) ?? null;
    },
  };
}

// Provider set wired in rehearsal: every method refuses loudly. The rehearsal
// turn never calls one; a call would mean a wiring bug, and that must fail
// the turn visibly instead of touching any provider.
export function makeRehearsalProviders(): Providers {
  const refuse = (name: string): never => {
    throw new StubFailure("rehearsal_unused", `REHEARSAL never calls ${name} — fixed lines and recorded clips only`);
  };
  return {
    calls: { capture: 0, asr: 0, npc: 0, englishTts: 0, englishTtsSynth: 0, interpret: 0, hokkienTts: 0 },
    capture: { async fetchNewest() { return refuse("plaud capture"); } },
    asr: { async transcribe() { return refuse("MERaLiON ASR"); } },
    npc: { async reply() { return refuse("live NPC text"); } },
    englishTts: { async synth() { return refuse("live English TTS"); } },
    interpreter: { async interpret() { return refuse("live interpreter"); } },
    hokkienTts: { async synth() { return refuse("GPU Hokkien TTS"); } },
  };
}

export interface RehearsalTurnDeps {
  bundle: RehearsalBundle;
  signer: AudioUrlSigner;
  store: MemoryStore;
}

// A clip only yields a link when its bytes are manifest-matched AND the
// signer actually issues (secret configured) — never an unsigned path.
function clipLink(deps: RehearsalTurnDeps, role: string): string | null {
  const clip = deps.bundle.clips.get(role);
  if (clip === undefined) return null;
  return deps.signer.sign(clipAudioId(clip.fileName));
}

function line(
  base: Pick<Line, "speaker" | "language" | "text" | "englishSubtitle">,
  url: string | null,
  extra?: Partial<Line>,
): Line {
  return { emotion: null, audioUrl: url, source: CLIP_SOURCE, ...base, ...extra };
}

// The four-scene script, mirroring app/src/api/mock.ts structure and line
// fields exactly (minus caption, which rehearsal does not add).
function sceneLines(deps: RehearsalTurnDeps, scene: number): { lines: Line[]; missing: MissingAudio[] } {
  const missing: MissingAudio[] = [];
  const clipLine = (role: string, base: Pick<Line, "speaker" | "language" | "text" | "englishSubtitle">, extra?: Partial<Line>): Line => {
    const url = clipLink(deps, role);
    if (url === null) {
      missing.push(base.language === "english" ? "english" : "hokkien");
    }
    return line(base, url, extra);
  };
  if (scene === 1) {
    return {
      lines: [
        clipLine("s1-jolly-order", { speaker: "jolly", language: "hokkien", text: JOLLY_ORDER_TEXT, englishSubtitle: JOLLY_ORDER_SUB }),
        line({ speaker: "kopiboy", language: "english", text: KOYIBOY_GLOSS, englishSubtitle: KOYIBOY_GLOSS }, null),
      ],
      missing,
    };
  }
  if (scene === 2) {
    return {
      lines: [
        clipLine("s2-jolly-wheres-my-kopi", { speaker: "jolly", language: "hokkien", text: INTERPRET_TEXT, englishSubtitle: JOLLY_WHERE_SUB }),
      ],
      missing,
    };
  }
  if (scene === 3) {
    return {
      lines: [
        clipLine("s3-ahbeng-english", { speaker: "ahbeng", language: "english", text: AH_BENG_EN, englishSubtitle: AH_BENG_EN }, { emotion: AH_BENG_EMOTION }),
        line({ speaker: "kopiboy", language: "english", text: KOPIBOY_ASIDE, englishSubtitle: KOPIBOY_ASIDE }, null, { aside: true }),
        clipLine("s3-kopiboy-beng-hokkien", { speaker: "kopiboy", language: "hokkien", text: INTERPRET_TEXT, englishSubtitle: "" }, { interprets: "ahbeng", sourceText: AH_BENG_EN }),
      ],
      missing,
    };
  }
  return {
    lines: [
      clipLine("s4-ahlian-english", { speaker: "ahlian", language: "english", text: AH_LIAN_EN, englishSubtitle: AH_LIAN_EN }, { emotion: AH_LIAN_EMOTION }),
      clipLine("s4-kopiboy-lian-hokkien", { speaker: "kopiboy", language: "hokkien", text: INTERPRET_TEXT, englishSubtitle: "" }, { interprets: "ahlian", sourceText: AH_LIAN_EN }),
    ],
    missing,
  };
}

// The rehearsal turn: statuses mirror the other branches so pollers see the
// same stages; the result is built from the fixed script, never a provider.
export async function handleRehearsalTurn(
  deps: RehearsalTurnDeps,
  session: SessionRecord,
  turn: TurnRecord,
): Promise<void> {
  const { store } = deps;
  const turnId = turn.turnId;
  const scene = turn.scene;
  store.setStatus(turnId, "npc");
  store.setStatus(turnId, "interpret");
  store.setStatus(turnId, "tts");
  const { lines, missing } = sceneLines(deps, scene);
  const classification: PlayerClassification = classifyPlayerInput(PLAYER_TEXT);
  store.appendMemory(session.sessionId, {
    scene,
    turnId,
    playerText: PLAYER_TEXT,
    classification,
    english: lines[0]?.englishSubtitle ?? "",
    emotion: "neutral",
    at: new Date().toISOString(),
  });
  const result: TurnResult = {
    playerText: PLAYER_TEXT,
    playerLanguage: "hokkien",
    lines,
    scene,
    stub: false,
    rehearsal: true,
  };
  // Same contract as every other branch: any missing clip audio is terminal
  // partial with the languages named; a fully-clipped turn is done.
  if (missing.length > 0) {
    store.finish(turnId, { status: "partial", result, missingAudio: missing });
  } else {
    store.finish(turnId, { status: "done", result });
  }
}
