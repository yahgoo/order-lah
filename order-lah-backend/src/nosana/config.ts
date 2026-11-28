// B5 Nosana GPU (Hokkien voice) GATE CONFIG — a SEPARATE switch from the NPC
// live gate. The NPC paid opt-in (LIVE_PAID_CALLS in src/server.ts) NEVER
// authorizes GPU spend, and this gate never authorizes NPC calls: they are
// independently default-closed.
//
// OFFLINE BUILD ONLY: this module reads configuration shape. It opens no
// connection, touches no host and reads no secret VALUE into anything that
// can be logged or persisted — secret presence is exposed as booleans, and
// the worker transport token is fetched separately, only at body-build time.

export const CLIENT_WALL_CLOCK_MAX_MINUTES = 20;

export interface NosanaRunParams {
  // API base URL string, supplied entirely by the environment. Hardcoding a
  // host here would be an unverified claim, so nothing is assumed.
  apiBase: string;
  market: string;
  jobName: string;
  ratePerHourUsd: number;
  holdUsd: number;
  feeUsd: number;
  maxRunMinutes: number;
  spendCapUsd: number;
  spendLedgerFile: string;
  // Presence only — the values never enter this object.
  apiKeyPresent: true;
  workerTokenPresent: true;
}

export interface NosanaGate {
  open: boolean;
  params: NosanaRunParams | null;
  estimateUsd: number | null;
  refusals: string[];
}

function num(v: string | undefined): number | null {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * The GPU run estimate, derived ONLY from configured numbers:
 * hold + rate per hour x max run minutes / 60 + fee.
 * No token counts, no measured minutes — a reservation must never depend on
 * data that only exists after money has been spent.
 */
export function estimateRunCostUsd(p: Pick<NosanaRunParams, "holdUsd" | "ratePerHourUsd" | "feeUsd" | "maxRunMinutes">): number {
  return p.holdUsd + (p.ratePerHourUsd * p.maxRunMinutes) / 60 + p.feeUsd;
}

/**
 * Resolve the GPU gate from an environment record. Every required element is
 * checked; any missing or invalid element is a named refusal and the gate
 * stays closed (no partial opening).
 */
export function loadNosanaGate(env: NodeJS.ProcessEnv): NosanaGate {
  const refusals: string[] = [];

  // Separate, exact, default-closed opt-in. Not "true", not "1", not "yes".
  if (env.NOSANA_PAID_CALLS !== "YES") {
    refusals.push('NOSANA_PAID_CALLS is not exactly "YES" — the GPU paid-call opt-in is closed (default)');
  }

  const apiKey = env.NOSANA_API_KEY ?? "";
  if (!apiKey) refusals.push("NOSANA_API_KEY is not set (presence only is checked; the value is never logged)");

  const apiBase = env.NOSANA_API_BASE ?? "";
  if (!apiBase) {
    refusals.push("NOSANA_API_BASE is not set — TODO(LIVE-BLOCKER): the deployment API host must be confirmed before any real call");
  } else if (!apiBase.startsWith("https://") || apiBase.includes("@") || /\s/.test(apiBase)) {
    // Structural check only: an https URL with no embedded credentials.
    refusals.push("NOSANA_API_BASE must be an https URL without embedded credentials");
  }

  const market = env.NOSANA_MARKET ?? "";
  if (!market) refusals.push("NOSANA_MARKET is not set");

  const jobName = env.NOSANA_JOB_NAME ?? "";
  if (!jobName) refusals.push("NOSANA_JOB_NAME is not set");

  const workerToken = env.NOSANA_WORKER_TOKEN ?? "";
  if (!workerToken) refusals.push("NOSANA_WORKER_TOKEN is not set — the worker requires a Bearer token for transport auth");

  const rate = num(env.NOSANA_RATE_PER_HOUR_USD);
  if (rate === null || rate < 0) refusals.push("NOSANA_RATE_PER_HOUR_USD must be a finite number >= 0");

  const hold = num(env.NOSANA_HOLD_USD);
  if (hold === null || hold < 0) refusals.push("NOSANA_HOLD_USD must be a finite number >= 0");

  const fee = num(env.NOSANA_FEE_USD);
  if (fee === null || fee < 0) refusals.push("NOSANA_FEE_USD must be a finite number >= 0");

  const minutes = num(env.NOSANA_MAX_RUN_MINUTES);
  if (minutes === null || minutes <= 0) {
    refusals.push("NOSANA_MAX_RUN_MINUTES must be a finite number > 0");
  } else if (minutes > CLIENT_WALL_CLOCK_MAX_MINUTES) {
    // Verified ceiling: the client wall clock covers install + load + run.
    refusals.push(`NOSANA_MAX_RUN_MINUTES exceeds the ${CLIENT_WALL_CLOCK_MAX_MINUTES} minute client wall clock limit`);
  }

  const cap = num(env.NOSANA_SPEND_CAP_USD);
  if (cap === null || cap <= 0) refusals.push("NOSANA_SPEND_CAP_USD must be a finite number > 0 — the GPU ledger cap is mandatory");

  const ledger = env.NOSANA_SPEND_LEDGER_FILE ?? "";
  if (!ledger) refusals.push("NOSANA_SPEND_LEDGER_FILE is not set — GPU spend needs its own durable ledger, separate from the NPC ledger");

  if (refusals.length > 0) return { open: false, params: null, estimateUsd: null, refusals };

  const params: NosanaRunParams = {
    apiBase,
    market,
    jobName,
    ratePerHourUsd: rate as number,
    holdUsd: hold as number,
    feeUsd: fee as number,
    maxRunMinutes: minutes as number,
    spendCapUsd: cap as number,
    spendLedgerFile: ledger,
    apiKeyPresent: true,
    workerTokenPresent: true,
  };
  const estimateUsd = estimateRunCostUsd(params);
  if (!(estimateUsd > 0)) {
    return {
      open: false,
      params: null,
      estimateUsd: null,
      refusals: ["the GPU run estimate is not positive — nothing can be reserved, so the path stays closed"],
    };
  }
  return { open: true, params, estimateUsd, refusals: [] };
}

/**
 * The worker transport token, read ONLY at deployment-body build time so it
 * can go into the job's TTS_TOKEN environment entry. It is deliberately NOT
 * part of NosanaRunParams: config objects get snapshotted, logged and
 * persisted by callers, and this value must never appear in any of those.
 * TODO(LIVE-BLOCKER): rotation/reissue policy for this token is unverified.
 */
export function workerTransportToken(env: NodeJS.ProcessEnv): string {
  const token = env.NOSANA_WORKER_TOKEN ?? "";
  if (!token) throw new Error("NOSANA_WORKER_TOKEN is not set — refusing to build a worker deployment body");
  return token;
}

/**
 * Redaction helper for anything that leaves this subsystem: replaces every
 * provided secret value with a marker. Called on failure messages and on
 * persisted state so a token or key can never travel in an error string.
 */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join("[redacted]");
  }
  return out;
}
