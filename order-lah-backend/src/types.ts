// B0 backend contract types — copied from backend/src/types.ts (app-mirroring),
// then EXTENDED per BACKEND-PLAN.md §2 (partial status, missingAudio, stub flags).
// Divergence from the app copy is intentional and approved for B0:
//   - TurnStatus gains "partial"
//   - TurnPollResponse gains missingAudio
//   - TurnResult gains stub, now as the discriminator of
//     StubTurnResult | LiveTurnResult (live results are typed, never cast)
//   - LineSource gains "stub" (a stub must never read as live/mock/scripted)
// The Expo app's types.ts is NOT changed here; syncing it is a later approved task.

export type Speaker = "jolly" | "kopiboy" | "ahbeng" | "ahlian";
export type LineLanguage = "english" | "hokkien";
export type LineSource = "live" | "mock" | "scripted" | "stub";
export type TurnSource = "plaud" | "mic";
export type TurnStatus =
  | "pending"
  | "asr"
  | "npc"
  | "interpret"
  | "tts"
  | "done"
  | "partial"
  | "error";

export type MissingAudio = "english" | "hokkien";

// B1: structured NPC contract — one emotion tag from this fixed set.
export type EmotionTag = "neutral" | "angry" | "sarcastic" | "pleased";

// B1: offline classification of the player's English input.
export type PlayerClassification = "match" | "silence" | "rude" | "other";

export interface NpcReply {
  speaker: Speaker;
  english: string;
  emotion: EmotionTag;
}

// B1: one appended conversation memory entry (our own storage, not a
// hosted character service).
export interface MemoryEntry {
  scene: number;
  turnId: string;
  playerText: string;
  classification: PlayerClassification;
  english: string;
  emotion: EmotionTag;
  at: string;
}

export type ErrorCode =
  | "not_found"
  | "asr_failed"
  | "npc_failed"
  | "interpret_failed"
  | "tts_unavailable"
  | "plaud_unavailable"
  | "live_refused"
  | "timeout";

export interface ApiError {
  error: { code: ErrorCode | string; message: string };
}

export interface Line {
  speaker: Speaker;
  language: LineLanguage;
  // Exactly what the voice speaks. Stubs carry visible placeholder markers.
  text: string;
  // English lines: equals text. Kopi boy Hokkien lines: equals sourceText exactly.
  englishSubtitle: string;
  emotion: string | null;
  audioUrl: string | null;
  source: LineSource;
  interprets?: Speaker;
  sourceText?: string;
  aside?: boolean;
  caption?: string;
}

// The shared shape of every turn result.
export interface TurnResultBase {
  playerText: string;
  playerLanguage: "hokkien";
  lines: Line[];
  scene: number;
  // B6b: additive marker — present (true) ONLY on results produced by the
  // REHEARSAL path. Stub and live results never carry it.
  rehearsal?: true;
}

// Built by stubTurnResult: `stub` is always true, so a stub result can never
// read as live output. This is exactly the shape stubTurnResult returns.
export interface StubTurnResult extends TurnResultBase {
  stub: true;
}

// Built by the gated live branch (src/liveTurn.ts) after a real live NPC
// answer: `stub` is always false. Typed, not cast.
export interface LiveTurnResult extends TurnResultBase {
  stub: false;
}

// `stub` is the discriminator: which production path built the result. A
// caller can narrow with `if (result.stub) { ... }` — no casts anywhere.
export type TurnResult = StubTurnResult | LiveTurnResult;

export interface SessionState {
  sessionId: string;
  scene: number;
  createdAt: string;
}

export interface TurnPollResponse {
  turnId: string;
  status: TurnStatus;
  error?: { code: string; message: string };
  result?: TurnResult;
  // Terminal "partial" only: names exactly which audio is missing.
  missingAudio?: MissingAudio[];
}

export const SCENE_COUNT = 4;
