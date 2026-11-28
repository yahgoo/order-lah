// B5 GPU worker CLIENT: the call sequence against an already-running worker
// plus WAV structural validation. Everything that could reach the network sits
// behind the injected WorkerTransport interface, so THIS BUILD HAS NO WAY TO
// SPEND: no transport implementation exists in src/, no host is named and no
// network primitive is imported. A live build would inject one behind the
// separate GPU gate (src/nosana/config.ts), never behind the NPC gate.
//
// Secrets rule: workerToken here is used only as the Authorization value of a
// transport call. It never enters a returned object, a persisted state, an
// error message or a fixture, and the caller passes it as a plain argument at
// call time (src/nosana/config.ts workerTransportToken), never inside config.

import { HOKKIEN_PLACEHOLDER } from "../fixtures";
import { redactSecrets } from "./config";
import type { CreateDeploymentBody } from "./api";
import { buildCreateBody, checkCreateBody, type WorkerBodyInput } from "./workerSpec";

export type GpuReasonCode =
  // Gate / text-validation refusals: zero network calls, zero spend.
  | "gpu_gate_closed"
  | "hokkien_text_unvalidated"
  // Lifecycle refusals: something must be reconciled before another job.
  | "gpu_blocked_by_outstanding_run"
  | "gpu_spend_gate_refused"
  | "gpu_ambiguous_dispatch"
  // B5c: the durable ledger itself. gpu_ledger_write_failed — a transition the
  // journal refused to record, after money may already be reserved.
  // gpu_state_ledger_unreconciled — no journal exists at all, so nothing here
  // can say whether a job of ours is still running: starts stay blocked until
  // a human reconciles the platform listing and establishes the ledger.
  | "gpu_ledger_write_failed"
  | "gpu_state_ledger_unreconciled"
  // Deployment-side failures (billable: money may already be reserved).
  | "gpu_create_failed"
  | "gpu_body_invalid"
  | "gpu_deployment_error"
  | "gpu_no_endpoint"
  | "gpu_worker_not_ready"
  | "gpu_wall_clock_exceeded"
  | "gpu_transport_failed"
  // Audio failures. gpu_audio_invalid_wav = structure rejected;
  // gpu_audio_unservable = valid bytes but no sanctioned audio sink in this
  // build, so nothing can be served (audioUrl would be an unproven claim).
  | "gpu_audio_invalid_wav"
  | "gpu_audio_unservable"
  // Cleanup: a stop that did not succeed. The job stays tracked + alerted.
  | "gpu_stop_failed";

/** Failure carrying the stable reason code a turn surfaces alongside
 * missingAudio:["hokkien"]. The message is redacted by the caller. */
export class GpuVoiceFailure extends Error {
  constructor(
    public readonly code: GpuReasonCode,
    message: string,
  ) {
    super(message);
    this.name = "GpuVoiceFailure";
  }
}

export function fail(code: GpuReasonCode, message: string): never {
  throw new GpuVoiceFailure(code, message);
}

// ---- injected transport surface ----------------------------------------

export interface SynthResult {
  audio: Uint8Array;
}

/**
 * The two worker HTTP calls (/ready and /tts), as an interface only.
 * TODO(LIVE-BLOCKER): the real transport (client library, timeouts, retry and
 * TLS behaviour of the exposed endpoint) is unverified and deliberately not
 * written here — this offline slice cannot prove any of it.
 */
export interface WorkerTransport {
  ready(endpoint: string): Promise<{ httpStatus: number }>;
  synth(endpoint: string, text: string, workerToken: string): Promise<SynthResult>;
}

export type SleepFn = (ms: number) => Promise<void>;

export interface Deadline {
  expired(): boolean;
}

export const realSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The request budget: the client wall clock, not the model server's timeout. */
export function wallClockDeadline(startMs: number, maxRunMinutes: number, now: () => number): Deadline {
  const endMs = startMs + maxRunMinutes * 60_000;
  return { expired: () => now() >= endMs };
}

/**
 * Deployment body checked and, if a live build ever runs, handed to the API.
 * The worker token is placed here and nowhere else. Returns the body with the
 * violations as a gpu_body_invalid failure, so nothing malformed is dispatched.
 */
export function prepareCreateBody(input: WorkerBodyInput): CreateDeploymentBody {
  const body = buildCreateBody(input);
  const problems = checkCreateBody(body);
  if (problems.length > 0) fail("gpu_body_invalid", `GPU deployment body rejected before dispatch: ${problems.join("; ")}`);
  return body;
}

// ---- worker call sequence -----------------------------------------------

export interface WorkerSynthInput {
  endpoint: string;
  transport: WorkerTransport;
  /** The Hokkien text to speak. Validated below: a placeholder is never sent. */
  text: string;
  workerToken: string;
  deadline: Deadline;
  sleep: SleepFn;
  readyPollMs: number;
}

/**
 * Poll /ready until 200 (or the budget runs out), then POST /tts exactly once
 * — no retries, so one run can never multiply its own cost.
 */
export async function synthOnWorker(input: WorkerSynthInput): Promise<Uint8Array> {
  let polls = 0;
  for (;;) {
    if (input.deadline.expired()) {
      fail("gpu_wall_clock_exceeded", `GPU run exceeded its client wall clock after ${polls} /ready polls`);
    }
    const res = await input.transport.ready(input.endpoint);
    polls += 1;
    if (res.httpStatus === 200) break;
    if (res.httpStatus !== 503) {
      fail("gpu_worker_not_ready", `worker /ready returned HTTP ${res.httpStatus} (expected 200 or 503)`);
    }
    await input.sleep(input.readyPollMs);
  }

  let audio: Uint8Array;
  try {
    const res = await input.transport.synth(input.endpoint, validatedHokkienText(input.text), input.workerToken);
    audio = res.audio;
  } catch (e) {
    if (e instanceof GpuVoiceFailure) throw e;
    // A raw transport message can echo the Authorization value it was given:
    // the worker token is scrubbed from the reason before it leaves here.
    const raw = e instanceof Error ? e.message : "unknown";
    fail("gpu_transport_failed", `worker /tts call failed: ${redactSecrets(raw, [input.workerToken])}`);
  }
  if (!(audio instanceof Uint8Array)) {
    fail("gpu_transport_failed", "worker /tts returned no audio bytes");
  }
  return audio;
}

/**
 * The ONLY text this subsystem will ever speak. The Hokkien line is still
 * HOKKIEN_PLACEHOLDER (PENDING VALIDATION): sending placeholder words to a
 * billable GPU would produce audio of nothing meaningful and still cost money,
 * so the validated-seed question is answered NO until the Hokkien content itself
 * is approved. Zero calls, zero spend.
 * TODO(LIVE-BLOCKER): approved Hokkien seed text/voice is unconfirmed.
 */
export function validatedHokkienText(text: string): string {
  if (text === "" || text === HOKKIEN_PLACEHOLDER || text.includes(HOKKIEN_PLACEHOLDER)) {
    fail(
      "hokkien_text_unvalidated",
      `refusing a billable GPU synthesis for unvalidated Hokkien text (${HOKKIEN_PLACEHOLDER} is a labelled placeholder, not approved speech)`,
    );
  }
  return text;
}

// ---- WAV structural validation ------------------------------------------

export interface WavFacts {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataBytes: number;
  durationMs: number;
  peak: number;
}

const MIN_DURATION_MS = 50;
const MAX_DURATION_MS = 120_000;
// Int16 amplitude floor. Anything at or under this is digital silence dressed
// up as audio.
const SILENCE_PEAK_FLOOR = 20;

function ascii(bytes: Uint8Array, off: number, len: number): string {
  let out = "";
  for (let i = off; i < off + len; i += 1) out += String.fromCharCode(bytes[i] ?? 0);
  return out;
}

function readU32(bytes: Uint8Array, off: number): number {
  return ((bytes[off] ?? 0) | ((bytes[off + 1] ?? 0) << 8) | ((bytes[off + 2] ?? 0) << 16) | ((bytes[off + 3] ?? 0) << 24)) >>> 0;
}

function readU16(bytes: Uint8Array, off: number): number {
  return (bytes[off] ?? 0) | ((bytes[off + 1] ?? 0) << 8);
}

/**
 * Structurally validate a WAV payload: RIFF magic, WAVE form, an fmt chunk
 * declaring PCM, a data chunk with non-empty PCM samples, a duration implied by
 * byte rate that is plausible for one spoken line, and a peak above the silence
 * floor.
 *
 * WHAT THIS DOES NOT PROVE, and must never be reported as if it did: that the
 * bytes contain SPEECH, that the speech is HOKKIEN, that it says the requested
 * words, or that a human can understand it. Those need listening/ASR-round-trip
 * validation that does not exist in this offline slice.
 * TODO(LIVE-BLOCKER): no intelligibility or language check exists yet.
 */
export function validateWav(bytes: Uint8Array): WavFacts {
  if (!(bytes instanceof Uint8Array)) fail("gpu_audio_invalid_wav", "audio payload is not bytes");
  if (bytes.length < 44) fail("gpu_audio_invalid_wav", `audio payload is ${bytes.length} bytes, too short for a WAV header`);
  if (ascii(bytes, 0, 4) !== "RIFF") fail("gpu_audio_invalid_wav", "missing RIFF magic at offset 0");
  if (ascii(bytes, 8, 4) !== "WAVE") fail("gpu_audio_invalid_wav", "missing WAVE form at offset 8");

  let fmt: { channels: number; sampleRate: number; bitsPerSample: number; byteRate: number } | null = null;
  let dataStart = -1;
  let dataBytes = 0;
  let sawData = false;

  let p = 12;
  while (p + 8 <= bytes.length) {
    const id = ascii(bytes, p, 4);
    const size = readU32(bytes, p + 4);
    const body = p + 8;
    if (!Number.isFinite(size) || size < 0 || body + size > bytes.length) {
      fail("gpu_audio_invalid_wav", `chunk ${id} declares ${size} bytes past the payload end`);
    }
    if (id === "fmt ") {
      if (size < 16) fail("gpu_audio_invalid_wav", "fmt chunk is shorter than a PCM header");
      const audioFormat = readU16(bytes, body);
      if (audioFormat !== 1) fail("gpu_audio_invalid_wav", `audio format ${audioFormat} is not uncompressed PCM`);
      fmt = {
        channels: readU16(bytes, body + 2),
        sampleRate: readU32(bytes, body + 4),
        byteRate: readU32(bytes, body + 8),
        bitsPerSample: readU16(bytes, body + 14),
      };
    } else if (id === "data") {
      sawData = true;
      dataStart = body;
      dataBytes = size;
    }
    // RIFF chunks are word-aligned; an odd size pads with one filler byte.
    p = body + size + (size % 2);
  }

  if (!fmt) fail("gpu_audio_invalid_wav", "no fmt chunk");
  if (!sawData) fail("gpu_audio_invalid_wav", "no data chunk");
  if (dataBytes === 0) fail("gpu_audio_invalid_wav", "data chunk is empty");
  if (dataStart + dataBytes > bytes.length) fail("gpu_audio_invalid_wav", "data chunk runs past the payload");
  if (dataBytes % 2 !== 0) fail("gpu_audio_invalid_wav", "PCM16 payload has a truncated sample");

  // Narrowed by the fail() (never-returning) checks above — no cast.
  const f = fmt;
  if (f.channels < 1 || f.sampleRate < 8_000 || f.bitsPerSample !== 16) {
    fail("gpu_audio_invalid_wav", `unsupported PCM format ${f.channels}ch/${f.sampleRate}Hz/${f.bitsPerSample}bit`);
  }
  const byteRate = f.byteRate > 0 ? f.byteRate : f.channels * f.sampleRate * 2;
  if (!(byteRate > 0)) fail("gpu_audio_invalid_wav", "no usable byte rate to derive duration");
  const durationMs = (dataBytes / byteRate) * 1000;
  if (durationMs < MIN_DURATION_MS) fail("gpu_audio_invalid_wav", `audio is only ${durationMs.toFixed(0)}ms — too short to be a spoken line`);
  if (durationMs > MAX_DURATION_MS) fail("gpu_audio_invalid_wav", `audio runs ${durationMs.toFixed(0)}ms — implausibly long for one line`);

  let peak = 0;
  for (let i = dataStart; i + 1 < dataStart + dataBytes; i += 2) {
    let s = readU16(bytes, i);
    if (s > 32767) s -= 65536;
    const mag = s < 0 ? -s : s;
    if (mag > peak) peak = mag;
  }
  if (peak <= SILENCE_PEAK_FLOOR) {
    fail("gpu_audio_invalid_wav", `peak amplitude ${peak} is at the silence floor — audio contains no signal`);
  }

  return { channels: f.channels, sampleRate: f.sampleRate, bitsPerSample: f.bitsPerSample, dataBytes, durationMs, peak };
}

/**
 * Full audio acceptance for a turn: structural validation must pass (throws
 * gpu_audio_invalid_wav otherwise). With no sink argument the answer is
 * servable:false BY CONSTRUCTION — validated bytes that were never handed to
 * an approved serving route are not served audio, and a hosted URL claim
 * without an issued link would be an unproven claim. Fake or unserveable audio
 * is never relabelled as served. See serveGpuAudio for the B5b sink path.
 */
export function acceptGpuAudio(bytes: Uint8Array): { facts: WavFacts; audioUrl: null; servable: false } {
  const facts = validateWav(bytes);
  return { facts, audioUrl: null, servable: false };
}

/** The sanctioned audio sink, wired by the caller that owns the signed audio
 * route (src/audioRoute.ts). It returns the URL it actually issued, or null
 * when it issued nothing (e.g. AUDIO_URL_SECRET unset). */
export type AudioServeSink = () => Promise<string | null>;

/**
 * B5b A: validate AND serve. `servable` is true only when the sink really
 * handed back a link — the same bytes with an unissued URL stay unservable,
 * so a turn downstream keeps reporting missingAudio ["hokkien"].
 * TODO(LIVE-BLOCKER): a served link is not yet proven playable (no listening
 * or ASR round-trip check exists, and playback in the app is unverified).
 */
export async function serveGpuAudio(
  bytes: Uint8Array,
  sink: AudioServeSink,
): Promise<{ facts: WavFacts; audioUrl: string | null; servable: boolean }> {
  const accepted = acceptGpuAudio(bytes);
  const audioUrl = await sink();
  return { facts: accepted.facts, audioUrl, servable: audioUrl !== null };
}
