// B0 durable-state stand-in: in-memory Maps ONLY.
// schema.sql defines the real Postgres store for B1+ (not installed, not run).
// RESTART-SAFETY IS NOT PROVEN IN B0 — state and spend totals reset on restart.

import { randomUUID } from "crypto";
import type { MemoryEntry, TurnPollResponse } from "./types";
import { SCENE_COUNT } from "./types";

export interface SessionRecord {
  sessionId: string;
  scene: number;
  createdAt: string;
  plaudCursor: number;
  // B1: per-session conversation memory (our own store, appended each turn).
  memory: MemoryEntry[];
}

export interface TurnRecord {
  turnId: string;
  sessionId: string;
  scene: number;
  poll: TurnPollResponse;
}

export class MemoryStore {
  sessions = new Map<string, SessionRecord>();
  turns = new Map<string, TurnRecord>();

  createSession(): SessionRecord {
    const s: SessionRecord = {
      sessionId: randomUUID(),
      scene: 1,
      createdAt: new Date().toISOString(),
      plaudCursor: this.sessions.size, // newest-only snapshot marker (stub)
      memory: [],
    };
    this.sessions.set(s.sessionId, s);
    return s;
  }

  createTurn(session: SessionRecord): TurnRecord {
    const t: TurnRecord = {
      turnId: randomUUID(),
      sessionId: session.sessionId,
      scene: session.scene,
      poll: { turnId: "", status: "pending" },
    };
    t.poll.turnId = t.turnId;
    this.turns.set(t.turnId, t);
    return t;
  }

  setStatus(turnId: string, status: TurnPollResponse["status"]): void {
    const t = this.turns.get(turnId);
    if (t) t.poll.status = status;
  }

  // B1: append one conversation memory entry and log it (visible state).
  appendMemory(sessionId: string, entry: MemoryEntry): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.memory.push(entry);
    console.log(
      `[memory] session=${s.sessionId} n=${s.memory.length} scene=${entry.scene} ` +
        `classified=${entry.classification} emotion=${entry.emotion} reply="${entry.english}"`,
    );
  }

  finish(turnId: string, patch: Partial<TurnPollResponse>): void {
    const t = this.turns.get(turnId);
    if (!t) return;
    Object.assign(t.poll, patch);
    if (patch.status === "done" && patch.result) {
      // Server owns the scene: advances on a clean done, max SCENE_COUNT.
      const s = this.sessions.get(t.sessionId);
      if (s) s.scene = Math.min(s.scene + 1, SCENE_COUNT);
    }
  }
}
