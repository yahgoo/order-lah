// B0 config — copies the pattern of backend/src/config.ts but reads ONLY
// B0-relevant variables. Provider keys are deliberately NOT read here: B0 has
// no live code path, so nothing in this process can even see a provider secret.
// dotenv is intentionally not imported (B0 dependency allowlist); pass real
// env vars to the process instead.

export interface Config {
  port: number;
  appToken: string;
  publicBaseUrl: string;
  // Live paths are off by default AND in B0 any live path returns a refusal.
  liveEnabled: boolean;
  // Sum's decision. Unset by design: with no cap, every live path fails closed.
  spendCapUsd: number | undefined;
  // B1: optional path of the durable local spend ledger (JSON file).
  // Empty = no file ledger configured (InMemoryFakeSpend semantics only).
  spendLedgerFile: string;
  // Delay between stub pipeline steps (tests use 0).
  stubStepMs: number;
  // B2: directory for the TEMPORARY local file audio cache (JSON entries,
  // atomic writes). Not a secret; local-only, no deployment claim.
  audioCacheDir: string;
  // B2: flash fallback TTS model id. UNSET by design — an unset id blocks
  // any live fallback call (id UNVERIFIED pending docs confirmation).
  ttsFallbackModel: string;
  // B6b: REHEARSAL mode — recorded clips + fixed approved lines served by
  // THIS server. OFF unless REHEARSAL_MODE is exactly "YES". Independent of
  // LIVE_ENABLED: it never constructs or reaches Inworld, Nosana, MERaLiON
  // or Plaud code, and it performs no paid call.
  rehearsalEnabled: boolean;
  // B6b: directory holding the manifest clips. NO default: rehearsal with no
  // directory configured refuses to start (fail closed).
  rehearsalClipsDir: string;
  // B7: the live NPC path's OWN default-closed switch. LIVE_ENABLED opens the
  // branch, LIVE_PAID_CALLS is the paid-call opt-in — LIVE_NPC=YES is required
  // on top of both for the full Plaud→ASR→NPC→TTS chain (fail closed).
  liveNpcEnabled: boolean;
  // B7: pinned Plaud Cloud recording id (never "newest"): this id ONLY.
  plaudRecordingId: string;
  // B7: MERaLiON hosted ASR config — key presence only is checked here; the
  // value never enters a log. Base URL empty => the documented host constant.
  meralionApiKey: string;
  meralionBaseUrl: string;
  // B8: absolute path of the installed Plaud MCP binary (PLAUD_MCP_BIN).
  // Empty or non-existent = the Plaud leg is refused and liveNpcReady stays
  // false — no newest/local fallback is ever tried.
  plaudMcpBin: string;
  // B7: optional Inworld English voice id override. When unset the verified
  // map serves the live speakers (jolly->Jason, ahbeng->Mortimer,
  // ahlian->Sarah); speakers outside the map stay a refusal, never a default.
  inworldTtsVoiceId: string;
  // B8 one-turn cap: count of live turns this process may reserve money for.
  // Unset or invalid (anything but 0 or a positive integer) => live turns are
  // refused fail-closed. In-memory only: a restart clears the count.
  liveTurnLimit: number | null;
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === "") return dflt;
  return v === "true";
}

// LIVE_TURN_LIMIT: only 0 or a positive integer is valid. Anything else
// (unset, blank, negative, fractional, garbage) yields null = refuse live.
function turnLimit(v: string | undefined): number | null {
  if (v === undefined || v === "" || !/^\d+$/.test(v)) return null;
  return Number(v);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 8787),
    appToken: env.APP_TOKEN ?? "",
    publicBaseUrl: env.PUBLIC_BASE_URL ?? "",
    liveEnabled: bool(env.LIVE_ENABLED, false),
    spendCapUsd:
      env.SPEND_CAP_USD === undefined || env.SPEND_CAP_USD === ""
        ? undefined
        : Number(env.SPEND_CAP_USD),
    spendLedgerFile: env.SPEND_LEDGER_FILE ?? "",
    stubStepMs: Number(env.STUB_STEP_MS ?? 50),
    // Empty AUDIO_CACHE_DIR falls back to the default local dir (the cache
    // always has somewhere to live; disabling it is not a B2 option).
    audioCacheDir: env.AUDIO_CACHE_DIR || "audio-cache",
    ttsFallbackModel: env.TTS_FALLBACK_MODEL ?? "",
    rehearsalEnabled: env.REHEARSAL_MODE === "YES",
    rehearsalClipsDir: env.REHEARSAL_CLIPS_DIR ?? "",
    liveNpcEnabled: env.LIVE_NPC === "YES",
    plaudRecordingId: env.PLAUD_RECORDING_ID ?? "",
    meralionApiKey: env.MERALION_API_KEY ?? "",
    meralionBaseUrl: env.MERALION_BASE_URL ?? "",
    plaudMcpBin: env.PLAUD_MCP_BIN ?? "",
    inworldTtsVoiceId: env.INWORLD_TTS_VOICE_ID ?? "",
    liveTurnLimit: turnLimit(env.LIVE_TURN_LIMIT),
  };
}
