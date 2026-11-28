// B8 STEP 3C — Plaud recording DISCOVERY script. NOT wired into the server
// and NOT executed by npm test (the hygiene suite forbids any npm script
// setting RUN_LIVE_NPC; nothing sets PLAUD_DISCOVER either). Real execution
// spawns the installed Plaud MCP child and needs separate approval:
//   PLAUD_DISCOVER=YES PLAUD_MCP_BIN=/abs/path/plaud-mcp npx tsx scripts/plaud-find-id.ts
//
// It calls list_files ONLY — never get_file, never a download — and prints
// id / name / created_at / duration for the candidate window: recordings
// 5.5–7.5 s long created 24–28 Nov 2026 (the pinned-clip hunt). Cloud fields
// beyond these four (source_list, note_list, …) are never read or printed.

import { makePlaudMcpSource, plaudMcpBinUsable } from "../src/plaudMcpClient";

// The candidate window in Asia/Singapore (+08:00), inclusive both ends;
// durations are already milliseconds after the transport fix.
export const DISCOVER_WINDOW = {
  from: "2026-11-24T00:00:00+08:00",
  to: "2026-11-28T23:59:59+08:00",
  minMs: 5500,
  maxMs: 7500,
};

export interface DiscoverDeps {
  env?: Record<string, string | undefined>;
  say?: (line: string) => void;
}

// True when a listed entry falls in the pinned-clip hunt window. createdAt is
// a zone-bearing ISO string (the transport normalizes zone-less UTC); a
// missing/undatable timestamp or duration never matches.
export function isCandidate(entry: { createdAt: string; durationMs?: number }): boolean {
  const t = Date.parse(entry.createdAt);
  if (!Number.isFinite(t)) return false;
  if (t < Date.parse(DISCOVER_WINDOW.from) || t > Date.parse(DISCOVER_WINDOW.to)) return false;
  const dur = entry.durationMs;
  if (dur === undefined || dur < DISCOVER_WINDOW.minMs || dur > DISCOVER_WINDOW.maxMs) return false;
  return true;
}

// ISO instant rendered in +08:00 wall time (fixed offset, no locale data).
function toSingaporeIso(ms: number): string {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  return `${shifted.toISOString().replace(/Z$/, "")}+08:00`;
}

// Returns the process exit code; prints nothing secret (no urls, no fields
// outside the four columns).
export async function runPlaudDiscovery(deps: DiscoverDeps = {}): Promise<number> {
  const say = deps.say ?? ((line: string) => console.log(line));
  const env = deps.env ?? process.env;

  if (env.PLAUD_DISCOVER !== "YES") {
    say('PLAUD_DISCOVER is not exactly "YES" — DRY EXIT: no child process, no listing, nothing read.');
    return 0;
  }
  const bin = env.PLAUD_MCP_BIN ?? "";
  if (!plaudMcpBinUsable(bin)) {
    say("discover_refused: PLAUD_MCP_BIN is unset or the binary does not exist (path not printed)");
    return 2;
  }

  const source = makePlaudMcpSource({ bin });
  let entries;
  try {
    entries = await source.listFiles();
  } catch (e) {
    say(`discover_failed: ${e instanceof Error ? e.message : "unknown"}`);
    return 1;
  }

  const from = Date.parse(DISCOVER_WINDOW.from);
  const to = Date.parse(DISCOVER_WINDOW.to);
  let shown = 0;
  for (const entry of entries) {
    if (!isCandidate(entry)) continue;
    const t = Date.parse(entry.createdAt);
    const dur = entry.durationMs ?? 0;
    say(`${entry.id}\t${entry.name ?? ""}\t${new Date(t).toISOString()}\t${toSingaporeIso(t)}\t${String(dur)}ms`);
    shown += 1;
  }
  say(`matched ${String(shown)} of ${String(entries.length)} listed recordings (${DISCOVER_WINDOW.from}..${DISCOVER_WINDOW.to} Asia/Singapore, ${String(DISCOVER_WINDOW.minMs)}-${String(DISCOVER_WINDOW.maxMs)}ms)`);
  return 0;
}

if (require.main === module) {
  void runPlaudDiscovery().then((code) => {
    process.exitCode = code;
  });
}
