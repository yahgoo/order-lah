// B4 Hokkien TTS flow (offline slice) — cache-first, STUB/live provenance
// kept apart, never fake audio:
//  - Cache key = cacheAudioKey(text, hokkienVoiceId, HOKKIEN_TTS_MODEL) — the
//    separate Hokkien namespace by construction: distinct voice/model ids mean
//    a Hokkien key can never collide with an English stub-TTS key. Entries also
//    carry the "stub"/"live" provenance namespace, checked on read by the
//    existing AudioCache (src/audioCache.ts).
//  - Cache hit => zero provider work. Cache failure => fail closed with an
//    explicit error; never a silent skip, never "done".
//  - Provider failure => status "partial" with missingAudio:["hokkien"] —
//    never "done", never silent/placeholder audio, nothing cached.
//  - Stub bytes stay labelled stub:true (via ttsFlow.stubAudioBytes).
//  - The live synth is UNREACHABLE and refuses before anything is dispatched.
//    If a future live call ever runs, it must go through the existing spend
//    gate (src/spend.ts gatedLiveCall): reserve first, release only on a
//    provably pre-dispatch failure, settle the full estimate on ambiguity,
//    stay pending if settlement itself fails. No spend file is edited here.
//    B5 note: the GPU deployment/worker call code now EXISTS as an offline
//    skeleton under src/nosana/ (gate, API surface, worker spec, client,
//    lifecycle) but ships no transport, has no production construction site
//    and is unreachable from this cache-first flow, which is unchanged.

import { cacheAudioKey, type AudioCache, type AudioNamespace } from "./audioCache";
import { APPROVED_STUB_LINES } from "./fixtures";
import { StubFailure } from "./providers";
import type { HokkienTtsProvider } from "./providers";
import { stubAudioBytes } from "./ttsFlow";
import { gatedLiveCall, PreDispatchError, type SpendStore } from "./spend";
import type { ErrorCode, MissingAudio, TurnStatus } from "./types";

// Voice id is a placeholder until the native/Hokkien voice choice is approved
// (BACKEND-PLAN §6 UNVERIFIED). It still separates Hokkien keys from English
// keys (Jason/Mortimer/Sarah) in the sha256.
export const HOKKIEN_VOICE_ID = "hokkien-placeholder";
export const HOKKIEN_TTS_MODEL = "hokkien-tts-unconfirmed";

export interface HokkienTtsFlowOptions {
  // The Hokkien text to speak (from the interpreter; may be a labelled seed).
  text: string;
  namespace: AudioNamespace;
  cache: AudioCache;
  // Explicitly injected. Pass an UnreachableLiveHokkienSynth() for the live
  // namespace — its synth refuses before any request could leave.
  provider: HokkienSynth;
  // Future paid-path hook: when set, the synth call runs inside the existing
  // spend gate with these labels. Absent = no gate involvement.
  spend?: { store: SpendStore; estimatedCostUsd: number; label: string };
}

export interface HokkienTtsFlowResult {
  status: Extract<TurnStatus, "done" | "partial">;
  missingAudio: MissingAudio[];
  // B4 never serves or claims hosted audio.
  audioUrl: null;
  cacheKey: string;
  namespace: AudioNamespace;
  cacheHit: boolean;
  bytes: Uint8Array | null;
  // Provenance of the cached/stored bytes, kept on every success.
  stub: boolean;
  // Set only on the partial path — why the audio is missing.
  failureReason?: string;
}

export class HokkienTtsFailure extends StubFailure {
  constructor(code: ErrorCode | string, message: string) {
    super(code, message);
    this.name = "HokkienTtsFailure";
  }
}

function refusal(message: string): HokkienTtsFailure {
  return new HokkienTtsFailure("tts_unavailable", message);
}

// B5b E: the synthesis surface this flow actually needs, declared locally so
// the bytes-carrying result is TYPED rather than cast. providers.ts'
// HokkienTtsProvider (audioUrl only) is structurally assignable to this, so
// every existing provider set still passes as a HokkienSynth.
export interface HokkienSynthResult {
  audioUrl: string | null;
  bytes?: Uint8Array;
}

export interface HokkienSynth {
  synth(hokkien: string): Promise<HokkienSynthResult>;
}

// Cache-first Hokkien synthesis. Every failure path ends "partial" naming
// hokkien audio — the caller must never map this to "done".
export async function synthesizeHokkienAudio(opts: HokkienTtsFlowOptions): Promise<HokkienTtsFlowResult> {
  if (typeof opts.text !== "string" || opts.text === "") {
    throw refusal("hokkien text is empty — refusing to synthesize silent or placeholder audio");
  }
  const voiceId = HOKKIEN_VOICE_ID;
  const key = cacheAudioKey(opts.text, voiceId, HOKKIEN_TTS_MODEL);

  let hit: Uint8Array | null;
  try {
    hit = await opts.cache.get(key, opts.namespace);
  } catch (e) {
    throw refusal(`hokkien audio cache read failed (fail closed, no silent skip): ${e instanceof Error ? e.message : "unknown"}`);
  }
  if (hit !== null) {
    return {
      status: "done",
      missingAudio: [],
      audioUrl: null,
      cacheKey: key,
      namespace: opts.namespace,
      cacheHit: true,
      bytes: hit,
      stub: opts.namespace === "stub",
    };
  }

  let audio: Uint8Array;
  try {
    const synth = async (): Promise<Uint8Array> => {
      const res = await opts.provider.synth(opts.text);
      // audioUrl must stay null in B4 — a returned URL would claim hosted audio
      // this phase never produces.
      if (res.audioUrl !== null) {
        throw refusal("hokkien provider returned an audioUrl — B4 serves no hosted audio, refusing the claim");
      }
      if (opts.namespace === "stub") {
        // Clearly labelled STUB fixture bytes (stub:true, PENDING VALIDATION).
        return stubAudioBytes(voiceId, opts.text);
      }
      if (!(res.bytes instanceof Uint8Array) || res.bytes.length === 0) {
        throw refusal("live-namespace synth returned no bytes — refusing to fabricate audio");
      }
      return res.bytes;
    };
    audio = opts.spend
      ? // The ONLY sanctioned paid-call route: the existing gate, unmodified.
        await gatedLiveCall(opts.spend.store, opts.spend.estimatedCostUsd, opts.spend.label, synth)
      : await synth();
  } catch (e) {
    // Failure => partial, missingAudio ["hokkien"], nothing cached, no fake
    // bytes substituted.
    return {
      status: "partial",
      missingAudio: ["hokkien"],
      audioUrl: null,
      cacheKey: key,
      namespace: opts.namespace,
      cacheHit: false,
      bytes: null,
      stub: false,
      failureReason: e instanceof Error ? e.message : "provider failed",
    };
  }

  try {
    await opts.cache.put(key, audio, opts.namespace);
  } catch (e) {
    throw refusal(`hokkien audio cache write failed (fail closed, nothing half-cached): ${e instanceof Error ? e.message : "unknown"}`);
  }
  return {
    status: "done",
    missingAudio: [],
    audioUrl: null,
    cacheKey: key,
    namespace: opts.namespace,
    cacheHit: false,
    bytes: audio,
    stub: opts.namespace === "stub",
  };
}

// Offline test double. Stub-namespace flow ignores the fake bytes (it stores
// labelled fixture bytes); live-namespace tests drive provenance and refusal.
// B5b E: built from the declared result type — no cast anywhere.
export function makeFakeHokkienSynth(
  opts: { fail?: string; bytes?: (text: string) => Uint8Array; audioUrl?: string } = {},
): HokkienSynth & { calls: string[] } {
  const calls: string[] = [];
  const synth = async (text: string): Promise<HokkienSynthResult> => {
    calls.push(text);
    if (opts.fail !== undefined) throw new Error(opts.fail);
    if (opts.audioUrl !== undefined) return { audioUrl: opts.audioUrl };
    if (opts.bytes !== undefined) return { audioUrl: null, bytes: opts.bytes(text) };
    return { audioUrl: null };
  };
  return { calls, synth };
}

// The live Hokkien synth for a later approved phase — unreachable here. It
// throws a PreDispatchError (provably pre-dispatch, so the spend gate
// RELEASES, never bills) before any client, key or host could be touched.
export class UnreachableLiveHokkienSynth implements HokkienTtsProvider {
  // Deliberately reads NO environment: the refusal does not depend on
  // LIVE_ENABLED, a key existing, or a spend cap being set — all refuse.
  constructor(_opts: { liveEnabled?: boolean; hasApiKey?: boolean; spendCapUsd?: number } = {}) {}

  async synth(_hokkien: string): Promise<{ audioUrl: string | null }> {
    throw new PreDispatchError(
      "live_refused: B4 ships no Hokkien live synthesis call path (GPU TTS host/model/image unconfirmed, gate closed)",
    );
  }
}

// Reference to the approved English lines the scripted backups interpret
// (verbatim from fixtures, never reworded here).
export const HOKKIEN_FLOW_APPROVED_LINES = APPROVED_STUB_LINES;
