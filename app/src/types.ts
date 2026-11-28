// API contract types — mirrors PRD v3 section 5, extended to match
// order-lah-backend/src/types.ts: TurnStatus includes "partial",
// LineSource includes "stub", TurnResult/TurnPollResponse carry missingAudio.
// The backend keeps its own copy of this file; keep them in sync.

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

export interface Line {
  speaker: Speaker;
  language: LineLanguage;
  text: string;
  englishSubtitle: string;
  emotion: string | null;
  audioUrl: string | null;
  source: LineSource;
  interprets?: Speaker;
  sourceText?: string;
  // App-side display flag: kopi boy's own aside to the player, not an interpretation.
  aside?: boolean;
  // App-side subtitle-bar caption with speaker attribution; "\n" splits lines.
  caption?: string;
  // App-side display flag, set only on backend results in live mode: the
  // client marks lines whose audioUrl is absent so the UI can show MISSING.
  audioStatus?: "MISSING";
}

export interface TurnResult {
  playerText: string;
  playerLanguage: "hokkien";
  lines: Line[];
  scene: number;
  // Terminal "partial" only: names exactly which audio is missing.
  missingAudio?: MissingAudio[];
  // Additive backend marker: this result came from the rehearsal backend
  // (recorded clips + fixed lines), never a live capture. Absent otherwise.
  rehearsal?: boolean;
}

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
