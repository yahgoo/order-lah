// B5 Nosana API SURFACE — an injected interface plus an OFFLINE FAKE.
//
// This module contains NO transport: it names no host, opens no connection
// and calls no network primitive. The real implementation is supplied by the
// caller (a live build would inject one behind the GPU gate in config.ts);
// every B5 test injects makeFakeNosanaApi(). Because nothing here can reach
// the network, "GPU spend" cannot happen in this build at all.

export type JobStatus = "pending" | "starting" | "running" | "stopped" | "error" | "unknown";

/** The container/job shape actually verified in a real create call. */
export interface JobArgs {
  image: string;
  gpu: boolean;
  expose: number;
  env: Record<string, string>;
  cmd: string[];
}

export interface JobOperation {
  id: string;
  type: "container/run";
  args: JobArgs;
}

export interface JobDefinition {
  version: "0.1";
  type: "container";
  meta: { trigger: "api" };
  ops: JobOperation[];
}

export interface CreateDeploymentBody {
  idempotency_key: string;
  name: string;
  market: string;
  replicas: number;
  /** Verified value 60. TODO(LIVE-BLOCKER): its billing meaning is unverified
   * and it is treated as a MINIMUM lifetime, never as a cap. */
  timeout: number;
  strategy: "SIMPLE";
  autostart: true;
  job_definition: JobDefinition;
}

export interface DeploymentState {
  id: string;
  status: JobStatus;
  /** TODO(LIVE-BLOCKER): whether an endpoint can ever be missing is unverified. */
  endpointUrl: string | null;
  raw: Record<string, unknown>;
}

export interface CreditBalance {
  assignedCredits: number;
  reservedCredits: number;
  settledCredits: number;
}

/** One entry of the by-idempotency-key / by-name listing (B5b: the only
 * sanctioned way to recover an ambiguous create — it READS, never re-creates). */
export interface DeploymentSummary {
  id: string;
  status: JobStatus;
  idempotencyKey: string;
  name: string;
}

export interface FindQuery {
  idempotencyKey: string;
  name: string;
}

/** B5c: one page of the by-name listing used by the READ-ONLY reconcile. */
export interface ListQuery {
  /** Only jobs of this name are of interest; the platform may ignore the
   * filter, so the caller re-checks every entry it gets back. */
  name: string;
  /** The token from the previous page's answer. Absent on the first page. */
  cursor?: string;
}

export interface DeploymentPage {
  /** An entry whose id the answer did not carry keeps id "" — it cannot be
   * acted on, so a reconcile counts it as unattributed rather than ignoring it. */
  items: DeploymentSummary[];
  /** The token for the next page. Null ONLY when the answer proves there is no
   * next page; an answer that proves nothing has `complete` false. */
  nextCursor: string | null;
  /** True only when the answer carried explicit pagination info (a token or
   * the absence of one). A walk that cannot rule out another page has not
   * reached the end and must not report anything as confirmed. */
  complete: boolean;
}

export type ValidateOutcome = { ok: true } | { ok: false; reason: string };
/**
 * A refused create carries HOW refused: `ambiguous` true (or absent, the
 * conservative default) means the platform state cannot be proven, so the
 * reservation stays pending and the job is tracked for manual recovery.
 * `ambiguous: false` means the request was rejected before any job could
 * exist (HTTP 400 shape), which is the only case the ledger may release.
 */
export type CreateOutcome = { ok: true; id: string } | { ok: false; reason: string; ambiguous?: boolean };
export type StopOutcome = { ok: true } | { ok: false; reason: string };

export interface NosanaApi {
  validateDeployment(body: CreateDeploymentBody): Promise<ValidateOutcome>;
  createDeployment(body: CreateDeploymentBody): Promise<CreateOutcome>;
  getDeployment(id: string): Promise<DeploymentState>;
  /** ISOLATED: stop is its own method so a stop failure can never be
   * swallowed into the create/read path or reported as a clean shutdown. */
  stopDeployment(id: string): Promise<StopOutcome>;
  creditBalance(): Promise<CreditBalance>;
  /** OPTIONAL: the by-idempotency-key listing. Callers must handle its
   * absence by keeping the job ambiguous, never by retrying the create. */
  findDeployments?(query: FindQuery): Promise<DeploymentSummary[]>;
  /** OPTIONAL (B5c): one page of the by-name listing, for the read-only
   * reconcile. Its absence is never evidence that no job is outstanding. */
  listDeployments?(query: ListQuery): Promise<DeploymentPage>;
}

// ---- offline fake -------------------------------------------------------

export interface FakeNosanaScript {
  validate?: ValidateOutcome;
  create?: CreateOutcome | { throwsAfterDispatch: string };
  /** Statuses returned by successive getDeployment calls (last one repeats). */
  statuses?: JobStatus[];
  endpointUrl?: string | null;
  stop?: StopOutcome;
  balance?: CreditBalance;
  /** Deployments the by-idempotency-key listing answers with. Absent = the
   * fake has no listing capability at all (the api object omits it). */
  find?: DeploymentSummary[];
}

export interface FakeNosana {
  api: NosanaApi;
  calls: { validate: number; create: number; get: number; stop: number; balance: number; find: number };
  bodies: CreateDeploymentBody[];
  stopped: string[];
  findQueries: FindQuery[];
}

export function makeFakeNosanaApi(script: FakeNosanaScript = {}): FakeNosana {
  const calls = { validate: 0, create: 0, get: 0, stop: 0, balance: 0, find: 0 };
  const bodies: CreateDeploymentBody[] = [];
  const stopped: string[] = [];
  const findQueries: FindQuery[] = [];
  const statuses = script.statuses ?? ["running"];
  // An explicit null endpointUrl must stay null (a running job with no
  // endpoint is a real case under test); only an absent key takes the default.
  const endpointDefault = "http://127.0.0.1:8000";
  const endpoint: string | null = "endpointUrl" in script ? script.endpointUrl ?? null : endpointDefault;
  let reads = 0;

  const fake: NosanaApi = {
    async validateDeployment(body) {
      calls.validate += 1;
      bodies.push(body);
      return script.validate ?? { ok: true };
    },
    async createDeployment(body) {
      calls.create += 1;
      bodies.push(body);
      const outcome = script.create;
      if (outcome && "throwsAfterDispatch" in outcome) {
        // Ambiguous dispatch: the request may have reached the API.
        throw new Error(outcome.throwsAfterDispatch);
      }
      return outcome ?? { ok: true, id: "dep-fake-1" };
    },
    async getDeployment(id) {
      calls.get += 1;
      const status = statuses[Math.min(reads, statuses.length - 1)];
      reads += 1;
      return {
        id,
        status,
        endpointUrl: status === "running" ? endpoint : null,
        raw: { fake: true, status },
      };
    },
    async stopDeployment(id) {
      calls.stop += 1;
      stopped.push(id);
      return script.stop ?? { ok: true };
    },
    async creditBalance() {
      calls.balance += 1;
      return script.balance ?? { assignedCredits: 100, reservedCredits: 0, settledCredits: 0 };
    },
  };

  if (script.find !== undefined) {
    const listings = script.find;
    // OPTIONAL capability: only a fake asked to list has it, so a lifecycle
    // that relies on the listing must handle its absence.
    fake.findDeployments = async (query) => {
      calls.find += 1;
      findQueries.push(query);
      return listings.filter((d) => d.idempotencyKey === query.idempotencyKey && d.name === query.name);
    };
  }

  return { api: fake, calls, bodies, stopped, findQueries };
}
