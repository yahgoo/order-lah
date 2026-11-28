// B2 English TTS flow — PURE offline logic (no network, no provider):
// voice mapping, char-limit validation, and primary-then-flash fallback
// selection. The unreachable live client (src/inworldTtsClient.ts) wires a
// real transport to this module; nothing else may construct it, and a live
// turn only reaches a provider after the fail-closed gates in server.ts
// resolveLiveSet and src/liveTurn.ts handleLiveTurn have both allowed it
// (TTS itself stays unwired: zero live TTS calls exist in this build).
//
// Settled route facts (BACKEND-PLAN §3.4): POST https://api.inworld.ai/tts/v1/voice,
// model inworld-tts-2 with deliveryMode BALANCED, Basic <complete Base64
// credential> verbatim (never re-encoded). The exact ids below come from the
// verified Inworld catalog: Jason = Jolly, Mortimer = Ah Beng, Sarah = Ah
// Lian; any other speaker (kopi boy) is an explicit config error — never a
// silent default. Documented hard input limit: 2000 characters, enforced BEFORE
// any provider call. The flash fallback model carries NO steering tag and NO
// deliveryMode, and its id is UNSET config here (docs confirmation pending):
// unset id blocks the live fallback call entirely.

import { StubFailure } from "./providers";
import type { EnglishTtsProvider } from "./providers";
import type { Speaker } from "./types";

export const ENGLISH_TTS_MODEL = "inworld-tts-2";
export const ENGLISH_TTS_DELIVERY_MODE = "BALANCED" as const;
export const ENGLISH_TTS_CHAR_LIMIT = 2000;

// Exact catalog ids, capitalised verbatim as the Inworld catalog returns them.
export const JOLLY_ENGLISH_VOICE = "Jason";

// The verified fixed mapping. Anything absent from this map is a config error.
export const ENGLISH_VOICE_BY_SPEAKER: Partial<Record<Speaker, string>> = {
  jolly: JOLLY_ENGLISH_VOICE,
  ahbeng: "Mortimer",
  ahlian: "Sarah",
};

export class TtsConfigError extends Error {
  constructor(message: string) {
    super(`tts_config: ${message}`);
    this.name = "TtsConfigError";
  }
}

export class TtsInputError extends Error {
  constructor(message: string) {
    super(`tts_input: ${message}`);
    this.name = "TtsInputError";
  }
}

export function englishVoiceFor(speaker: Speaker): string {
  const voice = ENGLISH_VOICE_BY_SPEAKER[speaker];
  if (!voice) {
    throw new TtsConfigError(
      `no verified English TTS voice is mapped for speaker "${speaker}" — ` +
        `mapped set is jolly->Jason, ahbeng->Mortimer, ahlian->Sarah; refusing silent default`,
    );
  }
  return voice;
}

// B7: the live path may still supply one voice id from config
// (INWORLD_TTS_VOICE_ID) as an explicit override for every speaker. The
// verified map (jolly/ahbeng/ahlian) is the default; an override is used only
// when explicitly configured. Speakers outside the map (kopi boy) without an
// override stay a refusal — never a silent default voice.
export function resolveEnglishVoice(speaker: Speaker, voiceIdOverride?: string): string {
  const override = (voiceIdOverride ?? "").trim();
  return override !== "" ? override : englishVoiceFor(speaker);
}

export interface TtsRequest {
  model: string;
  voiceId: string;
  // Text actually sent: for the steering-capable primary model this carries
  // the emotion as an inline "[say …]" prefix (28 Nov 2026 docs — steering is
  // a text prefix, not a separate field). The flash fallback text is verbatim.
  spokenText: string;
}

// Emotion -> documented inline steering prefix. Unknown or absent emotion
// adds nothing (never a made-up instruction).
const STEERING_BY_EMOTION: Record<string, string> = {
  angry: "[say angrily]",
  sarcastic: "[say sarcastically]",
  pleased: "[say happily]",
};

export interface TtsFlowOptions {
  speaker: Speaker;
  text: string;
  emotion: string | null;
  // UNSET (empty/undefined) blocks any fallback attempt.
  fallbackModelId?: string;
  charLimit?: number;
  // B7: explicit voice id for speakers outside the fixed map (config env).
  voiceIdOverride?: string;
  transport: (req: TtsRequest) => Promise<Uint8Array>;
}

export interface TtsFlowResult {
  audio: Uint8Array;
  voiceId: string;
  modelUsed: string;
  // Every model actually attempted, in order (proof: primary once, fallback at most once).
  attempts: string[];
}

// Exactly one primary attempt; on failure at most ONE fallback attempt when
// the id is configured. No retries beyond that, ever.
export async function synthesizeEnglishTts(opts: TtsFlowOptions): Promise<TtsFlowResult> {
  const voiceId = resolveEnglishVoice(opts.speaker, opts.voiceIdOverride); // config error before any call
  const limit = opts.charLimit ?? ENGLISH_TTS_CHAR_LIMIT;
  if (opts.text.length > limit) {
    throw new TtsInputError(
      `text is ${String(opts.text.length)} chars, over the documented ${String(limit)} char limit — request not sent`,
    );
  }
  const attempts: string[] = [];
  // B8: the TOTAL sent text (prefix plus line) must fit the configured
  // priced bound — the reservation is computed for exactly charLimit units.
  // A prefix that would push the total past the limit is DROPPED; the line
  // itself still over-limit stays the refusal above. Not a model fallback
  // and not a retry: one primary dispatch, unchanged.
  const prefix = opts.emotion === null ? "" : (STEERING_BY_EMOTION[opts.emotion] ?? "");
  const prefixed = prefix === "" ? opts.text : `${prefix} ${opts.text}`;
  const spoken = prefixed.length <= limit ? prefixed : opts.text;

  const primary: TtsRequest = {
    model: ENGLISH_TTS_MODEL,
    voiceId,
    spokenText: spoken,
  };
  attempts.push(primary.model);
  try {
    const audio = await opts.transport(primary);
    return { audio, voiceId, modelUsed: primary.model, attempts };
  } catch (primaryError) {
    const fallbackId = opts.fallbackModelId;
    if (!fallbackId) {
      throw new StubFailure(
        "tts_unavailable",
        `primary English TTS failed and no flash fallback id is configured ` +
          `(unset id blocks fallback; UNVERIFIED pending docs): ${
            primaryError instanceof Error ? primaryError.message : "unknown"
          }`,
      );
    }
    // The flash model: NO steering prefix — by design.
    const fallback: TtsRequest = { model: fallbackId, voiceId, spokenText: opts.text };
    attempts.push(fallback.model);
    try {
      const audio = await opts.transport(fallback);
      return { audio, voiceId, modelUsed: fallback.model, attempts };
    } catch (fallbackError) {
      throw new StubFailure(
        "tts_unavailable",
        `both English TTS models failed (primary then ONE fallback, no retries): ` +
          `${primaryError instanceof Error ? primaryError.message : "unknown"} / ` +
          `${fallbackError instanceof Error ? fallbackError.message : "unknown"}`,
      );
    }
  }
}

// Clearly labelled STUB fixture bytes. The label is part of the payload: a
// stub clip must never read as a real clip. No silent/soundless fake — these
// bytes are never presented as provider output and carry stub:true.
export function stubAudioBytes(voiceId: string, text: string): Uint8Array {
  return new TextEncoder().encode(
    `ORDERLAH-STUB-AUDIO stub:true voice=${voiceId} model=stub-tts ` +
      `PENDING VALIDATION spoken="${text}"\n`,
  );
}

// Kept for the later live wiring phase: the provider shape the live TTS
// client implements. Nothing in src or test constructs it.
export type EnglishTtsTransport = EnglishTtsProvider;
