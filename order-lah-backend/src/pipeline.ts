// Pipeline: capture -> asr -> npc -> interpret -> tts.
// Terminal states: done | partial | error. A turn with ANY missing audio ends
// "partial", never "done". Text and subtitles still return on partial.
// B0: with liveEnabled OFF this is the stub pipeline unchanged. With
// liveEnabled ON the turn goes to the live NPC branch, which fails closed
// (live_refused) unless server.ts built and injected the gated live provider.

import type { AudioUrlSigner } from "./audioRoute";
import { classifyPlayerInput } from "./classify";
import type { Config } from "./config";
import { stubTurnResult } from "./fixtures";
import { handleLiveTurn, type LiveGpuVoiceAttempt } from "./liveTurn";
import type { TurnMoney } from "./livePricing";
import type { LiveTurnLimitState } from "./liveTurnLimit";
import type { RehearsalTurnDeps } from "./rehearsal";
import { handleRehearsalTurn } from "./rehearsal";
import { StubFailure, type AsrProvider, type CaptureProvider, type EnglishTtsProvider, type Providers } from "./providers";
import type { MemoryStore, SessionRecord, TurnRecord } from "./store";
import type { EmotionTag, ErrorCode, MemoryEntry, MissingAudio } from "./types";
import type { RecordedEnglishClip } from "./fixtures";

export interface PipelineDeps {
  config: Config;
  store: MemoryStore;
  providers: Providers;
  // Live branch only: approved exact-match clip map (default: none).
  recordedClips?: readonly RecordedEnglishClip[];
  // Live branch only: server.ts's LIVE_PAID_CALLS opt-in resolution (default
  // false). With LIVE_ENABLED off, this value is never consulted.
  livePaidCalls?: boolean;
  // B5b B: the GPU Hokkien voice attempt, built by server.ts behind BOTH
  // gates. Absent = GPU gate closed = zero GPU calls, zero GPU spend — the
  // stub path below never consults it either.
  hokkienVoice?: LiveGpuVoiceAttempt;
  // B5b A: the signed audio-link issuer (absent = recorded clips keep their
  // static URL). Never used by the stub path.
  audioSigner?: AudioUrlSigner;
  // B6b: the REHEARSAL bundle + signer, wired by server.createApp only when
  // config.rehearsalEnabled. With the switch off this is never consulted.
  rehearsal?: RehearsalTurnDeps;
  // B7: the gated live NPC chain parts (capture/asr/englishTts), passed to
  // handleLiveTurn ONLY when server.ts built them behind LIVE_NPC +
  // LIVE_PAID_CALLS. Absent = pre-B7 live behavior, unchanged.
  liveCapture?: CaptureProvider;
  liveAsr?: AsrProvider;
  liveEnglishTts?: EnglishTtsProvider;
  // B8: the one-reservation-per-turn money pair (src/livePricing.ts), wired
  // only when the gated live set was built. Absent = pre-B8 behavior.
  turnMoney?: TurnMoney;
  // B8 one-turn cap (src/liveTurnLimit.ts): startup-built from
  // config.liveTurnLimit; live turns refuse at the cap or on an invalid limit.
  liveTurnLimit?: LiveTurnLimitState;
  // B8 fix 2: the code-written safe log sink (src/safeLog.ts) for the live
  // branch's per-leg redacted lines. Absent = console (tests only).
  safeLog?: (line: string) => void;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

export async function runTurn(deps: PipelineDeps, session: SessionRecord, turn: TurnRecord): Promise<void> {
  const { config, store, providers } = deps;
  const turnId = turn.turnId;
  const scene = turn.scene;

  if (config.rehearsalEnabled) {
    // B6b: fixed lines + manifest-verified recorded clips. No provider is
    // ever called here, and this branch takes precedence so a stray
    // LIVE_ENABLED flag cannot route a rehearsal turn to a paid path.
    if (!deps.rehearsal) {
      store.finish(turnId, {
        status: "error",
        error: { code: "live_refused", message: "REHEARSAL enabled but no rehearsal bundle was wired — refusing the turn (fail closed)" },
      });
      return;
    }
    await handleRehearsalTurn(deps.rehearsal, session, turn);
    return;
  }

  if (config.liveEnabled) {
    // The live branch fails closed inside handleLiveTurn unless BOTH the
    // explicit paid-call opt-in is open AND a server-built live NPC provider
    // set was injected; the provider's own spend gate then decides per call.
    // Stub output is never substituted for live output.
    await handleLiveTurn(
      {
        store,
        providers,
        recordedClips: deps.recordedClips ?? [],
        paidCallsEnabled: deps.livePaidCalls === true,
        // Both stay undefined unless server.ts built them behind BOTH gates,
        // which is why a closed gate means zero GPU calls and zero GPU spend.
        hokkienVoice: deps.hokkienVoice,
        audioSigner: deps.audioSigner,
        // B7: undefined unless server.ts resolved the full gated live set.
        liveCapture: deps.liveCapture,
        liveAsr: deps.liveAsr,
        liveEnglishTts: deps.liveEnglishTts,
        turnMoney: deps.turnMoney,
        liveTurnLimit: deps.liveTurnLimit,
        safeLog: deps.safeLog,
      },
      session,
      turn,
    );
    return;
  }

  const wait = () => sleep(config.stubStepMs);

  try {
    store.setStatus(turnId, "asr");
    await wait();
    let transcript = "";
    if (scene !== 2) {
      const clip = await providers.capture.fetchNewest();
      transcript = await providers.asr.transcribe(clip.clipRef);
    }

    store.setStatus(turnId, "npc");
    await wait();
    let english = "";
    let emotion: EmotionTag = "neutral";
    if (scene !== 2) {
      // Only the scene's relevant NPC answers; persona + session memory
      // drive the reply and the emotion tag.
      const reply = await providers.npc.reply(scene, transcript, session.memory);
      english = reply.english;
      emotion = reply.emotion;
      const entry: MemoryEntry = {
        scene,
        turnId,
        playerText: transcript,
        classification: classifyPlayerInput(transcript),
        english: reply.english,
        emotion: reply.emotion,
        at: new Date().toISOString(),
      };
      store.appendMemory(session.sessionId, entry);
    }

    store.setStatus(turnId, "interpret");
    await wait();
    if (scene === 3 || scene === 4) {
      await providers.interpreter.interpret(english);
    }

    store.setStatus(turnId, "tts");
    await wait();
    let englishAudioOk = true;
    let hokkienAudioOk = true;
    if (scene === 3 || scene === 4) {
      try {
        await providers.englishTts.synth(scene === 3 ? "ahbeng" : "ahlian", english, emotion);
      } catch (e) {
        if (e instanceof StubFailure) englishAudioOk = false;
        else throw e;
      }
    }
    if (scene !== 2) {
      try {
        await providers.hokkienTts.synth("stub hokkien text");
      } catch (e) {
        if (e instanceof StubFailure) hokkienAudioOk = false;
        else throw e;
      }
    }

    const result = stubTurnResult(
      scene,
      englishAudioOk,
      hokkienAudioOk,
      scene === 2 ? undefined : { english, emotion },
    );
    const missingAudio: MissingAudio[] = [];
    if (!englishAudioOk) missingAudio.push("english");
    if (!hokkienAudioOk) missingAudio.push("hokkien");

    if (missingAudio.length > 0) {
      // Missing audio is terminal partial — never done, never fake audio.
      store.finish(turnId, { status: "partial", result, missingAudio });
    } else {
      store.finish(turnId, { status: "done", result }); // advances session.scene
    }
  } catch (e) {
    const code: ErrorCode = e instanceof StubFailure ? (e.code as ErrorCode) : "timeout";
    const message = e instanceof Error ? e.message : "internal error";
    store.finish(turnId, { status: "error", error: { code, message } });
  }
}
