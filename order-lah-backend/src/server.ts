// B0 server — copied structure from backend/src/server.ts (Bearer middleware,
// error envelope, audio static), extended with the plan §2 routes and
// createApp() for offline tests.

import express, { NextFunction, Request, Response } from "express";
import path from "path";
import { readFileSync } from "node:fs";
import { cacheAudioKey, FileAudioCache, InMemoryAudioCache, type AudioCache } from "./audioCache";
import {
  audioUrlSecretFrom,
  makeAudioRouteHandler,
  makeAudioUrlSigner,
  makeCacheAudioSource,
  makeClipAudioSource,
  makeCompositeAudioSource,
  type AudioBytesSource,
  type AudioUrlSigner,
} from "./audioRoute";
import { bearerToken, tokenMatches } from "./auth";
import { loadConfig, type Config } from "./config";
import { APPROVED_RECORDED_ENGLISH_CLIPS, type RecordedEnglishClip } from "./fixtures";
import { HOKKIEN_TTS_MODEL, HOKKIEN_VOICE_ID } from "./hokkienTtsFlow";
import { makeInworldNpcProvider } from "./inworldClient";
import { makeInworldTtsProvider } from "./inworldTtsClient";
import { filterExistingClips, makeLiveNpcProviders, type LiveGpuVoiceAttempt } from "./liveTurn";
import { asrUrlFrom, asrBodyAudioSeconds, extractUsageTotalTokens, makeFetchAsrTransport, type AsrTransport } from "./asr/meralion";
import { makeMeralionAsrProvider } from "./asr/meralion";
import { makePlaudByIdCaptureProvider, type AudioConverter, type PlaudSource } from "./plaud/client";
import { makePlaudMcpConverter, makePlaudMcpSource, plaudMcpBinUsable } from "./plaudMcpClient";
import {
  isPriced,
  legBoundUsd,
  makeLiveTurnLedger,
  makeTurnRouter,
  MeralionUsage,
  NPC_INPUT_BYTES_BOUND,
  NPC_MAX_OUTPUT_TOKENS,
  TTS_CHAR_BOUND,
  turnBounds,
  type TurnMoney,
} from "./livePricing";
import { makeLiveTurnLimit, type LiveTurnLimitState } from "./liveTurnLimit";
import type { AsrProvider, CaptureProvider, EnglishTtsProvider } from "./providers";
import { loadNosanaGate, workerTransportToken } from "./nosana/config";
import { createNosanaApi, createWorkerTransport, makeFetchInvoker, DEFAULT_NOSANA_API_BASE, type HttpInvoker } from "./nosana/http";
import { makeGpuLifecycle, type GpuVoiceAttempt } from "./nosana/lifecycle";
import { runTurn } from "./pipeline";
import { StubFailure, makeStubProviders, type Providers } from "./providers";
import {
  getSafeLogFile,
  openSafeLog,
  safeLogBootLine,
  safeLogSink,
  setSafeLogFile,
  type SafeLogFile,
} from "./safeLog";
import {
  loadRehearsalClips,
  makeRehearsalAudioSource,
  makeRehearsalProviders,
  type RehearsalTurnDeps,
} from "./rehearsal";
import { FileSpendStore } from "./fileSpend";
import { MemoryStore } from "./store";
import { SCENE_COUNT, type ErrorCode } from "./types";

export class ApiFailure extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export interface AppDeps {
  config: Config;
  store?: MemoryStore;
  providers?: Providers;
  // Live branch inputs (ignored while config.liveEnabled is false):
  // approved exact-match recorded clips; default is the production map,
  // which is empty until Sum approves real recorded clips into audio/.
  recordedClips?: readonly RecordedEnglishClip[];
  // The LIVE_PAID_CALLS opt-in, resolved from env by the startup block.
  livePaidCalls?: boolean;
  // B5b A: the HMAC key for signed audio links (read from the env var named
  // AUDIO_URL_SECRET by the startup block; the name is all that ever appears
  // in a message). Unset = the signed route refuses and no link is issued.
  audioUrlSecret?: string;
  // B5b A: bytes the signed route may serve. Default: the approved recorded
  // clip map plus the audio cache's LIVE namespace only.
  audioSource?: AudioBytesSource;
  // B5b B: the GPU Hokkien attempt, built by resolveGpuAttempt ONLY behind
  // both gates. Unset here = gate closed = zero GPU calls, zero GPU spend.
  hokkienVoice?: LiveGpuVoiceAttempt;
  // B5b A/C test seam: the HTTP invoker used when a GPU attempt is built.
  // Tests inject a fake; production leaves it unset (the platform's own
  // request function). Never used while the gates stay closed.
  gpuInvoke?: HttpInvoker;
  // The audio bytes backing (cache). Production uses the durable file cache;
  // a test may inject an in-memory one.
  audioCache?: AudioCache;
  // B7: the gated live NPC chain parts built by resolveLiveNpc. Absent = the
  // live turn keeps its pre-B7 behavior (fixed approved text, no live voice).
  liveCapture?: CaptureProvider;
  liveAsr?: AsrProvider;
  liveEnglishTts?: EnglishTtsProvider;
  // B7: true ONLY when every part of the live chain is configured, gate-ready
  // AND its transport actually exists. Never true on a fallback.
  liveNpcReady?: boolean;
  // B8: the gated live set's one-reservation-per-turn money pair. Wired only
  // when the live chain was built; the stub/rehearsal paths never see it.
  turnMoney?: TurnMoney;
  // B8 one-turn cap (src/liveTurnLimit.ts). Production startup ALWAYS passes
  // it (an unset/invalid LIVE_TURN_LIMIT arrives as a refuse-all state).
  // Absent = test-seam wiring without a cap.
  liveTurnLimit?: LiveTurnLimitState;
  // B8 fix 2: the code-written safe log file (src/safeLog.ts). Production
  // startup opens it BEFORE resolving the live set; when the handle reports
  // writable=false the live path fails closed (liveNpcReady false, reason
  // name safe_log_unwritable). Absent = tests keep the console sink.
  safeLog?: SafeLogFile;
}

const AUDIO_DIR = path.join(__dirname, "..", "audio");

export function createApp(deps: AppDeps): express.Express {
  const { config } = deps;
  if (!config.appToken) {
    // Fail closed: the server refuses to run without an app token at all.
    throw new Error("APP_TOKEN is not set — refusing to start (fail closed)");
  }
  const store = deps.store ?? new MemoryStore();
  let providers = deps.providers ?? makeStubProviders();
  const audioUrlSecret = deps.audioUrlSecret ?? "";
  const recordedClips = deps.recordedClips ?? APPROVED_RECORDED_ENGLISH_CLIPS;
  const audioSigner: AudioUrlSigner = makeAudioUrlSigner(audioUrlSecret, config.publicBaseUrl);
  // B6b: REHEARSAL overrides the provider set and the audio byte backing
  // with the manifest-verified recorded clips. The live branches are never
  // constructed on this path: no Inworld, Nosana, MERaLiON or Plaud.
  let rehearsal: RehearsalTurnDeps | undefined;
  if (config.rehearsalEnabled) {
    const bundle = loadRehearsalClips(config.rehearsalClipsDir); // empty dir => throw (fail closed)
    if (audioUrlSecret === "") {
      throw new Error("REHEARSAL_MODE=YES requires AUDIO_URL_SECRET — rehearsal serves only signed links (fail closed)");
    }
    providers = makeRehearsalProviders();
    rehearsal = { bundle, signer: audioSigner, store };
  }
  const runtime: RunDeps = {
    config,
    store,
    providers,
    recordedClips,
    livePaidCalls: deps.livePaidCalls === true,
    hokkienVoice: deps.hokkienVoice,
    audioSigner,
    rehearsal,
    liveCapture: deps.liveCapture,
    liveAsr: deps.liveAsr,
    liveEnglishTts: deps.liveEnglishTts,
    turnMoney: deps.turnMoney,
    liveTurnLimit: deps.liveTurnLimit,
    safeLog: (deps.safeLog ?? getSafeLogFile())?.log ?? safeLogSink(),
  };

  const app = express();
  app.use(express.json({ limit: "25mb" }));

  // Labelled stub fixtures only, fetched by players that cannot carry headers.
  // B0 never writes audio here; unauthenticated by design, so id = UUID.
  app.use("/audio", express.static(path.join(__dirname, "..", "audio")));

  // B5b A: signed, short-lived delivery of bytes this server actually has.
  // Mounted after the static route and claimed only for cache-key-shaped
  // ids, so the mock behavior above — including its 404s — is untouched.
  // Credential lives in the URL (10-minute HMAC expiry), never a header.
  const audioSource =
    deps.audioSource ??
    makeCompositeAudioSource([
      makeClipAudioSource(recordedClips, AUDIO_DIR),
      makeCacheAudioSource(deps.audioCache ?? new InMemoryAudioCache()),
      ...(rehearsal !== undefined ? [makeRehearsalAudioSource(rehearsal.bundle)] : []),
    ]);
  app.get("/audio/:id", makeAudioRouteHandler({ secret: audioUrlSecret, source: audioSource }));

  // /health is unauthenticated. It exposes NO configuration that could reveal
  // secrets — just the mode and that Plaud is not ready in B0. The literal
  // stub mode is the default; REHEARSAL only ever replaces it additively.
  // B7: liveNpcReady reflects ONLY the resolved gated live set — false in
  // every closed or partially configured state, never true on a fallback.
  // B8: also false once LIVE_TURN_LIMIT no longer allows another reserved
  // live turn (cap reached, or the limit unset/invalid). Evaluated per probe,
  // so exhausting the cap flips health live.
  // (Computed OUTSIDE the handler: b7's static check requires the handler body
  // to reference no config/store/env at all.)
  const rehearsalHealth: Record<string, unknown> = config.rehearsalEnabled
    ? { mode: "rehearsal", stub: false, rehearsal: true }
    : {};
  const liveTurnLimitOpen = (): boolean =>
    deps.liveTurnLimit === undefined || deps.liveTurnLimit.open();
  // B8 fix 2: also false when the code-written safe log could not be opened
  // for append at startup (reason name safe_log_unwritable) — the live path
  // refuses fail-closed rather than run unlogged.
  const safeLogWritable = (deps.safeLog ?? getSafeLogFile())?.writable !== false;
  const liveHealthFields = (): Record<string, unknown> =>
    deps.liveNpcReady === true && liveTurnLimitOpen() && safeLogWritable
      ? { liveNpcReady: true, plaudReady: true }
      : { liveNpcReady: false };
  app.get("/health", (_req, res) => {
    res.json({ ok: true,
      mode: "stub",
      plaudReady: false,
      stub: true,
      ...rehearsalHealth,
      ...liveHealthFields(),
    });
  });

  const auth = (req: Request, res: Response, next: NextFunction) => {
    const presented = bearerToken(req.headers.authorization);
    if (!tokenMatches(presented, config.appToken)) {
      res.status(401).json({ error: { code: "not_found", message: "invalid app token" } });
      return;
    }
    next();
  };

  app.post("/sessions", auth, (_req, res) => {
    const s = store.createSession();
    res.status(201).json({ sessionId: s.sessionId, scene: s.scene, createdAt: s.createdAt });
  });

  app.post("/sessions/:id/turns", auth, (req, res) => {
    const sessionId = String(req.params.id);
    const session = store.sessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: { code: "not_found", message: "unknown session" } });
      return;
    }
    const source = req.body?.source;
    if (source !== "plaud") {
      // Mic is parked (plan §2). Plaud is the only live capture source.
      res.status(400).json({ error: { code: "not_found", message: 'B0 accepts source "plaud" only — mic is parked pending approval' } });
      return;
    }
    const turn = store.createTurn(session);
    // LIVE only: the app targets its current scene so the English live NPC is
    // Ah Beng (3) or Ah Lian (4), never Jolly. A valid explicit scene routes
    // the turn there; the stub/mock path keeps the session-owned scene order.
    if (config.liveEnabled) {
      const requested = Number(req.body?.scene);
      if (Number.isInteger(requested) && requested >= 1 && requested <= SCENE_COUNT) {
        turn.scene = requested;
      }
    }
    setImmediate(() => void runTurn(runtime, session, turn));
    res.status(202).json({ turnId: turn.turnId, status: "pending" });
  });

  app.get("/sessions/:id/turns/:turnId", auth, (req, res) => {
    const sessionId = String(req.params.id);
    const turn = store.turns.get(String(req.params.turnId));
    if (!turn || turn.sessionId !== sessionId) {
      res.status(404).json({ error: { code: "not_found", message: "unknown turn" } });
      return;
    }
    res.json(turn.poll);
  });

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "not_found", message: "no such route" } });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiFailure) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    const message = err instanceof Error ? err.message : "internal error";
    res.status(500).json({ error: { code: "timeout", message } });
  });

  return app;
}

interface RunDeps {
  config: Config;
  store: MemoryStore;
  providers: Providers;
  recordedClips: readonly RecordedEnglishClip[];
  livePaidCalls: boolean;
  // B5b: both stay undefined/false while their gates are closed; the stub
  // pipeline never consults either.
  hokkienVoice?: LiveGpuVoiceAttempt;
  // B6b: present only when config.rehearsalEnabled; runTurn prefers it.
  rehearsal?: RehearsalTurnDeps;
  audioSigner: AudioUrlSigner;
  // B7: the gated live capture/ASR/English-voice parts; undefined while the
  // LIVE_NPC gate is closed. runTurn passes them into handleLiveTurn.
  liveCapture?: CaptureProvider;
  liveAsr?: AsrProvider;
  liveEnglishTts?: EnglishTtsProvider;
  // B8: undefined unless the gated live set was built (see AppDeps).
  turnMoney?: TurnMoney;
  // B8 one-turn cap: the in-memory reserved-turn counter (see AppDeps).
  liveTurnLimit?: LiveTurnLimitState;
  // B8 fix 2: per-leg safe log sink resolved at app build (see AppDeps).
  safeLog?: (line: string) => void;
}

// B8 fix 2 — the startup half of the safe log, as importable functions so the
// boot line, the fail-closed flip and the mode statement run under the
// fake-only tests, not only inside the require.main block. bootSafeLog opens
// the code-written log (default $HOME/order-lah-backend-safe.log, mode 600,
// overridable by the non-secret env NAME SAFE_LOG_FILE) and writes the
// identity line. safeLogAssessment then decides liveNpcReady together with
// the resolved live set: an unwritable log forces it false (reason name
// safe_log_unwritable). Raw stdout/stderr is never copied anywhere; `out` is
// injectable for tests.
export interface LiveResolutionLike {
  liveNpcReady: boolean;
  livePaidCalls: boolean;
  refusals: readonly string[];
}
export interface SafeLogConsole {
  log: (line: string) => void;
  error: (line: string) => void;
}

export function bootSafeLog(file: SafeLogFile, out: SafeLogConsole = console): SafeLogFile {
  file.log(safeLogBootLine(Date.now(), process.pid, "order-lah-backend"));
  if (!file.writable) {
    out.error("safe_log_unwritable — the live NPC path fails closed without a writable safe log");
  }
  return file;
}

export function safeLogAssessment(args: {
  file: SafeLogFile;
  live: LiveResolutionLike;
  enabled: boolean;
  rehearsalOn: boolean;
  out?: SafeLogConsole;
}): boolean {
  const out = args.out ?? console;
  const file = args.file;
  // Fail-closed: an unwritable safe log forces the live chain unready —
  // liveNpcReady never true on a path whose leg log cannot be written.
  const npcReady = args.live.liveNpcReady && file.writable;
  if (args.live.liveNpcReady && !file.writable) {
    out.error("liveNpcReady forced false: safe_log_unwritable");
    file.log("[live][startup] liveNpcReady=false reason=safe_log_unwritable");
  }
  if (args.rehearsalOn) {
    out.log("REHEARSAL mode statement (no live capture, no paid or live provider calls)");
  } else if (!args.enabled) {
    out.log("mode: stub — no live provider constructed (LIVE_ENABLED=false)");
  } else {
    if (args.live.livePaidCalls) {
      out.log("LIVE_ENABLED=true and the paid-call opt-in is open: live NPC provider constructed (not called at startup; every call passes the spend gate)");
    }
    if (args.live.refusals.length > 0) {
      // Counts only in the safe log — refusal texts are names, never bodies.
      out.error(`live path stays refused or partial: ${String(args.live.refusals.length)} reason(s)`);
      file.log(`[live][startup] outcome=refused reasons=${String(args.live.refusals.length)}`);
    }
    if (npcReady) {
      out.log("LIVE_NPC chain ready: pinned Plaud recording → hosted ASR → Inworld text → Inworld English voice (constructed only; no call happens at startup)");
      file.log("[live][startup] chain=ready");
    }
  }
  return npcReady;
}

// Startup-time decision ONLY: never called per turn, never called when
// LIVE_ENABLED is off. Reads no secret value into a log — reports the
// missing condition by NAME. Construction has no side effects: the Inworld
// client only performs network work inside reply(), which itself passes
// through the existing spend gate (reserve -> one attempt -> settle/release).
export function resolveLiveSet(
  config: Config,
  stubs: Providers,
  env: NodeJS.ProcessEnv,
):
  | { providers: Providers; livePaidCalls: true; reason: null; spend: FileSpendStore; turnMoney: TurnMoney; npcBoundUsd: number }
  | { providers: Providers; livePaidCalls: false; reason: string } {
  if (env.LIVE_PAID_CALLS !== "YES") {
    return {
      providers: stubs,
      livePaidCalls: false,
      reason: 'LIVE_PAID_CALLS is not exactly "YES" — the paid-call opt-in is closed (default)',
    };
  }
  const credential = env.INWORLD_API_KEY ?? "";
  const model = env.INWORLD_MODEL ?? "";
  if (!credential || !model) {
    return { providers: stubs, livePaidCalls: false, reason: "INWORLD_API_KEY and/or INWORLD_MODEL is not set (values are never logged)" };
  }
  // B8: the typed price table REPLACES the old LIVE_CALL_EST_USD number.
  // A model outside the table has no bound, so it has no reservation and is
  // refused by NAME before anything is constructed — never priced by guess.
  if (!isPriced("inworld-npc", model)) {
    return { providers: stubs, livePaidCalls: false, reason: "INWORLD_MODEL is not the priced NPC model in the 2026-11-27 price table — live set refused (model value not logged)" };
  }
  if (!config.spendLedgerFile) {
    return { providers: stubs, livePaidCalls: false, reason: "SPEND_LEDGER_FILE is not set — no durable spend ledger, live path stays closed" };
  }
  if (config.spendCapUsd === undefined || !Number.isFinite(config.spendCapUsd)) {
    return { providers: stubs, livePaidCalls: false, reason: "SPEND_CAP_USD is not set — the spend cap is mandatory for any live call" };
  }
  let spend: FileSpendStore;
  try {
    spend = FileSpendStore.open(config.spendLedgerFile, config.spendCapUsd);
  } catch (e) {
    return { providers: stubs, livePaidCalls: false, reason: `spend ledger unavailable: ${e instanceof Error ? e.message : "unknown"}` };
  }
  const bounds = turnBounds();
  const turnMoney: TurnMoney = { ledger: makeLiveTurnLedger(spend), router: makeTurnRouter(spend) };
  // Constructed, never invoked here. Money flows ONLY through the turn
  // router: with no bill activated every reserve is null (fail closed).
  const liveNpc = makeInworldNpcProvider({
    creds: { credential, model },
    spend: turnMoney.router.store("inworld-npc"),
    estimatedCostUsd: legBoundUsd("inworld-npc"),
    maxTokens: NPC_MAX_OUTPUT_TOKENS,
    maxRequestBytes: NPC_INPUT_BYTES_BOUND,
  });
  return {
    providers: makeLiveNpcProviders(stubs, liveNpc),
    livePaidCalls: true,
    reason: null,
    spend,
    turnMoney,
    npcBoundUsd: bounds.npcUsd,
  };
}

export interface LiveNpcResolution {
  providers: Providers;
  livePaidCalls: boolean;
  // B7: true ONLY when the full live chain (Plaud-by-id cloud fetch, hosted
  // ASR, Inworld text, Inworld English voice) is configured, gate-ready and
  // backed by a real transport. Never true on a fallback.
  liveNpcReady: boolean;
  liveCapture?: CaptureProvider;
  liveAsr?: AsrProvider;
  liveEnglishTts?: EnglishTtsProvider;
  // B8: the ONE-reservation-per-turn money pair backing the live clients.
  turnMoney?: TurnMoney;
  // Why anything stays closed — each entry names the missing element by NAME
  // only (never a value, never a key).
  refusals: string[];
}

// B7 STEP 2f/g: construction of the LIVE NPC chain (pinned Plaud recording →
// hosted MERaLiON ASR → Inworld text → Inworld English voice), behind THREE
// stacked gates: LIVE_ENABLED (config), LIVE_NPC=YES (this feature's opt-in,
// default OFF) and the existing LIVE_PAID_CALLS spend opt-in via
// resolveLiveSet. Every external call below carries the ONE shared durable
// spend store, so each reserve → attempt → settle/release pair is atomic and
// capped before any provider sees traffic. Any missing element returns
// refusals and constructs NOTHING on that leg — no newest-recording fallback,
// no local copy, no silent default voice. Construction performs no network
// call; work happens only inside reply()/transcribe()/synthesize()/fetch().
export function resolveLiveNpc(
  config: Config,
  stubs: Providers,
  env: NodeJS.ProcessEnv,
  deps: {
    audioCache: AudioCache;
    audioSigner: AudioUrlSigner;
    // AUDIO_URL_SECRET presence (the value is never passed on or logged).
    secretConfigured: boolean;
    // A real Plaud Cloud transport exists only if the caller supplies this
    // pair; the verified interface is PlaudSource{listFiles,get} +
    // AudioConverter (plaud/client.ts). The current build has no in-process
    // credential transport (the MCP route is unresolved), so production
    // startup passes null and the Plaud leg is refused by NAME.
    plaud: { source: PlaudSource; converter: AudioConverter } | null;
    asrTransport?: AsrTransport;
  },
): LiveNpcResolution {
  const closed = (reason: string): LiveNpcResolution => ({
    providers: stubs,
    livePaidCalls: false,
    liveNpcReady: false,
    refusals: [reason],
  });
  if (!config.liveEnabled) return closed("LIVE_ENABLED is false — no live provider is constructed at all");
  if (!config.liveNpcEnabled) {
    return closed('LIVE_NPC is not exactly "YES" — the live NPC chain opt-in is closed (default)');
  }
  const live = resolveLiveSet(config, stubs, env);
  if (!live.livePaidCalls) {
    return { providers: live.providers, livePaidCalls: false, liveNpcReady: false, refusals: [live.reason] };
  }
  // Both paid gates are open; from here refusals are per-leg. The NPC text
  // leg (Inworld) is already built inside resolveLiveSet and shares live.spend.
  const refusals: string[] = [];

  // Plaud leg: pinned recording by id via PLAUD_RECORDING_ID, cloud fetch
  // only. Without a wired Plaud Cloud transport there is nothing to call.
  let liveCapture: CaptureProvider | undefined;
  if (config.plaudRecordingId === "") {
    refusals.push("PLAUD_RECORDING_ID is not set — the pinned Plaud Cloud recording id is mandatory");
  } else if (deps.plaud === null) {
    refusals.push(
      "no Plaud Cloud transport is wired in this build (PLAUD_MCP_BIN is not set or the binary is absent; MCP credential route stays opt-in) — the pinned recording is never substituted by a local or newest fallback",
    );
  } else if (config.plaudRecordingId !== "") {
    liveCapture = makePlaudByIdCaptureProvider({
      recordingId: config.plaudRecordingId,
      source: deps.plaud.source,
      converter: deps.plaud.converter,
    });
  }

  // ASR leg: hosted MERaLiON on the 0-USD free tier (B8). Money never gates
  // this leg — the LOCAL counters do: 5 req/min, 1K req/month, 1 audio-hour
  // per month and the token ceiling, with 429 or quota a permanent STOP
  // (never a retry). The invoker captures globalThis.fetch by reference;
  // tests inject a fake transport instead. No key value is ever read into a
  // message.
  let liveAsr: AsrProvider | undefined;
  if (config.meralionApiKey === "") {
    refusals.push("MERALION_API_KEY is not set (presence is required; the value is never logged)");
  } else {
    const inner = deps.asrTransport ?? makeFetchAsrTransport();
    const usage = new MeralionUsage();
    const transport: AsrTransport = async (req) => {
      const gate = usage.check();
      if (!gate.ok) {
        throw new StubFailure("asr_failed", `${gate.reason} — request not sent`);
      }
      const seconds = asrBodyAudioSeconds(req.body);
      try {
        const res = await inner(req);
        usage.record({ status: res.status, totalTokens: extractUsageTotalTokens(res.json), audioSeconds: seconds });
        return res;
      } catch (e) {
        usage.record({ status: 0, totalTokens: null, audioSeconds: seconds });
        throw e;
      }
    };
    liveAsr = makeMeralionAsrProvider({
      apiKey: config.meralionApiKey,
      url: asrUrlFrom(config.meralionBaseUrl),
      transport,
    });
  }

  // English voice leg: the existing Inworld TTS client, spending ONLY
  // through the turn router's inworld-tts leg store at the 300-char bound,
  // with signed-link serving. The verified map (jolly->Jason,
  // ahbeng->Mortimer, ahlian->Sarah) supplies the voice ids; an explicit
  // INWORLD_TTS_VOICE_ID override still wins when set.
  let liveEnglishTts: EnglishTtsProvider | undefined;
  const ttsCredential = env.INWORLD_API_KEY ?? "";
  if (ttsCredential === "") {
    refusals.push("INWORLD_API_KEY is not set — the English voice leg cannot be built (value never logged)");
  } else if (config.ttsFallbackModel !== "" && !isPriced("inworld-tts", config.ttsFallbackModel)) {
    refusals.push("TTS_FALLBACK_MODEL is set to a model not in the 2026-11-27 price table — the voice leg is refused rather than priced by guess (model value not logged)");
  } else {
    liveEnglishTts = makeInworldTtsProvider({
      creds: { credential: ttsCredential },
      spend: live.turnMoney.router.store("inworld-tts"),
      estimatedCostUsd: legBoundUsd("inworld-tts"),
      maxTextChars: TTS_CHAR_BOUND,
      cache: deps.audioCache,
      voiceIdOverride: config.inworldTtsVoiceId,
      signer: deps.audioSigner,
      fallbackModelId: config.ttsFallbackModel === "" ? undefined : config.ttsFallbackModel,
    });
  }

  // Signed-link leg: without the secret every live audioUrl would be
  // unservable, so readiness requires it too.
  if (!deps.secretConfigured) {
    refusals.push("AUDIO_URL_SECRET is not set — live audio links could not be signed or served");
  }

  return {
    providers: live.providers,
    livePaidCalls: true,
    // Ready ONLY when every leg built without a refusal.
    liveNpcReady: refusals.length === 0 && liveCapture !== undefined && liveAsr !== undefined && liveEnglishTts !== undefined,
    liveCapture,
    liveAsr,
    liveEnglishTts,
    turnMoney: live.turnMoney,
    refusals,
  };
}

const WORKER_SOURCE_FILE = path.join(__dirname, "..", "worker", "server.py");

export interface GpuAttemptResolution {
  // null = gate closed: nothing GPU-shaped was constructed, so no GPU call and
  // no GPU spend is possible in this process.
  hokkienVoice: GpuVoiceAttempt | null;
  // Why the gate is closed, by NAME only (never a value, never a key).
  refusals: string[];
  // What the durable job ledger said at boot, if it remembered a job.
  startupBlocker: string | null;
}

// B5b B: construction of the GPU (Nosana) Hokkien attempt, behind BOTH gates —
// the NPC live gate above AND the separate, default-closed NOSANA_PAID_CALLS
// opt-in with its complete config (loadNosanaGate). Any single missing element
// returns refusals and constructs NOTHING: with no object there is no code
// path to the GPU subsystem, hence zero provider calls and zero spend.
// Construction itself performs no network call — the api/transport adapters
// are only given an invoker; nothing is invoked until a turn calls
// synthesizeHokkien.
export function resolveGpuAttempt(
  env: NodeJS.ProcessEnv,
  deps: { npcLiveOpen: boolean; audioCache: AudioCache; audioSigner: AudioUrlSigner; invoke?: HttpInvoker },
): GpuAttemptResolution {
  const refuse = (reasons: string[]): GpuAttemptResolution => ({ hokkienVoice: null, refusals: reasons, startupBlocker: null });
  if (!deps.npcLiveOpen) {
    return refuse(["the NPC live gate is closed — the GPU voice requires BOTH paid-call opt-ins (LIVE_PAID_CALLS and NOSANA_PAID_CALLS), never one alone"]);
  }
  // The verified deployment API host is the adapter's default; an explicit
  // NOSANA_API_BASE still wins.
  const gate = loadNosanaGate({ ...env, NOSANA_API_BASE: env.NOSANA_API_BASE ?? DEFAULT_NOSANA_API_BASE });
  if (!gate.open || gate.params === null) return refuse(gate.refusals);
  const params = gate.params;

  const apiKey = env.NOSANA_API_KEY ?? "";
  if (!apiKey) return refuse(["NOSANA_API_KEY is not set (presence is required; the value is never logged)"]);
  let workerToken: string;
  try {
    workerToken = workerTransportToken(env);
  } catch (e) {
    return refuse([e instanceof Error ? e.message : "NOSANA_WORKER_TOKEN is not set"]);
  }
  // B5b D: without a durable job ledger a restart forgets an outstanding billable
  // job, so the GPU path stays closed rather than running memory-only state.
  const stateFile = env.NOSANA_JOB_STATE_FILE ?? "";
  if (!stateFile) {
    return refuse(["NOSANA_JOB_STATE_FILE is not set — GPU job state would be memory-only, so a restart could start a second billable job beside one it cannot account for"]);
  }
  // B5b A: audio is only worth paying for if a signed link can be issued for
  // it. Without the secret the route refuses and every run would end
  // unservable — refuse before any money moves instead.
  if (audioUrlSecretFrom(env) === "") {
    return refuse(["AUDIO_URL_SECRET is not set — no signed audio link could be issued, so a paid GPU run would produce unservable audio"]);
  }

  let spend: FileSpendStore;
  try {
    spend = FileSpendStore.open(params.spendLedgerFile, params.spendCapUsd);
  } catch (e) {
    return refuse([`GPU spend ledger unavailable: ${e instanceof Error ? e.message : "unknown"}`]);
  }
  let serverSource: string;
  try {
    serverSource = readFileSync(WORKER_SOURCE_FILE, "utf8");
  } catch {
    return refuse(["worker/server.py could not be read — the deployment body is built from that source, so the GPU path stays closed"]);
  }
  let invoke: HttpInvoker;
  try {
    invoke = deps.invoke ?? makeFetchInvoker();
  } catch (e) {
    return refuse([e instanceof Error ? e.message : "this runtime exposes no HTTP request function"]);
  }

  const api = createNosanaApi({ apiKey, apiBase: params.apiBase, invoke });
  const transport = createWorkerTransport({ invoke, secrets: [apiKey, workerToken] });
  // The ONE sanctioned audio sink: store the accepted bytes in the cache's
  // LIVE namespace, then ask the signer for a link. A cache write failure or
  // a signer that issues nothing propagates as null/throw, which the lifecycle
  // reports as gpu_audio_unservable — never as served.
  const serve = async (text: string, bytes: Uint8Array): Promise<string | null> => {
    const key = cacheAudioKey(text, HOKKIEN_VOICE_ID, HOKKIEN_TTS_MODEL);
    await deps.audioCache.put(key, bytes, "live");
    return deps.audioSigner.sign(key);
  };
  const lifecycle = makeGpuLifecycle({
    api,
    transport,
    spend,
    gate,
    workerToken,
    serverSource,
    secrets: [apiKey, workerToken],
    stateFile,
    serve,
  });
  return { hokkienVoice: lifecycle, refusals: [], startupBlocker: lifecycle.startupBlocker() };
}

if (require.main === module) {
  const config = loadConfig();
  if (!config.appToken) {
    console.error("APP_TOKEN not set — refusing to start (fail closed)");
    process.exit(1);
  }
  // B2: the running server uses the TEMPORARY local file audio cache so
  // cached English audio survives restarts. An unwritable cache directory
  // is reported explicitly and the server refuses to start (fail closed) —
  // never a silent fall back to in-memory-only caching.
  let audioCache: AudioCache;
  try {
    audioCache = FileAudioCache.open(config.audioCacheDir);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    console.error("audio cache unavailable — refusing to start (fail closed)");
    process.exit(1);
  }
  // B8 fix 2: the safe-log boot (open + identity line + unwritable notice)
  // runs FIRST, before the live set resolves; the rest of the startup logging
  // happens in safeLogAssessment after the live resolution.
  const safeLogStart = bootSafeLog(openSafeLog(process.env));
  setSafeLogFile(safeLogStart);
  // The live provider set exists ONLY behind both switches: LIVE_ENABLED in
  // config and the separate LIVE_PAID_CALLS=YES opt-in read here at startup.
  // Anything missing (including the cap, the estimate or the ledger) keeps
  // the stub providers, and every LIVE_ENABLED turn then fails closed with
  // live_refused. Providers are constructed here, never invoked.
  // B6b: REHEARSAL short-circuits the live construction entirely — no Inworld,
  // Nosana, MERaLiON or Plaud object is ever built in rehearsal mode.
  const rehearsalOn = config.rehearsalEnabled;
  if (rehearsalOn && config.rehearsalClipsDir === "") {
    console.error("REHEARSAL_MODE=YES but REHEARSAL_CLIPS_DIR is not set — refusing to start (fail closed)");
    process.exit(1);
  }
  const stubProviders = makeStubProviders({}, audioCache);
  // B5b A: the signed-link key, read by NAME here and never printed. Unset is
  // a legitimate state — the signed route then refuses and issues no URL.
  // (Read BEFORE the live resolution: B7's English-voice leg needs the signer
  // at construction time.)
  const audioUrlSecret = audioUrlSecretFrom(process.env);
  if (rehearsalOn && audioUrlSecret === "") {
    console.error("REHEARSAL_MODE=YES requires AUDIO_URL_SECRET — rehearsal serves only signed links; refusing to start (fail closed)");
    process.exit(1);
  }
  const audioSigner = makeAudioUrlSigner(audioUrlSecret, config.publicBaseUrl);
  // B7: the whole live NPC chain (and each leg's refusals) resolves here, at
  // startup, never per turn. B8: the Plaud pair is built ONLY when
  // PLAUD_MCP_BIN names an existing absolute binary; otherwise plaud:null is
  // honest — the Plaud leg refuses by name and the pinned recording is never
  // substituted by a local or newest fallback.
  const plaudBin = config.plaudMcpBin;
  const plaudPair: { source: PlaudSource; converter: AudioConverter } | null = plaudMcpBinUsable(plaudBin)
    ? (() => {
        const opts = { bin: plaudBin };
        return { source: makePlaudMcpSource(opts), converter: makePlaudMcpConverter(opts) };
      })()
    : null;
  const live = !rehearsalOn && config.liveEnabled
    ? resolveLiveNpc(config, stubProviders, process.env, {
        audioCache,
        audioSigner,
        secretConfigured: audioUrlSecret !== "",
        plaud: plaudPair,
      })
    : { providers: stubProviders as Providers, livePaidCalls: false, liveNpcReady: false, refusals: [] as string[], turnMoney: undefined as TurnMoney | undefined };
  // B8 fix 2: the fail-closed npcReady decision and the mode statement run in
  // the importable safeLogAssessment (proven offline by test/b8-safe-log.ts),
  // against the log opened above before the live set resolved.
  const npcReady = safeLogAssessment({
    file: safeLogStart,
    live,
    enabled: config.liveEnabled,
    rehearsalOn: rehearsalOn,
  });
  // B5b B: the GPU Hokkien attempt, constructed ONLY behind both paid-call
  // gates. A closed gate constructs nothing and names why; nothing here calls
  // or costs anything at startup. REHEARSAL never constructs one at all.
  const gpu = rehearsalOn
    ? { hokkienVoice: null, refusals: ["rehearsal mode never constructs the GPU voice"], startupBlocker: null }
    : resolveGpuAttempt(process.env, {
        npcLiveOpen: live.livePaidCalls,
        audioCache,
        audioSigner,
      });
  if (gpu.hokkienVoice === null) {
    console.log(`GPU Hokkien voice: gate closed, no GPU object constructed — ${gpu.refusals.join(" | ")}`);
  } else if (gpu.startupBlocker !== null) {
    console.error(`GPU Hokkien voice constructed but starts are blocked: ${gpu.startupBlocker}`);
  } else {
    console.log("GPU Hokkien voice constructed (both paid-call gates open); never called at startup, every run passes the GPU spend gate");
  }
  // Recorded clips only count if their file really exists in the static dir.
  const recordedClips = filterExistingClips(APPROVED_RECORDED_ENGLISH_CLIPS, path.join(__dirname, "..", "audio"));
  // B8 one-turn cap: built ONCE at startup from config.liveTurnLimit. An
  // unset/invalid value is a refuse-all state, never an unlimited one. The
  // in-memory count resets on every restart BY DESIGN — one process, N turns.
  const liveTurnLimit = makeLiveTurnLimit(config.liveTurnLimit);
  if (!liveTurnLimit.open()) {
    console.error(`live turn limit closed: ${liveTurnLimit.refusal()}`);
    safeLogStart.log("[live][startup] turn_limit=closed");
  }
  const app = createApp({
    config,
    providers: live.providers,
    recordedClips,
    livePaidCalls: live.livePaidCalls,
    audioUrlSecret,
    audioCache,
    hokkienVoice: gpu.hokkienVoice ?? undefined,
    liveCapture: live.liveCapture,
    liveAsr: live.liveAsr,
    liveEnglishTts: live.liveEnglishTts,
    liveNpcReady: npcReady,
    turnMoney: live.turnMoney,
    liveTurnLimit,
    safeLog: safeLogStart,
  });
  app.listen(config.port, () => {
    console.log(`orderlah B0 stub backend listening on :${config.port} (mode: stub, live: ${config.liveEnabled})`);
  });
}
