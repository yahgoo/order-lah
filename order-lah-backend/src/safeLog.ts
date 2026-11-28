// Code-written safe log (B8 fix 2). The previous live turn's external stdout
// pipeline produced a zero-byte log, so the per-leg safe lines are appended
// SYNCHRONOUSLY by this module to a file the code itself opens. Raw stdout
// and stderr are never copied or teed anywhere; redaction stays before the
// write: callers pass only category fields — no body, header, URL, id or key.
//
// Path: the value of the NON-SECRET env NAME SAFE_LOG_FILE when set,
// otherwise $HOME/order-lah-backend-safe.log (HOME is read directly here —
// no os-module import, keeping the src external-import allowlist untouched).
// The file is created for append with mode 600.
//
// openSafeLog performs the startup writability check BEFORE any live path
// exists: a failure returns writable=false and server.ts forces
// liveNpcReady false with the reason name safe_log_unwritable (fail closed).
// A later single append failure is swallowed (never thrown into a live
// turn), counted, and stops further appends.

import { appendFileSync, chmodSync, existsSync, openSync, statSync } from "node:fs";

export const SAFE_LOG_FILE_ENV = "SAFE_LOG_FILE";
export const SAFE_LOG_DEFAULT_NAME = "order-lah-backend-safe.log";

/** Startup identity line: timestamp, pid, build marker name only. */
export function safeLogBootLine(nowMs: number, pid: number, buildMarker: string): string {
  return `${new Date(nowMs).toISOString()} pid=${String(pid)} build=${buildMarker}`;
}

export interface SafeLogFile {
  writable: boolean;
  /** Appends one redacted line plus a newline; never throws once open. */
  log: (line: string) => void;
  /** Append failures after the successful startup check (diagnostics only). */
  failedAppends: () => number;
}

/** The module-level file the server boot opens; undefined = never opened
 * (tests calling createApp directly keep their injected or console sink). */
let safeLogFile: SafeLogFile | undefined;

export function setSafeLogFile(file: SafeLogFile | undefined): void {
  safeLogFile = file;
}

export function getSafeLogFile(): SafeLogFile | undefined {
  return safeLogFile;
}

function resolveSafeLogPath(env: NodeJS.ProcessEnv): string {
  const fromEnv = (env[SAFE_LOG_FILE_ENV] ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  const home = (env.HOME ?? "").trim();
  return home === "" ? "" : `${home}/${SAFE_LOG_DEFAULT_NAME}`;
}

const UNWRITABLE: SafeLogFile = { writable: false, log: () => undefined, failedAppends: () => 0 };

export function openSafeLog(env: NodeJS.ProcessEnv = process.env): SafeLogFile {
  const path = resolveSafeLogPath(env);
  if (path === "") return UNWRITABLE;
  try {
    // "a" creates when absent; mode 600 at creation, tightened after when the
    // file exists and an openable check passes (a pre-existing file keeps its
    // owner — chmod only applies to our own home-dir log).
    const fd = openSync(path, "a", 0o600);
    appendFileSync(fd, "");
    if (!existsSync(path)) return UNWRITABLE;
    if ((statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
  } catch {
    return UNWRITABLE;
  }
  let failed = 0;
  const file: SafeLogFile = {
    writable: true,
    log: (line: string) => {
      if (failed > 0) return; // one break stops further appends, never throws into a live turn
      try {
        appendFileSync(path, `${line}\n`);
      } catch {
        failed += 1;
      }
    },
    failedAppends: () => failed,
  };
  return file;
}

/** The sink the live turn uses: the code-written file when opened, else the
 * process console (offline/test behavior only — never a raw stdout copy). */
export function safeLogSink(): ((line: string) => void) | undefined {
  const file = safeLogFile;
  return file === undefined ? undefined : (line) => file.log(line);
}
