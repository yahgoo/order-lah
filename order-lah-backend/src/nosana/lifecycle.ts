// B5 GPU lifecycle: the money-and-job state machine around one GPU run.
//
// Rules enforced here (all testable offline with injected fakes):
//  1. RESERVE BEFORE ANY START, through the existing spend gate
//     (src/spend.ts checkLiveSpend) — never a parallel ledger of its own.
//  2. NO OVERLAP: a start is refused while a reservation is outstanding or a
//     deployment is tracked, so a stuck job can never be papered over by
//     launching a second billable one.
//  3. AMBIGUOUS DISPATCH IS TERMINAL UNTIL A HUMAN ACTS: a create that throws
//     after dispatch, or is rejected with a reason we cannot prove means "no
//     job was made", keeps its reservation PENDING (never settled, never
//     counted as zero), marks AMBIGUOUS_DISPATCH, blocks all starts and is
//     NEVER retried by us.
//  4. STOP ALWAYS RUNS — on success, on failure and on timeout — and a stop
//     that does not succeed keeps the job TRACKED, raises the alert flag,
//     blocks starts, and is never reported as cleaned.
//  5. Conservative billing, same as gatedLiveCall: anything dispatched or
//     ambiguous settles the FULL config estimate; only a provably pre-dispatch
//     failure releases the reservation.
//
// OFFLINE BUILD: nothing in this module can reach the network by itself. The
// Nosana API and the worker HTTP surface are injected interfaces, implemented
// for real in src/nosana/http.ts and constructed only behind the GPU gate.
// B5b D adds the DURABLE job ledger: when deps.stateFile is set, every
// transition is appended to that local file as one complete fsynced record and
// the newest record is reloaded at construction, so a restart cannot forget an
// unstopped or ambiguous job and start a second billable one. B5c: the journal
// is APPEND-ONLY — nothing a transition does can leave it holding zero records,
// and an ABSENT ledger is treated as "never established", not as "no job".
// RENDER FREE caveat: a free Render instance resets its disk between
// deploys/restarts, so a LOCAL file ledger is only restart-safe on a machine
// that keeps its filesystem (this Mac). A hosted store is a B6 item and needs
// its own approval — TODO(LIVE-BLOCKER).

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { checkLiveSpend, type SpendStore } from "../spend";
import type {
  CreateDeploymentBody,
  DeploymentPage,
  DeploymentState,
  DeploymentSummary,
  FindQuery,
  ListQuery,
  NosanaApi,
  StopOutcome,
} from "./api";
import {
  acceptGpuAudio,
  fail,
  GpuVoiceFailure,
  prepareCreateBody,
  serveGpuAudio,
  synthOnWorker,
  validatedHokkienText,
  wallClockDeadline,
  realSleep,
  type Deadline,
  type GpuReasonCode,
  type SleepFn,
  type WavFacts,
  type WorkerTransport,
} from "./client";
import { CLIENT_WALL_CLOCK_MAX_MINUTES, estimateRunCostUsd, redactSecrets, type NosanaGate, type NosanaRunParams } from "./config";
import { IDEMPOTENCY_KEY_PREFIX, type WorkerBodyInput } from "./workerSpec";

export type GpuPhase = "IDLE" | "DISPATCHED" | "RUNNING" | "AMBIGUOUS_DISPATCH" | "STOP_FAILED";

/** The single durable-ish record of "is a GPU job ours and unfinished". */
export interface GpuRunState {
  phase: GpuPhase;
  deploymentId: string | null;
  reservationId: string | null;
  /** Raised by an ambiguous dispatch or a failed stop; cleared only by manual
   * recovery (a human reconciles the job and the reservation). */
  alert: boolean;
  note: string;
  updatedAt: string;
}

export interface GpuLifecycleDeps {
  api: NosanaApi;
  transport: WorkerTransport;
  spend: SpendStore;
  gate: NosanaGate;
  /** Transport secret, passed per call. Never stored on the lifecycle, in
   * state, in a note, in an error message or in any persisted snapshot. */
  workerToken: string;
  /** Contents of worker/server.py (a NEW file, never run in this repo). */
  serverSource: string;
  /** Secret VALUES used only to scrub failure text before it leaves here. */
  secrets?: readonly string[];
  now?: () => number;
  sleep?: SleepFn;
  readyPollMs?: number;
  deployPollMs?: number;
  /** In-memory state sink, called after every transition alongside the
   * durable write, so a test can observe exactly what was persisted. */
  persist?: (snapshot: GpuRunState) => void;
  /** B5b D: durable job ledger path. When set, every transition is written
   * atomically to this local file and the file is reloaded at construction:
   * a restart then still sees an unstopped or ambiguous job and blocks
   * starts. When unset, job state is process-memory only — which is NOT
   * restart-safe and is reported as such (see the Render Free caveat in this
   * file's header). */
  stateFile?: string;
  /** B5b A: the sanctioned audio sink (the signed /audio route). Called with
   * the validated text and the accepted bytes; returns the URL it issued or
   * null. No sink => servable stays false. */
  serve?: (text: string, bytes: Uint8Array) => Promise<string | null>;
}

/** What a caller gets on a structurally valid GPU run. */
export interface GpuVoiceResult {
  facts: WavFacts;
  /** Non-null ONLY when the injected sink actually issued a signed link. */
  audioUrl: string | null;
  /** True only when audioUrl was issued. Validated bytes with no link are
   * still unservable, so the turn keeps reporting missingAudio
   * ["hokkien"] — never relabelled as served. */
  servable: boolean;
  deploymentId: string;
  settledUsd: number;
  runMs: number;
}

/** The surface src/liveTurn.ts plugs in behind BOTH gates. */
export interface HokkienVoiceAttempt {
  synthesizeHokkien(seed: string, text: string): Promise<GpuVoiceResult>;
  blockers(): string[];
  state(): GpuRunState;
}

export interface GpuLifecycle extends HokkienVoiceAttempt {
  /** Explicit cleanup/recovery step, isolated from create/read paths. */
  stopTracked(): Promise<StopOutcome>;
  /** What the durable ledger said at boot, if it said anything adverse. */
  startupBlocker(): string | null;
  /** B5c: READ-ONLY walk of the platform's by-name deployments listing. It
   * reports what it saw and changes nothing — it cannot and does not clear a
   * blocker, because a listing is not a durable record of what we reserved. */
  reconcile(): Promise<GpuReconcileReport>;
}

/**
 * B5c: the verdict of reconcile()'s walk. `ours` holds the deployments of ours
 * that are still in a billable or UNPROVEN status (an unrecognized status is
 * counted as outstanding, never as finished); `history` holds ours in a
 * terminal status. `clearedBlockers` is always false: this report is the
 * evidence a human uses to reconcile, not a reconciliation of its own.
 */
export interface GpuReconcileReport {
  verdict: "ours_outstanding" | "ours_history_only" | "none_of_ours" | "unrecognised" | "unproven";
  pagesRead: number;
  entriesRead: number;
  ours: string[];
  history: string[];
  /** Entries carrying neither our name nor our idempotency-key prefix: a
   * listing we cannot attribute is a listing that confirms nothing. */
  unattributed: number;
  detail: string;
  clearedBlockers: false;
}

/**
 * The synthesizer alone — what a caller hands to the turn path as its
 * Hokkien attempt. A full GpuLifecycle satisfies it structurally, so no
 * caller needs a type assertion to plug it in.
 */
export type GpuVoiceAttempt = Pick<HokkienVoiceAttempt, "synthesizeHokkien">;

function idleState(): GpuRunState {
  return { phase: "IDLE", deploymentId: null, reservationId: null, alert: false, note: "idle", updatedAt: new Date(0).toISOString() };
}

// ---- B5b D: durable GPU job ledger --------------------------------------

const GPU_PHASES: readonly GpuPhase[] = ["IDLE", "DISPATCHED", "RUNNING", "AMBIGUOUS_DISPATCH", "STOP_FAILED"];

function isGpuPhase(value: unknown): value is GpuPhase {
  if (typeof value !== "string") return false;
  for (const phase of GPU_PHASES) {
    if (phase === value) return true;
  }
  return false;
}

export type GpuStateLoad =
  | { kind: "absent" }
  | { kind: "loaded"; state: GpuRunState }
  | { kind: "unreadable"; reason: string };

/** One line of the ledger journal, or null when it is not a trusted record. */
function parseGpuRecord(line: string): GpuRunState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const rec: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) rec[key] = value;
  if (!isGpuPhase(rec.phase) || typeof rec.alert !== "boolean" || typeof rec.note !== "string") return null;
  const deploymentId = typeof rec.deploymentId === "string" && rec.deploymentId !== "" ? rec.deploymentId : null;
  const reservationId = typeof rec.reservationId === "string" && rec.reservationId !== "" ? rec.reservationId : null;
  const updatedAt = typeof rec.updatedAt === "string" ? rec.updatedAt : new Date(0).toISOString();
  return { phase: rec.phase, deploymentId, reservationId, alert: rec.alert, note: rec.note, updatedAt };
}

/** The size beyond which a journal is not a ledger we wrote. Generous: the
 * journal is append-only and one record is a couple of hundred bytes, so
 * reaching this means something else has been writing here. */
const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;

/**
 * Read the job ledger. The file is an APPEND-ONLY journal: every record ever
 * published is still there and the NEWEST one is the verdict — earlier records
 * are history, so damage below the newest line is tolerated rather than
 * skipped over.
 *
 * An ABSENT journal is NOT "no job of ours is running": it means the ledger was
 * never established or something removed it, and both are reasons to refuse a
 * paid start until a human reconciles the platform state and calls
 * initializeGpuLedger. Anything that cannot be trusted — a file that is not a
 * regular file, an implausible size, a newest record that is unparseable or
 * half-written, an unknown phase, a missing field — is reported as UNREADABLE,
 * and the caller treats an unreadable ledger like a stuck job: block, alert,
 * require a human. Guessing "idle" from a ledger we could not read would let a
 * second billable job start beside one we cannot account for.
 */
export function readGpuStateFile(file: string): GpuStateLoad {
  let raw: string;
  try {
    const info = statSync(file);
    if (!info.isFile()) return { kind: "unreadable", reason: "the ledger path is not a regular file" };
    if (info.size > MAX_JOURNAL_BYTES) {
      return { kind: "unreadable", reason: `the ledger journal is ${String(info.size)} bytes — larger than any ledger this build writes` };
    }
    raw = readFileSync(file, "utf8");
  } catch (e) {
    const why = e instanceof Error ? e.message : "unknown";
    // An absent ledger is decided here, from the filesystem itself, and never
    // from a memory of what was last written.
    if (why.includes("ENOENT") || why.includes("ENOTDIR")) return { kind: "absent" };
    return { kind: "unreadable", reason: `state file could not be read: ${why}` };
  }
  const lines = raw.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return { kind: "absent" };
  const newest = lines[lines.length - 1];
  const record = parseGpuRecord(newest);
  if (record === null) {
    return {
      kind: "unreadable",
      reason: `the newest ledger record is not valid (${describeRecordFailure(newest)}) — a partial or unknown newest record is never skipped in favour of an older one`,
    };
  }
  return { kind: "loaded", state: record };
}

/** Why the newest line is not a record, phrased for the blocked state. */
function describeRecordFailure(line: string): string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return "not valid JSON — a partial write at the end of the journal";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "not a JSON object";
  const rec: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) rec[key] = entry;
  if (!isGpuPhase(rec.phase)) return `phase ${String(rec.phase)} is not a known phase`;
  return "missing the alert or note field";
}

/** True when an existing ledger ends mid-line, the shape a publish that died
 * part-way through its write leaves behind. An unreadable or missing file
 * answers false: the append that follows is the authority on whether that is a
 * problem, and it fails loudly. */
function endsWithoutNewline(file: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  return raw.length > 0 && !raw.endsWith("\n");
}

/**
 * Durably published write: one complete fsynced record appended to the
 * journal, followed by an fsync of the file itself. Nothing is dropped,
 * replaced or relinked, so NO outcome of a publish can leave the ledger
 * holding zero records — the failure mode of the earlier temp-then-link
 * publisher, where a crash or a rejected replace between the unlink and the
 * link destroyed the only record of a live job and a restart then read
 * "absent". A crash before the first fsync appends nothing; a crash between
 * the two fsyncs can leave a half line, which the reader reports as unreadable
 * (block, alert, human) instead of quietly falling back to the record before
 * it. A leftover temp name is never promoted: this publisher creates none.
 * Secrets are scrubbed from the note before it hits the disk.
 */
export function writeGpuStateFile(file: string, state: GpuRunState, secrets: readonly string[]): void {
  const body = JSON.stringify({ ...state, note: redactSecrets(state.note, secrets) }) + "\n";
  // Records are line-delimited. A publish that died mid-line leaves the file
  // without a trailing newline; without this separator the NEXT record would
  // be glued onto those half-written bytes, and the journal's newest record
  // would then stay unreadable forever — an unrecoverable block. A file we
  // cannot read at all is left to the append below, which fails loudly.
  const prefix = endsWithoutNewline(file) ? "\n" : "";
  const fd = openSync(file, "a", 0o600);
  try {
    writeSync(fd, prefix + body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    const dirFd = openSync(dirname(file), "a");
    try {
      fsyncSync(dirFd); // the journal must survive a crash, not just live in it
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory metadata is best effort on the platforms this repo runs on;
    // the fsynced record above is what the reader trusts.
  }
}

/**
 * Establish a ledger DELIBERATELY, as an operator act, on a path that has no
 * ledger. It writes one IDLE record and refuses to touch a path that already
 * has one: re-initializing over a journal is exactly how the record of an
 * outstanding job gets erased, and an outstanding job is money.
 *
 * No production path calls this. A missing ledger is reconciled by hand —
 * lifecycle.reconcile() lists what the platform still has and says so — and
 * only then does a human initialize the ledger. Until then every paid start
 * is refused. TODO(LIVE-BLOCKER): a durable store that is restart-safe on the
 * deployed host (a hosted DB is a B6 item) is what replaces both the manual
 * step and this local journal.
 */
export function initializeGpuLedger(file: string, secrets: readonly string[] = []): GpuRunState {
  if (existsSync(file)) {
    throw new Error(`GPU job ledger already exists at ${file} — reconcile the outstanding record by hand; initializeGpuLedger will not overwrite it`);
  }
  const idle: GpuRunState = {
    ...idleState(),
    note: "ledger established by hand: nothing of ours is outstanding (operator attested, after reconciliation)",
    updatedAt: new Date().toISOString(),
  };
  writeGpuStateFile(file, idle, secrets);
  return idle;
}

/** A durable ledger write that itself failed. Never escapes this module as
 * itself: the run turns it into the gpu_ledger_write_failed reason code, so a
 * caller can distinguish a GPU run failure from a ledger-write failure — the
 * second is the one that can strand a live job. */
class GpuLedgerWriteFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GpuLedgerWriteFailure";
  }
}

/** The blocker for a ledger that does not exist, or null when there is one. */
function absentLedgerBlocker(file: string): string {
  return `GPU job ledger does not exist at ${file} — an absent ledger is not proof that no job of ours is outstanding; reconcile the deployments listing and initialize the ledger by hand before any paid start`;
}

/** Same verdict as startupGpuState's absent branch, computed per start: one
 * shared string so the boot blocker and the per-start blocker can never be
 * counted as two separate blockers. */
function ledgerAbsenceReason(file: string): string | null {
  return readGpuStateFile(file).kind === "absent" ? absentLedgerBlocker(file) : null;
}

export interface GpuStartupState {
  state: GpuRunState;
  /** Non-null when the ledger refused to be trusted or remembered a job: the
   * reason a start is blocked at boot. */
  blocker: string | null;
}

/**
 * Reload the ledger into the lifecycle's starting state (fail closed).
 * A ledger that does not EXIST is a blocker, not an idle machine: see
 * initializeGpuLedger for the only sanctioned way to establish one, and
 * reconcile() for the read-only check that reports what the platform still
 * holds. Construction never writes a ledger of its own.
 */
export function startupGpuState(file: string | undefined, secrets: readonly string[]): GpuStartupState {
  if (file === undefined) return { state: idleState(), blocker: null };
  const load = readGpuStateFile(file);
  if (load.kind === "absent") {
    return {
      state: idleState(),
      blocker: absentLedgerBlocker(file),
    };
  }
  if (load.kind === "loaded") {
    const state = load.state;
    // Re-loading a job we never saw finish: starts stay blocked on it.
    const why =
      state.phase === "IDLE"
        ? null
        : `reloaded GPU job ledger says ${state.phase} (deployment ${state.deploymentId ?? "unknown"}) — starts blocked until it is reconciled`;
    return { state, blocker: why };
  }
  writeSyncSafeNote(file, secrets);
  return {
    state: {
      phase: "AMBIGUOUS_DISPATCH",
      deploymentId: null,
      reservationId: null,
      alert: true,
      note: `gpu_state_unreadable: ${load.reason} — treated as an outstanding job; starts blocked, manual recovery`,
      updatedAt: new Date().toISOString(),
    },
    blocker: `GPU job ledger is unreadable (${load.reason}) — refusing to start any job`,
  };
}

/** The unreadable record must not stay readable-but-trusted: replace its
 * content with the blocked record so a later boot sees the same verdict.
 * Best effort: a failure here is not swallowed silently by the caller's
 * blocked state, which already refuses every start. */
function writeSyncSafeNote(file: string, secrets: readonly string[]): void {
  try {
    writeGpuStateFile(
      file,
      {
        phase: "AMBIGUOUS_DISPATCH",
        deploymentId: null,
        reservationId: null,
        alert: true,
        note: "gpu_state_unreadable: recorded by startup — starts blocked",
        updatedAt: new Date().toISOString(),
      },
      secrets,
    );
  } catch {
    // the in-memory blocked state above is what governs this process
  }
}

/** Everything found by an idempotency-key listing, summarized for a note. */
function summarizeFound(found: readonly DeploymentSummary[]): string {
  if (found.length === 0) return "the listing answered with no deployment";
  return `${found.length} deployment(s): ${found.map((d) => `${d.id}(${d.status})`).join(", ")}`;
}

/**
 * Everything that must be clear before another billable job may start.
 * Returns human-readable blockers; empty means a start is allowed.
 */
export function startBlockers(state: GpuRunState, spend: SpendStore, gate: NosanaGate): string[] {
  const blockers: string[] = [];
  if (!gate.open) blockers.push(`gpu_gate_closed: ${gate.refusals.join(" | ")}`);
  if (state.phase === "AMBIGUOUS_DISPATCH") {
    blockers.push(`gpu_ambiguous_dispatch: deployment ${state.deploymentId ?? "unknown"} needs manual reconciliation — no automatic retry, no start`);
  }
  if (state.phase === "STOP_FAILED") {
    blockers.push(`gpu_stop_failed: deployment ${state.deploymentId ?? "unknown"} is still tracked and NOT cleaned — resolve before any new start`);
  }
  if (state.phase === "DISPATCHED" || state.phase === "RUNNING") {
    blockers.push(`gpu_blocked_by_outstanding_run: ${state.phase} deployment ${state.deploymentId ?? "unknown"}`);
  }
  const totals = spend.totals();
  if (totals.reservedUsd > 0) {
    blockers.push(`gpu_blocked_by_outstanding_run: ${totals.reservedUsd.toFixed(6)} USD is still reserved`);
  }
  return blockers;
}

export function makeGpuLifecycle(deps: GpuLifecycleDeps): GpuLifecycle {
  // B5b D: the durable ledger is read BEFORE anything can start. An unreadable
  // file is handled like a stuck job, and since B5c so is an ABSENT one:
  // neither ever reads as "idle, go ahead and pay".
  const boot = startupGpuState(deps.stateFile, deps.secrets ?? []);
  const state: GpuRunState = boot.state;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const secrets = deps.secrets ?? [];
  const estimate = estimateRunCostUsd(paramsOf(deps.gate));
  // B5c: the in-process concurrency guard (see synthesizeHokkien).
  let inFlight = false;
  /** The reason a paid start is refused because the durable ledger says
   * nothing at all — null when a ledger exists (or none was configured). */
  const absentLedger = deps.stateFile === undefined ? null : ledgerAbsenceReason(deps.stateFile);

  const blockersOf = (): string[] => {
    const list = startBlockers(state, deps.spend, deps.gate);
    // B5c: a ledger that was never established blocks by its own name, next to
    // whatever the boot reload found.
    if (absentLedger !== null) list.push(`gpu_state_ledger: ${absentLedger}`);
    // The ledger's own verdict at boot stays visible as long as it was ever
    // adverse, even after the in-memory phase has been reconciled.
    if (boot.blocker !== null && !list.includes(`gpu_state_ledger: ${boot.blocker}`)) list.push(`gpu_state_ledger: ${boot.blocker}`);
    return list;
  };

  const commit = (patch: Partial<GpuRunState>, note: string): void => {
    Object.assign(state, patch);
    state.note = note;
    state.updatedAt = new Date(now()).toISOString();
    // In-memory sink first (tests observe it), then the durable write when a
    // ledger path was configured. A durable write failure is NOT swallowed:
    // forgetting an outstanding job is exactly how a second billable one
    // starts, so the transition is refused loudly — as its own reason code, so
    // the turn path can distinguish a GPU failure from a ledger-write failure.
    deps.persist?.({ ...state });
    if (deps.stateFile !== undefined) {
      try {
        writeGpuStateFile(deps.stateFile, state, secrets);
      } catch (e) {
        throw new GpuLedgerWriteFailure(
          `GPU job ledger refused the ${state.phase} record: ${e instanceof Error ? e.message : "unknown"}`,
        );
      }
    }
  };

  const scrub = (text: string): string => redactSecrets(text, [...secrets, deps.workerToken]);

  const settleFull = async (reason: string): Promise<number> => {
    const reservationId = state.reservationId;
    if (reservationId === null) return 0;
    await deps.spend.settle(reservationId); // FULL estimate, never actual, never zero
    commit({ reservationId: null }, `settled: ${reason}`);
    return estimate;
  };

  const releasePreDispatch = async (reason: string): Promise<void> => {
    const reservationId = state.reservationId;
    if (reservationId === null) return;
    await deps.spend.release(reservationId); // provably nothing dispatched
    // Nothing was billed and no deployment id was ever recorded, so no job may
    // keep blocking later starts; a tracked id (if one somehow exists) stays.
    commit(state.deploymentId === null ? { reservationId: null, phase: "IDLE" } : { reservationId: null }, `released: ${reason}`);
  };

  /** STOP, isolated. Success clears the tracked job; failure keeps it tracked,
   * raises the alert and blocks every later start. Never reported as clean.
   * An AMBIGUOUS_DISPATCH job is never "cleaned" by a stop either: the stop
   * may end the compute, but the reservation it left behind is still
   * unreconciled, so the blocking phase and the alert stay.
   *
   * B5c: the stop's own bookkeeping runs in the finally of every run, so a
   * ledger write that fails HERE must not replace the run's own reason (which
   * is why commit failures are contained below). The residual risk goes the
   * safe way: an unrecorded stop leaves the journal on the last pre-stop
   * record, which BLOCKS later starts rather than authorizing one. */
  const stopTracked = async (): Promise<StopOutcome> => {
    const id = state.deploymentId;
    if (id === null) return { ok: true };
    const record = (patch: Partial<GpuRunState>, note: string): void => {
      try {
        commit(patch, note);
      } catch (e) {
        if (e instanceof GpuLedgerWriteFailure) return;
        throw e;
      }
    };
    let outcome: StopOutcome;
    try {
      outcome = await deps.api.stopDeployment(id);
    } catch (e) {
      outcome = { ok: false, reason: scrub(e instanceof Error ? e.message : "stop failed") };
    }
    if (outcome.ok) {
      if (state.phase === "AMBIGUOUS_DISPATCH") {
        record(
          { deploymentId: null },
          `stopped recovered ${id} but the dispatch stayed AMBIGUOUS — reservation still pending, alert stands, starts blocked; reconciliation is manual`,
        );
        return outcome;
      }
      record({ phase: "IDLE", deploymentId: null }, `stopped ${id}`);
      return outcome;
    }
    record(
      { phase: "STOP_FAILED", alert: true },
      `STOP_FAILED: stop of ${id} did not succeed (${outcome.reason}) — job stays tracked, alert raised, starts blocked; recovery is manual`,
    );
    return outcome;
  };

  const readUntilRunning = async (id: string, deadline: Deadline): Promise<DeploymentState> => {
    for (;;) {
      if (deadline.expired()) {
        fail("gpu_wall_clock_exceeded", "GPU run exceeded its client wall clock before the deployment reported running");
      }
      const st = await deps.api.getDeployment(id);
      if (st.status === "running") return st;
      if (st.status === "error" || st.status === "stopped") {
        fail("gpu_deployment_error", `deployment ${id} ended in status ${st.status} — job stopped below`);
      }
      await sleep(deps.deployPollMs ?? 50);
    }
  };

  interface ServedAudio {
    facts: WavFacts;
    audioUrl: string | null;
    servable: boolean;
  }

  /**
   * Structural validation always runs. A link exists ONLY when the caller
   * wired a sink (the signed /audio route) and that sink returned one; with no
   * sink wired the run is honestly unservable, exactly as in B5.
   */
  const serveAudio = async (text: string, bytes: Uint8Array, id: string): Promise<ServedAudio> => {
    const sink = deps.serve;
    if (sink === undefined) {
      const accepted = acceptGpuAudio(bytes);
      return { facts: accepted.facts, audioUrl: null, servable: false };
    }
    try {
      return await serveGpuAudio(bytes, () => sink(text, bytes));
    } catch (e) {
      if (e instanceof GpuVoiceFailure) throw e; // a rejected wav keeps its own code
      fail("gpu_audio_unservable", `the audio sink issued no link for deployment ${id}: ${scrub(e instanceof Error ? e.message : "unknown")}`);
    }
  };

  const synthesizeHokkien = async (seed: string, text: string): Promise<GpuVoiceResult> => {
    // Text validation FIRST: a placeholder must never be sent to a billable
    // GPU, so this refusal costs nothing and calls nothing. It comes before
    // even the ledger verdict for the same reason — the reason a caller gets
    // must be the cheapest true one.
    const validated = safeValidatedText(text);

    // B5c NO CONCURRENCY (in-process): the flag is set synchronously, before
    // the first await, so two turns started in the same tick cannot both
    // reach create. The durable ledger and the spend reservation stay the
    // restart-safe guards; neither of them is a lock, which is why this one
    // exists. TODO(LIVE-BLOCKER): across PROCESSES the only remaining guard is
    // the append-only journal plus the durable spend ledger, read-then-write
    // without an OS-level lock — an accepted two-workers-per-instance risk is
    // NOT proven safe here.
    if (inFlight) {
      fail("gpu_blocked_by_outstanding_run", "GPU start refused: a GPU run is already in flight in this process");
    }
    inFlight = true;
    try {
      return await runGpuTurn(seed, validated);
    } catch (e) {
      // A ledger that refuses a transition is its own reason wherever it
      // happens: money may be reserved and a job may be live, and a caller
      // must be able to tell that apart from a transport failure.
      if (e instanceof GpuLedgerWriteFailure) {
        throw new GpuVoiceFailure("gpu_ledger_write_failed", scrub(e.message));
      }
      throw e;
    } finally {
      inFlight = false;
    }
  };

  const runGpuTurn = async (seed: string, validated: string): Promise<GpuVoiceResult> => {
    // (2) NO OVERLAP — checked before any money or job moves (including
    // anything a reloaded durable ledger remembered from a previous process).
    const blockers = blockersOf();
    if (blockers.length > 0) {
      const code: GpuReasonCode = state.phase === "AMBIGUOUS_DISPATCH"
        ? "gpu_ambiguous_dispatch"
        : state.phase === "STOP_FAILED"
          ? "gpu_stop_failed"
          : !deps.gate.open
            ? "gpu_gate_closed"
            : absentLedger !== null
              ? "gpu_state_ledger_unreconciled"
              : "gpu_blocked_by_outstanding_run";
      fail(code, `GPU start refused: ${blockers.join("; ")}`);
    }

    // (1) RESERVE BEFORE ANY START.
    const gate = await checkLiveSpend(deps.spend, estimate);
    if (!gate.ok) {
      fail("gpu_spend_gate_refused", `GPU run refused by the existing spend gate (estimate ${estimate.toFixed(6)} USD): ${gate.reason}`);
    }
    commit({ phase: "DISPATCHED", reservationId: gate.reservationId }, `reserved ${estimate.toFixed(6)} USD for ${seed}`);

    const startedAt = now();
    const deadline = wallClockDeadline(startedAt, paramsOf(deps.gate).maxRunMinutes, now);
    let body: CreateDeploymentBody;
    try {
      body = prepareCreateBody(bodyInput(deps, seed));
    } catch (e) {
      // Body never validated => provably nothing dispatched => release.
      await releasePreDispatch("create body failed structural checks");
      if (e instanceof GpuVoiceFailure) throw e;
      fail("gpu_body_invalid", scrub(e instanceof Error ? e.message : "create body failed"));
    }

  /**
   * B5b C: ambiguous-create recovery. The listing is looked up by OUR
   * idempotency key — a READ, never a second create. If it finds the job, the
   * id is tracked so a later stop/reconciliation has something to act on; the
   * phase stays AMBIGUOUS_DISPATCH and the reservation stays pending either
   * way, because finding a job does not prove what it cost.
   */
  const recoverByIdempotency = async (body: CreateDeploymentBody): Promise<string> => {
    const finder = deps.api.findDeployments;
    if (finder === undefined) return "no idempotency-key listing is available — nothing looked up";
    const query: FindQuery = { idempotencyKey: body.idempotency_key, name: body.name };
    let found: DeploymentSummary[];
    try {
      found = await finder(query);
    } catch (e) {
      return `the idempotency-key listing itself failed (${scrub(e instanceof Error ? e.message : "unknown")})`;
    }
    if (found.length === 1) {
      commit({ deploymentId: found[0].id }, `AMBIGUOUS recovered: listing found deployment ${found[0].id} by idempotency key — tracked for manual stop, reservation still pending`);
      return `the listing found exactly one deployment: ${found[0].id} (${found[0].status}) — now tracked for manual reconciliation`;
    }
    return summarizeFound(found);
  };

    // (3) CREATE: any throw after dispatch, and any rejection we cannot prove
    // means "no job exists", keeps the reservation PENDING and blocks starts.
    let deploymentId: string;
    try {
      const valid = await deps.api.validateDeployment(body);
      if (!valid.ok) {
        const why = scrub(valid.reason);
        const recovery = await recoverByIdempotency(body);
        commit(
          { phase: "AMBIGUOUS_DISPATCH", alert: true },
          `AMBIGUOUS_DISPATCH: validate refused (${why}) — reservation stays pending, no retry, manual recovery; ${recovery}`,
        );
        fail("gpu_ambiguous_dispatch", `GPU validate refused with a reservation held: ${why}; recovery: ${recovery}`);
      }
      const created = await deps.api.createDeployment(body);
      if (!created.ok) {
        const why = scrub(created.reason);
        // ambiguous:false is the one refusal shape that PROVES no job was
        // made (an HTTP 400 the platform rejected as malformed): the
        // reservation may be released instead of held.
        if (created.ambiguous === false) {
          await releasePreDispatch(`create rejected as malformed: ${why}`);
          fail("gpu_create_failed", `GPU create was refused before any job could exist (released): ${why}`);
        }
        const recovery = await recoverByIdempotency(body);
        commit(
          { phase: "AMBIGUOUS_DISPATCH", alert: true },
          `AMBIGUOUS_DISPATCH: create refused (${why}) — reservation stays pending, no retry, manual recovery; ${recovery}`,
        );
        fail("gpu_ambiguous_dispatch", `GPU create refused with a reservation held: ${why}; recovery: ${recovery}`);
      }
      deploymentId = created.id;
    } catch (e) {
      if (e instanceof GpuVoiceFailure) throw e; // a refusal decided above, already accounted
      const why = scrub(e instanceof Error ? e.message : "create threw after dispatch");
      const recovery = await recoverByIdempotency(body);
      commit(
        { phase: "AMBIGUOUS_DISPATCH", alert: true },
        `AMBIGUOUS_DISPATCH: create threw after dispatch (${why}) — reservation stays pending, no retry, manual recovery; ${recovery}`,
      );
      fail("gpu_ambiguous_dispatch", `GPU create outcome is unknown; reservation held pending manual recovery: ${why}; recovery: ${recovery}`);
    }

    // (4) STOP ALWAYS RUNS from here — on success, on failure, on timeout and
    // on a thrown error. B5c: recording the deployment id is INSIDE this
    // guarded region (it used to sit outside it, so a ledger write that failed
    // at exactly that moment abandoned a live, billable job: never stopped,
    // never settled, forgotten by the next restart).
    try {
      commit({ deploymentId }, `created deployment ${deploymentId}`);
      const running = await readUntilRunning(deploymentId, deadline);
      const endpoint = running.endpointUrl;
      if (endpoint === null || endpoint === "") {
        fail("gpu_no_endpoint", `TODO(LIVE-BLOCKER): deployment ${deploymentId} is running but exposes no endpoint URL — cannot reach the worker`);
      }

      const audio = await synthOnWorker({
        endpoint,
        transport: deps.transport,
        text: validated,
        workerToken: deps.workerToken,
        deadline,
        sleep,
        readyPollMs: deps.readyPollMs ?? 50,
      });
      commit({ phase: "RUNNING" }, `worker answered at ${endpoint}`);

      // B5b A: structural validation AND, when a sink was wired, actual
      // serving. servable is true only if the sink handed back a link.
      const served = await serveAudio(validated, audio, deploymentId);
      const settledUsd = await settleFull(served.audioUrl === null ? "audio validated, no link issued" : "audio served");
      return {
        facts: served.facts,
        audioUrl: served.audioUrl,
        servable: served.servable,
        deploymentId,
        settledUsd,
        runMs: Math.max(0, now() - startedAt),
      };
    } catch (e) {
      // Anything that reached a dispatched job bills the FULL config estimate
      // (the same conservative rule as gatedLiveCall) — including a rejected
      // audio body: the GPU minutes were spent even if the wav is unusable.
      // A reservation is never counted as zero, and never silently released.
      // The settle's own durable note is contained: the money has already
      // moved in the spend store and this run's reason is what the caller
      // needs, not a second error about the journal.
      if (state.reservationId !== null) {
        try {
          await settleFull(`post-dispatch failure: ${scrub(e instanceof Error ? e.message : "unknown")}`);
        } catch (inner) {
          if (!(inner instanceof GpuLedgerWriteFailure)) throw inner;
        }
      }
      // Boundary scrub: no secret may leave this subsystem inside a reason.
      const code: GpuReasonCode = e instanceof GpuVoiceFailure
        ? e.code
        : e instanceof GpuLedgerWriteFailure
          ? "gpu_ledger_write_failed"
          : "gpu_transport_failed";
      throw new GpuVoiceFailure(code, scrub(e instanceof Error ? e.message : "unknown GPU failure"));
    } finally {
      await stopTracked();
    }
  };

  const reconcile = async (): Promise<GpuReconcileReport> => {
    const params = paramsOf(deps.gate);
    const lister = deps.api.listDeployments;
    if (lister === undefined) {
      return {
        verdict: "unproven",
        pagesRead: 0,
        entriesRead: 0,
        ours: [],
        history: [],
        unattributed: 0,
        detail: "this api surface exposes no by-name deployments listing — nothing was read, which is not proof that nothing is running",
        clearedBlockers: false,
      };
    }
    const ours: string[] = [];
    const history: string[] = [];
    let pagesRead = 0;
    let entriesRead = 0;
    let unattributed = 0;
    let cursor: string | null = null;
    for (;;) {
      let page: DeploymentPage;
      try {
        page = await lister(cursor === null ? { name: params.jobName } : { name: params.jobName, cursor });
      } catch (e) {
        return {
          verdict: "unproven",
          pagesRead,
          entriesRead,
          ours,
          history,
          unattributed,
          detail: `the deployments listing failed (${scrub(e instanceof Error ? e.message : "unknown")}) — a listing that errors proves nothing`,
          clearedBlockers: false,
        };
      }
      pagesRead += 1;
      for (const entry of page.items) {
        entriesRead += 1;
        const attributed = entry.name !== "" || entry.idempotencyKey !== "";
        const mine = entry.name === params.jobName || entry.idempotencyKey.startsWith(IDEMPOTENCY_KEY_PREFIX);
        if (!attributed) {
          unattributed += 1;
          continue;
        }
        if (!mine) continue; // somebody else's job, counted but never treated as ours
        if (entry.id === "") {
          unattributed += 1; // ours by name but unusable: nothing can be confirmed
          continue;
        }
        if (entry.status === "stopped" || entry.status === "error") history.push(entry.id);
        else ours.push(entry.id); // pending, starting, running AND unknown
      }
      if (!page.complete) {
        // A walk that cannot rule out another page proves nothing, whatever it
        // has seen so far: an outstanding job we did not reach is still an
        // outstanding job.
        return {
          verdict: "unproven",
          pagesRead,
          entriesRead,
          ours,
          history,
          unattributed,
          detail: `page ${String(pagesRead)} carried no proof whether more pages exist — the walk may not have reached the end`,
          clearedBlockers: false,
        };
      }
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    const outstanding = ours.length > 0;
    const verdict: GpuReconcileReport["verdict"] = outstanding
      ? "ours_outstanding"
      : unattributed > 0
        ? "unrecognised"
        : history.length > 0
          ? "ours_history_only"
          : "none_of_ours";
    return {
      verdict,
      pagesRead,
      entriesRead,
      ours,
      history,
      unattributed,
      detail: outstanding
        ? `${ours.length} deployment(s) of ours still in a billable or unproven status: ${ours.join(", ")} — stop them by hand`
        : unattributed > 0
          ? `the listing holds ${String(unattributed)} entry(ies) with neither our name nor our idempotency-key prefix — nothing can be attributed, so nothing is confirmed`
          : history.length > 0
            ? `our jobs are only in terminal status (${history.join(", ")}) — the platform listing is not a durable ledger and does not clear a blocker`
            : "no deployment of ours appears in the listing — which still does not prove the jobs that ended were settled",
      clearedBlockers: false,
    };
  };

  return {
    synthesizeHokkien,
    blockers: blockersOf,
    state: () => ({ ...state }),
    startupBlocker: () => boot.blocker,
    stopTracked,
    reconcile,
  };
}

/** params from an open gate; a closed gate never reaches here in practice. */
function paramsOf(gate: NosanaGate): NosanaRunParams {
  if (gate.params === null) {
    // Still return a shape so callers can compute an estimate: all-zero values
    // make the estimate non-positive, which the spend gate then refuses.
    return {
      apiBase: "",
      market: "",
      jobName: "",
      ratePerHourUsd: 0,
      holdUsd: 0,
      feeUsd: 0,
      maxRunMinutes: CLIENT_WALL_CLOCK_MAX_MINUTES,
      spendCapUsd: 0,
      spendLedgerFile: "",
      apiKeyPresent: true,
      workerTokenPresent: true,
    };
  }
  return gate.params;
}

function bodyInput(deps: GpuLifecycleDeps, seed: string): WorkerBodyInput {
  return {
    params: paramsOf(deps.gate),
    serverSource: deps.serverSource,
    workerToken: deps.workerToken,
    idempotencySeed: seed,
  };
}

/** validatedHokkienText throws a GpuVoiceFailure whose message names only the
 * placeholder text — never a secret. */
function safeValidatedText(text: string): string {
  return validatedHokkienText(text);
}
