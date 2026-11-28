// B5 worker deployment SPEC: turns GPU gate config into the exact create body
// that was verified in a real run — image, gpu, expose, env, cmd, replicas 1,
// timeout 60, strategy SIMPLE, autostart true, job_definition
// {version "0.1", type container, meta {trigger api}, ops [{id app, type
// container/run, args}]}.
//
// Nothing here runs or uploads anything: the caller injects the worker source
// text (the contents of worker/server.py, a NEW file written from the verified
// contract and never executed in this repo) and the worker transport token.

import { createHash } from "node:crypto";
import type { CreateDeploymentBody, JobDefinition } from "./api";
import type { NosanaRunParams } from "./config";

// Verified bootstrap values.
export const WORKER_IMAGE = "docker.io/pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime";
export const WORKER_PORT = 8000;
// Verified in the recorded create bodies: the single op is literally "app".
// Endpoint selection matches on this id plus WORKER_PORT, never on array order.
export const WORKER_OP_ID = "app";
export const WORKER_HF_HOME = "/tmp/hf";
export const VERIFY_PIP_PACKAGES = 'omnivoice fastapi "uvicorn[standard]" soundfile numpy';
// Verified: the `timeout` wrapper applies ONLY to the model server, AFTER pip.
export const MODEL_SERVER_TIMEOUT_SECONDS = 1200;
export const DEPLOYMENT_TIMEOUT_MINIMUM = 60;
export const WORKER_SERVER_PATH = "worker/server.py";
// Verified model + call shape (no instruct, no reference audio).
export const HOKKIEN_MODEL_ID = "MERaLiON/MERaLiON-OmniVoice-Hokkien-TTS";
export const HOKKIEN_LANGUAGE_TAG = "nan";
// Prefix of every key THIS build generates. Used only to attribute a listing
// entry to us during a read-only reconcile; the hash part is not checked.
export const IDEMPOTENCY_KEY_PREFIX = "orderlah-b5-";

export interface WorkerBodyInput {
  params: NosanaRunParams;
  /** Contents of WORKER_SERVER_PATH, supplied by the caller. */
  serverSource: string;
  /** The worker's own Bearer token. Placed in the job env ONLY so the worker
   * can authenticate requests: never persisted, logged or embedded in errors. */
  workerToken: string;
  /** Stable seed (e.g. `${sessionId}:${turnId}`) so the same turn maps to the
   * same key. NEVER derived from any secret value. */
  idempotencySeed: string;
}

/** Deterministic idempotency key: hash over non-secret identifiers only. */
export function idempotencyKeyFor(seed: string, market: string, image: string): string {
  const h = createHash("sha256").update(`${market}|${image}|${seed}`).digest("hex").slice(0, 32);
  return `${IDEMPOTENCY_KEY_PREFIX}${h}`;
}

export function buildWorkerCmd(serverSource: string): string[] {
  const lines = [
    `pip install --quiet ${VERIFY_PIP_PACKAGES}`,
    "mkdir -p /root",
    // The heredoc marker is quoted so no shell expansion touches the source.
    "cat > /root/server.py <<'ORDERLAH_EOF'",
    serverSource.trimEnd(),
    "ORDERLAH_EOF",
    `exec timeout ${MODEL_SERVER_TIMEOUT_SECONDS} python -m uvicorn server:app --host 0.0.0.0 --port ${WORKER_PORT}`,
  ];
  return ["bash", "-c", lines.join("\n")];
}

export function buildJobDefinition(input: WorkerBodyInput): JobDefinition {
  return {
    version: "0.1",
    type: "container",
    meta: { trigger: "api" },
    ops: [
      {
        id: "app",
        type: "container/run",
        args: {
          image: WORKER_IMAGE,
          gpu: true,
          expose: WORKER_PORT,
          env: {
            // Transport-only: the worker reads this to authenticate /tts calls.
            TTS_TOKEN: input.workerToken,
            HF_HOME: WORKER_HF_HOME,
          },
          cmd: buildWorkerCmd(input.serverSource),
        },
      },
    ],
  };
}

export function buildCreateBody(input: WorkerBodyInput): CreateDeploymentBody {
  return {
    idempotency_key: idempotencyKeyFor(input.idempotencySeed, input.params.market, WORKER_IMAGE),
    name: input.params.jobName,
    market: input.params.market,
    replicas: 1,
    // Verified field. TODO(LIVE-BLOCKER): billing meaning unverified — treated
    // strictly as a MINIMUM lifetime, never as a cap on our own wall clock
    // (NOSANA_MAX_RUN_MINUTES, <= 20, is the only ceiling we enforce).
    timeout: DEPLOYMENT_TIMEOUT_MINIMUM,
    strategy: "SIMPLE",
    autostart: true,
    job_definition: buildJobDefinition(input),
  };
}

/** Fields a live create call must carry, checked before anything is sent.
 * Returns the list of violations; empty means the body is well-formed. */
export function checkCreateBody(body: CreateDeploymentBody): string[] {
  const problems: string[] = [];
  const args = body.job_definition.ops[0]?.args;
  if (!body.idempotency_key) problems.push("missing idempotency_key");
  if (!body.market) problems.push("missing market");
  if (body.replicas !== 1) problems.push("replicas must be 1");
  if (body.strategy !== "SIMPLE") problems.push("strategy must be SIMPLE");
  if (body.autostart !== true) problems.push("autostart must be true");
  if (body.timeout !== DEPLOYMENT_TIMEOUT_MINIMUM) problems.push(`timeout must stay at the verified ${DEPLOYMENT_TIMEOUT_MINIMUM}`);
  if (!args) problems.push("missing job_definition.ops[0]");
  else {
    if (args.image !== WORKER_IMAGE) problems.push("unexpected worker image");
    if (args.gpu !== true) problems.push("gpu must be true");
    if (args.expose !== WORKER_PORT) problems.push(`expose must be ${WORKER_PORT}`);
    if (args.env.HF_HOME !== WORKER_HF_HOME) problems.push("HF_HOME must be /tmp/hf");
    if (!args.env.TTS_TOKEN) problems.push("TTS_TOKEN must be set for the worker");
    if (args.cmd[0] !== "bash" || args.cmd[1] !== "-c") problems.push('cmd must be ["bash","-c",<script>]');
  }
  return problems;
}
