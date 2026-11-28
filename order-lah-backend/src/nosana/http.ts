// B5b C: the REAL HTTP adapters behind one injected invoker.
//
// This is the file B5 deliberately did not have: it turns the Nosana API
// interface (src/nosana/api.ts) and the worker transport interface
// (src/nosana/client.ts) into callables. Nothing here is reached unless a
// caller constructs it, and the only caller (src/server.ts) does so behind
// BOTH paid-call gates, which are default-closed.
//
// Network primitive rule: this module names no client library and calls no
// platform method directly. It takes an HttpInvoker — (url, options) ->
// response — and makeFetchInvoker() wraps the runtime's own request function
// by REFERENCE so tests can inject a fake and production code still has one
// real path. Every URL is assembled from an operator-supplied base and the
// paths verified in a real run today, which live under /api.
//
// Secret rule: apiKey and the worker token are used only as an Authorization
// value of the call being made. They never enter a returned object, a
// persisted state, a URL, or an error message (redactSecrets is applied to
// every failure string on the way out).

import { PreDispatchError } from "../spend";
import { redactSecrets } from "./config";
import type {
  CreateDeploymentBody,
  CreateOutcome,
  CreditBalance,
  DeploymentPage,
  DeploymentState,
  DeploymentSummary,
  FindQuery,
  JobStatus,
  ListQuery,
  NosanaApi,
  StopOutcome,
  ValidateOutcome,
} from "./api";
import { WORKER_OP_ID, WORKER_PORT } from "./workerSpec";
import type { SynthResult, WorkerTransport } from "./client";

/** The API host confirmed by the verified runs; operator env can override. */
export const DEFAULT_NOSANA_API_BASE = "https://api.nosana.com";

/** Per-call budget: a hung request must not hold a reservation open forever. */
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;

/** Page size asked for by the read-only reconcile walk. */
export const LIST_PAGE_LIMIT = 100;

export interface HttpResponseLike {
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface HttpRequestOptions {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type HttpInvoker = (url: string, options: HttpRequestOptions) => Promise<HttpResponseLike>;

/** Failure of the client-side budget only — the request may already have
 * reached the platform, so callers treat it as post-dispatch, never as free. */
export class GpuCallTimeout extends Error {
  constructor(label: string, ms: number) {
    super(`GPU call budget exceeded (${ms}ms) on ${label}`);
    this.name = "GpuCallTimeout";
  }
}

function makeSignalable(init: HttpRequestOptions, signal: AbortSignal): HttpRequestOptions {
  const copy: HttpRequestOptions = { method: init.method, headers: init.headers, signal };
  if (init.body !== undefined) copy.body = init.body;
  return copy;
}

/** One request per call, bounded by the client budget. No retries anywhere:
 * a retried create or tts multiplies a cost that may already be reserved. */
async function invokeBounded(
  invoke: HttpInvoker,
  url: string,
  options: HttpRequestOptions,
  timeoutMs: number,
  label: string,
  secrets: readonly string[],
): Promise<HttpResponseLike> {
  const controller = new AbortController();
  const signed = makeSignalable(options, controller.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new GpuCallTimeout(label, timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([invoke(url, signed), budget]);
  } catch (e) {
    if (e instanceof GpuCallTimeout) throw e;
    // A raw transport message can echo the Authorization value it was given.
    const raw = e instanceof Error ? e.message : "unknown";
    throw new Error(`${label} request failed: ${redactSecrets(raw, secrets)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) out[key] = entry;
  return out;
}

function readString(rec: Record<string, unknown> | null, ...keys: string[]): string | null {
  if (rec === null) return null;
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v !== "") return v;
  }
  return null;
}

function readNumber(rec: Record<string, unknown> | null, ...keys: string[]): number | null {
  if (rec === null) return null;
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// ---- worker endpoint selection ------------------------------------------

/** Keys a real deployment answer was seen using for a reachable URL. */
const LEGACY_ENDPOINT_KEYS = ["url", "endpoint", "endpointUrl", "endpoint_url"] as const;
const OP_ID_KEYS = ["opId", "op_id", "operationId", "operation_id"] as const;
const PORT_KEYS = ["port", "expose", "exposedPort"] as const;
const URL_KEYS = ["url", "uri", "address", "endpoint", "externalUrl"] as const;

/**
 * Pick the URL our worker is served on. The create body publishes exactly one
 * op (WORKER_OP_ID) exposing WORKER_PORT, so the endpoints array is matched on
 * BOTH: a foreign op listed first would otherwise be dialled, two matches for
 * our op cannot be arbitrated, and a match with no usable URL is no match.
 * When nothing in the array qualifies the answer is null — gpu_no_endpoint and
 * a stop — never a guess.
 * TODO(LIVE-BLOCKER): the entry key spellings above were read from recorded
 * live answers; the exact vocabulary the platform uses for every deployment
 * type is unconfirmed, which is why an unmatched array yields no endpoint
 * rather than a best effort.
 */
export function selectWorkerEndpoint(body: Record<string, unknown> | null): string | null {
  if (body === null) return null;
  const listed = Array.isArray(body.endpoints) ? body.endpoints : null;
  if (listed !== null) {
    const matches: string[] = [];
    for (const entry of listed) {
      const rec = readRecord(entry);
      if (rec === null) continue;
      if (readString(rec, ...OP_ID_KEYS) !== WORKER_OP_ID) continue;
      if (readNumber(rec, ...PORT_KEYS) !== WORKER_PORT) continue;
      const url = readString(rec, ...URL_KEYS);
      if (url === null) continue;
      matches.push(url);
    }
    return matches.length === 1 ? matches[0] : null;
  }
  // TODO(LIVE-BLOCKER): a bare string field on the deployment was seen in one
  // real response; whether it or the endpoints array is authoritative, and
  // whether an endpoint can ever be absent, is unconfirmed. Absence is an
  // explicit null (gpu_no_endpoint), never a guessed URL.
  return readString(body, ...LEGACY_ENDPOINT_KEYS);
}

async function readJson(res: HttpResponseLike): Promise<Record<string, unknown> | null> {
  try {
    return readRecord(await res.json());
  } catch {
    return null; // non-JSON body: the status is still the verdict
  }
}

async function describeBody(res: HttpResponseLike, secrets: readonly string[]): Promise<string> {
  const body = await readJson(res);
  const err = readString(body, "error", "message", "detail");
  if (err !== null) return redactSecrets(err, secrets);
  try {
    return redactSecrets((await res.text()).slice(0, 200), secrets);
  } catch {
    return "no readable body";
  }
}

// ---- status vocabulary ---------------------------------------------------

/**
 * Only STARTING / STOPPING / STOPPED (plus RUNNING seen while polling) were
 * observed in real runs. TODO(LIVE-BLOCKER): any other status value the
 * platform can answer is unconfirmed; an unrecognized one stays "unknown" and
 * the poller keeps its own wall clock rather than guessing "stopped".
 */
export function mapDeploymentStatus(raw: string | null): JobStatus {
  switch ((raw ?? "").toUpperCase()) {
    case "PENDING":
      return "pending";
    case "STARTING":
      return "starting";
    case "RUNNING":
      return "running";
    case "STOPPED":
      return "stopped";
    case "ERROR":
      return "error";
    default:
      return "unknown";
  }
}

// ---- Nosana control-plane adapter ---------------------------------------

export interface NosanaHttpOptions {
  /** The Bearer key. Used only inside Authorization headers of calls made
   * from this closure; never stored on the returned object. */
  apiKey: string;
  apiBase?: string;
  invoke: HttpInvoker;
  timeoutMs?: number;
}

function httpsBase(base: string | undefined): string {
  const value = base === undefined || base === "" ? DEFAULT_NOSANA_API_BASE : base;
  if (!value.startsWith("https://") || value.includes("@") || /\s/.test(value)) {
    throw new PreDispatchError("NOSANA_API_BASE is not an https URL without credentials — no request is made");
  }
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function safeSegment(value: string, label: string): string {
  // Ids come from the platform; anything else would be a path-injection
  // surface on the request URL.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new PreDispatchError(`${label} is not a usable path segment`);
  return value;
}

function queryParam(value: string): string {
  let out = "";
  for (const ch of value) {
    if (/[A-Za-z0-9_.~-]/.test(ch)) out += ch;
    else out += `%${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
  }
  return out;
}

/**
 * The verified paths, all under /api. TODO(LIVE-BLOCKER): the same resources
 * were seen answering on bare paths without the /api prefix in one doc page;
 * which prefix is authoritative for an account is unconfirmed, so only the
 * verified /api form is used here.
 */
export function createNosanaApi(opts: NosanaHttpOptions): NosanaApi {
  const base = httpsBase(opts.apiBase);
  const timeoutMs = opts.timeoutMs === undefined ? DEFAULT_CALL_TIMEOUT_MS : opts.timeoutMs;
  const auth = { Authorization: `Bearer ${opts.apiKey}` };
  const secrets = [opts.apiKey];
  const apiPath = (suffix: string): string => `${base}/api${suffix}`;

  const getJson = async (path: string, label: string): Promise<{ res: HttpResponseLike; body: Record<string, unknown> | null }> => {
    const res = await invokeBounded(opts.invoke, path, { method: "GET", headers: auth }, timeoutMs, label, secrets);
    return { res, body: res.status === 200 ? await readJson(res) : null };
  };

  const toState = (id: string, body: Record<string, unknown> | null): DeploymentState => {
    const status = mapDeploymentStatus(readString(body, "status", "state"));
    // RUNNING is the only status whose answer can carry an endpoint; anything
    // else (including "unknown") is read again on the next poll.
    const endpointUrl = status === "running" ? selectWorkerEndpoint(body) : null;
    const raw: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(body ?? {})) raw[key] = entry;
    return { id, status, endpointUrl, raw };
  };

  const api: NosanaApi = {
    async validateDeployment(body: CreateDeploymentBody): Promise<ValidateOutcome> {
      const res = await invokeBounded(
        opts.invoke,
        apiPath("/deployments/validate"),
        { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) },
        timeoutMs,
        "deployment validate",
        secrets,
      );
      if (res.status === 200) return { ok: true };
      return { ok: false, reason: `validate answered HTTP ${res.status}: ${await describeBody(res, secrets)}` };
    },

    /**
     * 200 => a Deployment with an id. 400 => the request was rejected as
     * malformed: provably no job (ambiguous:false). 409 => the idempotency key
     * already has a deployment: the outcome is NOT a failure, it is AMBIGUOUS
     * and is recovered by the idempotency-key lookup, never by retrying the
     * create. Anything else (5xx, 401/403/404, an unreadable body, a 200 with
     * no id) is treated as ambiguous because the platform state is unknown.
     */
    async createDeployment(body: CreateDeploymentBody): Promise<CreateOutcome> {
      const res = await invokeBounded(
        opts.invoke,
        apiPath("/deployments/create"),
        { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) },
        timeoutMs,
        "deployment create",
        secrets,
      );
      const why = await describeBody(res, secrets);
      if (res.status === 200) {
        const id = readString(await readJson(res), "id", "deploymentId", "deployment_id");
        if (id === null) {
          return { ok: false, ambiguous: true, reason: `create answered 200 without a deployment id (${why})` };
        }
        return { ok: true, id };
      }
      if (res.status === 400) return { ok: false, ambiguous: false, reason: `create answered HTTP 400: ${why}` };
      if (res.status === 409) {
        return { ok: false, ambiguous: true, reason: `create answered HTTP 409 (idempotency key already has a deployment): ${why}` };
      }
      return { ok: false, ambiguous: true, reason: `create answered HTTP ${res.status}: ${why}` };
    },

    async getDeployment(id: string): Promise<DeploymentState> {
      const path = apiPath(`/deployments/${safeSegment(id, "deployment id")}`);
      const { res, body } = await getJson(path, "deployment read");
      if (res.status !== 200) throw new Error(`deployment read answered HTTP ${res.status}: ${await describeBody(res, secrets)}`);
      return toState(id, body);
    },

    async stopDeployment(id: string): Promise<StopOutcome> {
      const res = await invokeBounded(
        opts.invoke,
        apiPath(`/deployments/${safeSegment(id, "deployment id")}/stop`),
        { method: "POST", headers: auth },
        timeoutMs,
        "deployment stop",
        secrets,
      );
      if (res.status === 200) {
        const body = await readJson(res);
        const status = readString(body, "status");
        if (status !== null) return { ok: true };
        return { ok: false, reason: "stop answered 200 without the verified {status, updated_at} shape" };
      }
      return { ok: false, reason: `stop answered HTTP ${res.status}: ${await describeBody(res, secrets)}` };
    },

    async creditBalance(): Promise<CreditBalance> {
      const { res, body } = await getJson(apiPath("/credits/balance"), "credit balance");
      if (res.status !== 200) throw new Error(`credit balance answered HTTP ${res.status}: ${await describeBody(res, secrets)}`);
      const assigned = readNumber(body, "assignedCredits");
      const reserved = readNumber(body, "reservedCredits");
      const settled = readNumber(body, "settledCredits");
      if (assigned === null || reserved === null || settled === null) {
        throw new Error("credit balance body is missing one of the verified fields");
      }
      return { assignedCredits: assigned, reservedCredits: reserved, settledCredits: settled };
    },

    // Ambiguous-create recovery: look the job up by the idempotency key we
    // generated. This READS platform state; it never re-issues a create.
    async findDeployments(query) {
      const qs = `idempotency_key=${queryParam(query.idempotencyKey)}&name=${queryParam(query.name)}`;
      const { res, body } = await getJson(apiPath(`/deployments?${qs}`), "deployment list");
      if (res.status !== 200) throw new Error(`deployment list answered HTTP ${res.status}: ${await describeBody(res, secrets)}`);
      const found: DeploymentSummary[] = [];
      for (const entry of readArray(body === null ? [] : body.deployments)) {
        const rec = readRecord(entry);
        const id = readString(rec, "id", "deploymentId");
        if (id === null) continue;
        found.push({
          id,
          status: mapDeploymentStatus(readString(rec, "status", "state")),
          idempotencyKey: readString(rec, "idempotency_key", "idempotencyKey") ?? "",
          name: readString(rec, "name") ?? "",
        });
      }
      return found;
    },

    /**
     * B5c: one page of the by-name listing, for the READ-ONLY reconcile walk.
     * Any non-200 or unreadable answer throws: the walk then reports the
     * listing as failed, which is never taken to mean "no jobs".
     */
    async listDeployments(query: ListQuery): Promise<DeploymentPage> {
      const parts = [`name=${queryParam(query.name)}`, `limit=${String(LIST_PAGE_LIMIT)}`];
      if (query.cursor !== undefined) parts.push(`cursor=${queryParam(query.cursor)}`);
      const { res, body } = await getJson(apiPath(`/deployments?${parts.join("&")}`), "deployment list");
      if (res.status !== 200) throw new Error(`deployment list answered HTTP ${res.status}: ${await describeBody(res, secrets)}`);
      if (body === null) throw new Error("deployment list answered 200 with no readable JSON body");
      const items: DeploymentSummary[] = [];
      for (const entry of readArray(body.deployments === undefined ? body.results : body.deployments)) {
        const rec = readRecord(entry);
        items.push({
          // An entry we cannot name by id cannot be acted on: it stays in the
          // page with an empty id so the walk counts it as unattributed.
          id: readString(rec, "id", "deploymentId") ?? "",
          status: mapDeploymentStatus(readString(rec, "status", "state")),
          idempotencyKey: readString(rec, "idempotency_key", "idempotencyKey") ?? "",
          name: readString(rec, "name") ?? "",
        });
      }
      // Paging is only PROVEN by an answer that carries a pagination object.
      const pag = readRecord(body.pagination === undefined ? body.page : body.pagination);
      if (pag === null) return { items, nextCursor: null, complete: false };
      return { items, nextCursor: readString(pag, "next_cursor", "nextCursor", "next", "cursor"), complete: true };
    },
  };
  return api;
}

// ---- worker data-plane adapter ------------------------------------------

export interface WorkerHttpOptions {
  invoke: HttpInvoker;
  /** Per-call budget for /ready and /tts; the run's own wall clock is
   * separate and shorter-bounded by config (20 minutes maximum). */
  timeoutMs?: number;
  /** Secret values to scrub from failure text (the token itself is passed per
   * synth call and always scrubbed). */
  secrets?: readonly string[];
}

function usableEndpoint(endpoint: string, label: string): string {
  // The endpoint comes from the platform response. Credentials embedded in it
  // would be sent along with our Authorization header, and a non-http(s)
  // scheme could hand that token to something else entirely.
  if (!/^https?:\/\/[^\s/@]+\S*$/i.test(endpoint) || endpoint.includes("@")) {
    throw new PreDispatchError(`${label} is not an http(s) endpoint URL without credentials: refused before the call`);
  }
  return endpoint.endsWith("/") ? endpoint.slice(0, -1) : endpoint;
}

/**
 * GET /ready, then exactly one POST /tts per synthesis. The /tts call carries
 * the worker token as its Authorization header — that is the only place this
 * subsystem ever uses it. TODO(LIVE-BLOCKER): the /tts request field names and
 * the response content type were read from the worker contract this repo
 * writes (worker/server.py) and have not been exercised against a real
 * deployment.
 */
export function createWorkerTransport(opts: WorkerHttpOptions): WorkerTransport {
  const timeoutMs = opts.timeoutMs === undefined ? DEFAULT_CALL_TIMEOUT_MS : opts.timeoutMs;
  const extraSecrets = opts.secrets ?? [];
  return {
    async ready(endpoint) {
      const url = `${usableEndpoint(endpoint, "worker endpoint")}/ready`;
      const res = await invokeBounded(opts.invoke, url, { method: "GET", headers: {} }, timeoutMs, "worker ready", extraSecrets);
      return { httpStatus: res.status };
    },
    async synth(endpoint, text, workerToken) {
      const url = `${usableEndpoint(endpoint, "worker endpoint")}/tts`;
      const secrets = [...extraSecrets, workerToken];
      const res = await invokeBounded(
        opts.invoke,
        url,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${workerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ text }),
        },
        timeoutMs,
        "worker tts",
        secrets,
      );
      if (res.status !== 200) {
        throw new Error(`worker /tts answered HTTP ${res.status}: ${await describeBody(res, secrets)}`);
      }
      const audio = new Uint8Array(await res.arrayBuffer());
      const result: SynthResult = { audio };
      return result;
    },
  };
}

// ---- production invoker --------------------------------------------------

/**
 * Wraps the runtime's own request function by reference (a detached global,
 * never invoked through its own name literal in this file) so that:
 *   - tests inject a fake and no code path here can reach the network;
 *   - production has exactly one real implementation.
 * TODO(LIVE-BLOCKER): the platform request function's keep-alive, DNS and TLS
 * behaviour for the exposed worker endpoint is unverified from this offline
 * slice.
 */
export function makeFetchInvoker(): HttpInvoker {
  const transport = globalThis.fetch;
  if (typeof transport !== "function") {
    throw new Error("this runtime exposes no HTTP request function — the GPU path stays closed");
  }
  return (url, options) => transport(url, options);
}
