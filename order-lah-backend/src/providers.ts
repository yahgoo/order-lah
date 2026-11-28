// Every provider sits behind an interface. B0/B1 implement STUBS only; the
// one live client (src/inworldClient.ts) is written but NOT imported or
// constructed here — all live paths are refused in the pipeline.

import { npcReply } from "./npcBrain";
import { cacheAudioKey, InMemoryAudioCache, type AudioCache } from "./audioCache";
import { HOKKIEN_PLACEHOLDER } from "./fixtures";
import { englishVoiceFor, stubAudioBytes } from "./ttsFlow";
import type { MemoryEntry, NpcReply, Speaker } from "./types";

// The stub flow caches under a stub-only model id so stub keys can never
// collide with the live inworld-tts-2 keys either.
const STUB_TTS_MODEL_ID = "stub-tts";

export class StubFailure extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

// Leg-failure logging carries HTTP status NUMBERS only. This scans free-form
// error text for the first "HTTP <digits>" occurrence so a status can be
// reported without ever printing the message itself.
export function httpStatusFromText(text: string): number | null {
  const m = /HTTP (\d{3})/.exec(text);
  return m ? Number(m[1]) : null;
}

export interface CaptureProvider {
  fetchNewest(): Promise<{ clipRef: string }>;
}
export interface AsrProvider {
  transcribe(clipRef: string): Promise<string>;
}
export interface NpcTextProvider {
  // B1: persona + per-session memory drive the reply; only the relevant NPC
  // answers (scene selects the speaker).
  reply(scene: number, playerText: string, memory: MemoryEntry[]): Promise<NpcReply>;
}
export interface EnglishTtsProvider {
  synth(speaker: Speaker, text: string, emotion: string | null): Promise<{ audioUrl: string | null }>;
}
export interface InterpreterProvider {
  interpret(english: string): Promise<{ hokkien: string }>;
}
export interface HokkienTtsProvider {
  synth(hokkien: string): Promise<{ audioUrl: string | null }>;
}

export interface Providers {
  capture: CaptureProvider;
  asr: AsrProvider;
  npc: NpcTextProvider;
  englishTts: EnglishTtsProvider;
  interpreter: InterpreterProvider;
  hokkienTts: HokkienTtsProvider;
  // How many times each STUB step ran — proves no silent skips in tests.
  calls: Record<string, number>;
}

export interface Faults {
  capture?: boolean;
  asr?: boolean;
  npc?: boolean;
  englishTts?: boolean;
  interpreter?: boolean;
  hokkienTts?: boolean;
}

function fail(name: string, code: string): never {
  throw new StubFailure(code, `B0 fault injection: ${name} failed`);
}

export function makeStubProviders(faults: Faults = {}, cache: AudioCache = new InMemoryAudioCache()): Providers {
  const calls: Record<string, number> = {
    capture: 0,
    asr: 0,
    npc: 0,
    englishTts: 0,
    // Underlying synthesis ONLY — a cache hit leaves this at its old value
    // while englishTts (the step) still counts. Proves hits cost no work.
    englishTtsSynth: 0,
    interpret: 0,
    hokkienTts: 0,
  };
  let clipSeq = 0;
  const count = (k: string) => {
    calls[k] = (calls[k] ?? 0) + 1;
  };
  return {
    calls,
    capture: {
      async fetchNewest() {
        count("capture");
        if (faults.capture) fail("plaud capture", "plaud_unavailable");
        clipSeq += 1;
        return { clipRef: `stub-clip-${clipSeq}` };
      },
    },
    asr: {
      async transcribe(clipRef) {
        count("asr");
        if (faults.asr) fail("asr", "asr_failed");
        return `${HOKKIEN_PLACEHOLDER} [stub transcript of ${clipRef}]`;
      },
    },
    npc: {
      async reply(scene, playerText, memory) {
        count("npc");
        if (faults.npc) fail("npc-text", "npc_failed");
        // B1: the STUB NPC answer is our deterministic offline persona brain.
        return npcReply(scene, playerText, memory);
      },
    },
    englishTts: {
      // B2: cache-first stub English audio, always under the STUB
      // namespace. A hit costs zero synthesis; misses store clearly
      // labelled fixture bytes (stub:true) — never silent fake audio.
      // Cache failures are fail-closed: no silent skip, no "done".
      async synth(speaker, text, _emotion) {
        count("englishTts");
        if (faults.englishTts) fail("english-tts", "tts_unavailable");
        const voiceId = englishVoiceFor(speaker);
        const key = cacheAudioKey(text, voiceId, STUB_TTS_MODEL_ID);
        let hit: Uint8Array | null;
        try {
          hit = await cache.get(key, "stub");
        } catch (e) {
          throw new StubFailure(
            "tts_unavailable",
            `stub English audio cache read failed (fail closed, no silent skip): ${e instanceof Error ? e.message : "unknown"}`,
          );
        }
        if (hit !== null) return { audioUrl: null };
        count("englishTtsSynth");
        const bytes = stubAudioBytes(voiceId, text);
        try {
          await cache.put(key, bytes, "stub");
        } catch (e) {
          throw new StubFailure(
            "tts_unavailable",
            `stub English audio cache write failed (fail closed, no silent skip): ${e instanceof Error ? e.message : "unknown"}`,
          );
        }
        return { audioUrl: null }; // never fake served audio
      },
    },
    interpreter: {
      async interpret(_english) {
        count("interpret");
        if (faults.interpreter) fail("interpreter", "interpret_failed");
        return { hokkien: HOKKIEN_PLACEHOLDER };
      },
    },
    hokkienTts: {
      async synth(_hokkien) {
        count("hokkienTts");
        if (faults.hokkienTts) fail("hokkien-tts", "tts_unavailable");
        return { audioUrl: null }; // never fake audio
      },
    },
  };
}
