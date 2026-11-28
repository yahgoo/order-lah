// The LIVE NPC turn branch, reached only when pipeline.liveEnabled is true.
// This module makes NO network call, reads NO secret and constructs NO
// provider: the live Inworld NPC provider is injected by server.ts behind the
// closed gate (LIVE_ENABLED + LIVE_PAID_CALLS opt-in + spend config), branded
// here, and every provider call still passes through the existing spend gate
// inside that client (reserve -> one attempt -> settle/release). Without a
// branded provider set this fails closed with an explicit live_refused error;
// stub output is NEVER silently substituted and served as live.

import fs from "node:fs";
import path from "node:path";
import { clipAudioId, type AudioUrlSigner } from "./audioRoute";
import { classifyPlayerInput } from "./classify";
import {
  APPROVED_STUB_LINES,
  HOKKIEN_PLACEHOLDER,
  LIVE_APPROVED_PLAYER_TEXT,
  type RecordedEnglishClip,
  stubTurnResult,
} from "./fixtures";
import { StubFailure, httpStatusFromText, type AsrProvider, type CaptureProvider, type EnglishTtsProvider, type NpcTextProvider, type Providers } from "./providers";
import { npcForScene } from "./personas";
import type { LiveTurnBill, TurnMoney } from "./livePricing";
import type { LiveTurnLimitState } from "./liveTurnLimit";
import type { MemoryStore, SessionRecord, TurnRecord } from "./store";
import type { ErrorCode, Line, LineSource, LiveTurnResult, MissingAudio, Speaker } from "./types";

// B5 GPU (Nosana) Hokkien voice, reached ONLY when the server injects an
// attempt AND the separate GPU paid-call opt-in is open. Declared structurally
// so this module imports no GPU code: with no injection there is no path to
// the subsystem at all. A placeholder Hokkien line is NEVER sent to a billable
// GPU, and nothing here can relabel missing audio as served.
export interface LiveGpuVoiceResult {
  // Non-null only when the GPU run's sink issued a real signed link (B5b A).
  audioUrl: string | null;
  servable: boolean;
  facts: { durationMs: number; sampleRate: number; peak: number };
}
export interface LiveGpuVoiceAttempt {
  synthesizeHokkien(seed: string, text: string): Promise<LiveGpuVoiceResult>;
}

export interface LiveTurnDeps {
  store: MemoryStore;
  providers: Providers;
  // Source-backed exact-match clip map (server filters to existing files).
  recordedClips: readonly RecordedEnglishClip[];
  // The server's LIVE_PAID_CALLS opt-in, resolved at startup. The live branch
  // runs only when this is true — a closed opt-in is a fail-closed refusal
  // even if a live provider set was somehow injected.
  paidCallsEnabled: boolean;
  // B5: injected ONLY behind the GPU gate (NOSANA_PAID_CALLS === "YES" plus a
  // complete GPU config). Absent = gate closed = zero GPU calls, zero GPU spend.
  hokkienVoice?: LiveGpuVoiceAttempt;
  // B5b A: the signed-link issuer (src/audioRoute.ts). Absent, or issuing
  // nothing (AUDIO_URL_SECRET unset), leaves the pre-B5b behavior: the clip's
  // own approved recorded URL and an unservable Hokkien line.
  audioSigner?: AudioUrlSigner;
  // B7 live NPC chain, injected ONLY behind the LIVE_NPC + LIVE_PAID_CALLS
  // gates: pinned Plaud recording -> hosted MERaLiON ASR (capture + asr) and
  // Inworld English voice (liveEnglishTts). Absent = the pre-B7 behavior
  // stays: the fixed approved player text and recorded-clip matching. Stub
  // providers are never substituted for these — handleLiveTurn only uses what
  // the gated server built.
  liveCapture?: CaptureProvider;
  liveAsr?: AsrProvider;
  liveEnglishTts?: EnglishTtsProvider;
  // B8: ONE reservation of the summed leg bounds before the first paid call,
  // one turn in flight, settle at the bound for dispatched legs, release only
  // when nothing was dispatched (src/livePricing.ts). Absent = pre-B8 test
  // wiring where the clients hold their own spend store.
  turnMoney?: TurnMoney;
  // B8 one-turn cap (src/liveTurnLimit.ts): the in-memory count taken when
  // this turn's money reservation succeeds, BEFORE the first provider call.
  // Absent = test-seam wiring without a cap; production startup always
  // supplies it (an unset/invalid LIVE_TURN_LIMIT arrives as a refuse-all
  // state, not as absence).
  liveTurnLimit?: LiveTurnLimitState;
  // B8 fix 2: the per-leg safe log sink (src/safeLog.ts appends these lines
  // synchronously to the code-written file). Absent = console (offline tests
  // only). Raw stdout/stderr is never the delivery path in production.
  safeLog?: (line: string) => void;
}

// Brand marking a provider set whose npc is the server-built LIVE provider.
// Non-enumerable, so a spread copy of the providers object neither carries
// nor forges the brand.
//
// IN-PROCESS GUARD, NOT A SECURITY BOUNDARY: the brand only prevents
// accidental misuse inside this process (a copied or hand-assembled provider
// set is not treated as live). Any code in this process may still call
// makeLiveNpcProviders to mint a brand — the symbol itself is private to this
// module, the helpers are not. What actually protects a billable call is the
// default-closed LIVE_PAID_CALLS opt-in plus the spend gate inside the client.
const LIVE_NPC_BRAND: unique symbol = Symbol("orderlah.liveNpcProviders");

export function makeLiveNpcProviders(stubs: Providers, liveNpc: NpcTextProvider): Providers {
  const providers: Providers = { ...stubs, npc: liveNpc };
  Object.defineProperty(providers, LIVE_NPC_BRAND, { value: true, enumerable: false });
  return providers;
}

export function isLiveNpcProviders(providers: Providers): boolean {
  // `in` on a unique symbol: no cast needed, and a spread copy never has it.
  return LIVE_NPC_BRAND in providers;
}

// A clip only serves if its file actually exists in the statically served
// audio dir; a mapping pointing at nothing can never yield an audioUrl.
export function filterExistingClips(clips: readonly RecordedEnglishClip[], audioDir: string): RecordedEnglishClip[] {
  return clips.filter((c) => fs.existsSync(path.join(audioDir, c.fileName)));
}

// Exact `===` lookup on speaker + English text. NO fuzzy matching, NO
// normalization: recorded audio is never attached to different words.
export function clipForLine(
  clips: readonly RecordedEnglishClip[],
  speaker: Line["speaker"],
  english: string,
): RecordedEnglishClip | null {
  return clips.find((c) => c.speaker === speaker && c.english === english) ?? null;
}

/**
 * B5b A: the URL a live English line carries. With a signer configured and
 * issuing (AUDIO_URL_SECRET set), the clip is handed out as a short-lived
 * signed link to GET /audio/<id> — no custom header, any player can fetch it.
 * Without one, the clip keeps its pre-B5b approved recorded URL, which the
 * unauthenticated static route has always served; that fallback is stated
 * here rather than hidden, because it is the reason AUDIO_URL_SECRET must be
 * set for any LAN-exposed deployment.
 */
export function clipServingUrl(signer: AudioUrlSigner | undefined, clip: RecordedEnglishClip): string {
  if (signer === undefined) return clip.audioUrl;
  return signer.sign(clipAudioId(clip.fileName)) ?? clip.audioUrl;
}

export const LIVE_REFUSAL_NO_LIVE_PROVIDERS =
  "LIVE_ENABLED is true but no live NPC provider set was built — the paid-call opt-in (LIVE_PAID_CALLS=YES) is closed or the live config is incomplete; stub output is never served as live";

export const LIVE_REFUSAL_NO_PAID_OPTIN =
  'the paid-call opt-in is closed — live calls require LIVE_PAID_CALLS set to exactly "YES"; stub output is never served as live';

// Only Ah Beng (scene 3, male) and Ah Lian (scene 4, female) are English live
// NPCs. Jolly and the kopi boy speak Hokkien (their recorded MOCK clips); live
// Hokkien is not built, so they are never sent to English TTS and never faked.
// A live turn whose scene maps outside this allowlist refuses with this status
// BEFORE any reservation, provider call or turn-limit count.
export const LIVE_ENGLISH_SPEAKERS: readonly Speaker[] = ["ahbeng", "ahlian"];
export const HOKKIEN_VOICE_PENDING = "Hokkien voice is pending. Live Hokkien is not built.";

// One redacted line per failed live leg, delivered to the injected safe sink:
// category fields only (error class name, StubFailure code, HTTP status
// number). The message text is NEVER printed — provider error strings can
// embed URLs or credentials.
function logLegFailure(log: (line: string) => void, leg: string, e: unknown): void {
  const name = e instanceof Error ? e.name : "unknown";
  const code = e instanceof StubFailure ? e.code : name === "Error" ? "error" : "uncoded";
  const status = httpStatusFromText(e instanceof Error ? e.message : "");
  log(`[live][${leg}] outcome=failed name=${name} code=${code} status=${String(status ?? "-")} bytes=-`);
}

export async function handleLiveTurn(
  deps: LiveTurnDeps,
  session: SessionRecord,
  turn: TurnRecord,
): Promise<void> {
  const { store, providers } = deps;
  const turnId = turn.turnId;
  const scene = turn.scene;
  const legLog = deps.safeLog ?? ((line: string) => console.log(line));

  if (!deps.paidCallsEnabled) {
    // Explicit paid-call opt-in is a separate switch from LIVE_ENABLED:
    // without it nothing here may reach a provider, at any cost setting.
    store.finish(turnId, { status: "error", error: { code: "live_refused", message: LIVE_REFUSAL_NO_PAID_OPTIN } });
    return;
  }

  if (!isLiveNpcProviders(providers)) {
    // Fail closed with an explicit refusal — never a stub result relabelled.
    store.finish(turnId, {
      status: "error",
      error: { code: "live_refused", message: LIVE_REFUSAL_NO_LIVE_PROVIDERS },
    });
    return;
  }

  // B8 one-turn cap: refuse BEFORE anything is reserved or called once the
  // in-process count is at LIVE_TURN_LIMIT, or when the limit is unset/invalid.
  if (deps.liveTurnLimit !== undefined) {
    const limitRefusal = deps.liveTurnLimit.refusal();
    if (limitRefusal !== null) {
      store.finish(turnId, { status: "error", error: { code: "live_refused", message: limitRefusal } });
      return;
    }
  }

  if (scene === 2) {
    // Pure visual beat, same result as the stub pipeline: zero provider calls.
    store.finish(turnId, { status: "done", result: stubTurnResult(2, true, true) });
    return;
  }

  // Role allowlist: only Ah Beng (3) and Ah Lian (4) reach the English live
  // path. Jolly's scenes (1, 2) and any unknown scene map outside the
  // allowlist and refuse BEFORE the money reservation, the turn-limit count
  // and any provider call, so they spend nothing and reach no provider. The
  // kopi boy is never a scene NPC, so he can never reach English TTS here.
  if (!LIVE_ENGLISH_SPEAKERS.includes(npcForScene(scene))) {
    store.finish(turnId, { status: "error", error: { code: "live_refused", message: HOKKIEN_VOICE_PENDING } });
    return;
  }

  // B8 STEP 3D: open the turn's ONE atomic reservation BEFORE the first
  // paid leg (capture and ASR are 0-USD but run inside the same window).
  // begin() refusing (cap unset, headroom short, second turn in flight)
  // finishes the turn as a live_refused error — no provider sees anything.
  let bill: LiveTurnBill | undefined;
  if (deps.turnMoney !== undefined) {
    const began = await deps.turnMoney.ledger.begin();
    if (!began.ok) {
      store.finish(turnId, { status: "error", error: { code: "live_refused", message: began.reason } });
      return;
    }
    deps.turnMoney.router.activate(began.bill);
    bill = began.bill;
    // The reservation exists and NO provider call has happened yet: count
    // this turn against LIVE_TURN_LIMIT right here, so a turn that later
    // fails has still used its slot.
    deps.liveTurnLimit?.take();
  }

  try {
    store.setStatus(turnId, "npc");
    // One NPC provider call per turn, no retries. Input is the REAL
    // transcript once the gated live capture + ASR are wired (B7: pinned
    // Plaud recording -> hosted MERaLiON); until then the fixed approved
    // line stays the only textual input. The live clients run the spend gate
    // themselves: a refusal throws "live_refused: ..." before anything is
    // sent; post-dispatch failures settle the full estimate exactly once.
    let playerText = LIVE_APPROVED_PLAYER_TEXT;
    if (deps.liveCapture !== undefined && deps.liveAsr !== undefined) {
      store.setStatus(turnId, "asr");
      try {
        const clip = await deps.liveCapture.fetchNewest();
        playerText = await deps.liveAsr.transcribe(clip.clipRef);
        legLog(`[live][asr] outcome=ok bytes=${String(Buffer.byteLength(playerText, "utf8"))}`);
      } catch (e) {
        logLegFailure(legLog, "asr", e);
        throw e;
      }
    }
    store.setStatus(turnId, "npc");
    let reply;
    try {
      reply = await providers.npc.reply(scene, playerText, session.memory);
    } catch (e) {
      logLegFailure(legLog, "npc", e);
      throw e;
    }
    legLog(`[live][npc] outcome=ok bytes=${String(Buffer.byteLength(reply.english, "utf8"))}`);
    store.appendMemory(session.sessionId, {
      scene,
      turnId,
      playerText,
      classification: classifyPlayerInput(playerText),
      english: reply.english,
      emotion: reply.emotion,
      at: new Date().toISOString(),
    });

    // No live interpreter is wired: the Hokkien line stays a labelled
    // placeholder with missing audio (pending, never faked). English audio
    // comes from the gated live TTS once wired; before that only an
    // exact-match approved recorded clip can yield an audioUrl. The status
    // sequence mirrors the stub pipeline so pollers see the same stages.
    store.setStatus(turnId, "interpret");
    store.setStatus(turnId, "tts");
    let englishAudioUrl: string | null;
    if (deps.liveEnglishTts !== undefined && LIVE_ENGLISH_SPEAKERS.includes(reply.speaker)) {
      try {
        const voice = await deps.liveEnglishTts.synth(reply.speaker, reply.english, reply.emotion);
        englishAudioUrl = voice.audioUrl;
        legLog(`[live][tts] outcome=${voice.audioUrl === null ? "unservable" : "ok"} bytes=-`);
      } catch (e) {
        // A failed or unservable live voice is reported honestly: no URL,
        // the turn ends partial with "english" in missingAudio.
        logLegFailure(legLog, "tts", e);
        englishAudioUrl = null;
      }
    } else if (deps.liveEnglishTts !== undefined) {
      // A Hokkien speaker (Jolly / kopi boy) is never sent to English TTS:
      // no provider call, no fake audio — the English leg stays unservable.
      englishAudioUrl = null;
      legLog("[live][tts] outcome=unservable bytes=-");
    } else {
      const clip = clipForLine(deps.recordedClips, reply.speaker, reply.english);
      englishAudioUrl = clip === null ? null : clipServingUrl(deps.audioSigner, clip);
    }

    // B5/B5b: ONE GPU synthesis attempt for the Hokkien line, behind BOTH
    // gates. No injected attempt means the GPU gate is closed: nothing is
    // called and nothing is billed, and the reason is recorded explicitly.
    // The text sent is still the labelled placeholder, so even a fully open
    // gate refuses before dispatch (hokkien_text_unvalidated) — zero provider
    // calls. A run that validates bytes but gets no issued link stays
    // unservable (gpu_audio_unservable), never faked into "served".
    let hokkienAudioUrl: string | null = null;
    let gpuReason = "gpu_gate_closed";
    if (deps.hokkienVoice) {
      try {
        const gpu = await deps.hokkienVoice.synthesizeHokkien(`${session.sessionId}:${turnId}`, HOKKIEN_PLACEHOLDER);
        gpuReason = "";
        if (gpu.servable && gpu.audioUrl !== null) hokkienAudioUrl = gpu.audioUrl;
        else gpuReason = "gpu_audio_unservable";
      } catch (e) {
        // Read the reason code with no cast: only a string `code` is trusted.
        const coded = typeof e === "object" && e !== null ? Reflect.get(e, "code") : undefined;
        gpuReason = typeof coded === "string" ? coded : "gpu_transport_failed";
      }
    }
    if (gpuReason !== "") legLog(`[live][gpu] hokkien audio missing reason=${gpuReason}`);
    // A Hokkien line only reads as live once a real served link exists.
    const hokkienSource: LineSource = hokkienAudioUrl === null ? "stub" : "live";

    const lines: Line[] = [];
    if (scene === 3 && reply.emotion === "angry") {
      lines.push({
        speaker: "kopiboy",
        language: "english",
        text: APPROVED_STUB_LINES.kopiboyAside,
        englishSubtitle: APPROVED_STUB_LINES.kopiboyAside,
        emotion: null,
        audioUrl: null,
        source: "stub",
        aside: true,
      });
    }
    lines.push({
      speaker: reply.speaker,
      language: "english",
      text: reply.english,
      englishSubtitle: reply.english,
      emotion: reply.emotion,
      // Signed short-lived link when the audio route is configured, the
      // clip's approved recorded URL otherwise; null when nothing matched.
      audioUrl: englishAudioUrl,
      source: "live",
    });
    if (scene === 1) {
      lines.unshift({
        speaker: "jolly",
        language: "hokkien",
        text: HOKKIEN_PLACEHOLDER,
        englishSubtitle: reply.english,
        emotion: null,
        // Non-null only when a GPU run validated its audio AND the audio
        // route issued a link for it; never a claimed-but-unserved URL.
        audioUrl: hokkienAudioUrl,
        source: hokkienSource,
      });
    } else {
      lines.push({
        speaker: "kopiboy",
        language: "hokkien",
        text: HOKKIEN_PLACEHOLDER,
        englishSubtitle: reply.english, // interpret rule: subtitle === sourceText
        emotion: null,
        audioUrl: hokkienAudioUrl,
        source: hokkienSource,
        interprets: reply.speaker,
        sourceText: reply.english,
      });
    }

    const missingAudio: MissingAudio[] = [];
    if (englishAudioUrl === null) missingAudio.push("english");
    // Hokkien audio counts as missing unless a real served URL exists: never
    // relabelled, never faked from a placeholder.
    if (hokkienAudioUrl === null) missingAudio.push("hokkien");

    const result: LiveTurnResult = {
      playerText,
      // Contract literal: player speech is modelled as Hokkien — the ASR
      // transcript of the pinned Plaud recording (or, before capture is
      // wired, the fixed approved stand-in text).
      playerLanguage: "hokkien",
      lines,
      scene,
      // A live NPC answer is not stub output — typed as the LiveTurnResult
      // variant of TurnResult, so this needs no cast.
      stub: false,
    };
    // Any missing audio is terminal partial — never done, never fake audio.
    // With nothing missing (every line has a real issued link) the turn ends
    // done, exactly as the pipeline contract states.
    store.finish(turnId, { status: missingAudio.length === 0 ? "done" : "partial", result, missingAudio });
  } catch (e) {
    const message = e instanceof Error ? e.message : "internal error";
    const code: ErrorCode =
      e instanceof StubFailure ? (e.code as ErrorCode) : message.startsWith("live_refused") ? "live_refused" : "timeout";
    store.finish(turnId, { status: "error", error: { code, message } });
  } finally {
    // B8: settle the ONE reservation at the summed bounds of the legs that
    // were actually dispatched; when nothing dispatched, release it whole.
    if (bill !== undefined) {
      try {
        await bill.close();
      } finally {
        deps.turnMoney?.router.deactivate();
      }
    }
  }
}
