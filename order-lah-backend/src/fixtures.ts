// B0/B1 fixture data. NO Hokkien lines are written anywhere: every Hokkien
// string is a clearly marked placeholder, PENDING VALIDATION. English stub
// text is visibly a placeholder, never presented as live output. The
// APPROVED_STUB_LINES below are fixed approved lines — they must appear
// verbatim and are never reworded.

import type { EmotionTag, Line, MissingAudio, Speaker, TurnResult } from "./types";

export const HOKKIEN_PLACEHOLDER = "[HOKKIEN-PLACEHOLDER] (PENDING VALIDATION)";

export const APPROVED_STUB_LINES = {
  jollyOrder: "I want one kopi kosong.",
  bengEmptyCup: "EMPTY CUP?! Kosong means no sugar, you know!",
  lianInvisible: "Brilliant service. I love my invisible coffee.",
  kopiboyAside: "Boss, omg angry already",
} as const;

// Approved fixed player line for the live NPC path until Plaud capture is
// wired: the exact sentence the bounded live-test script sends, so the live
// branch's textual input is always an approved, known line — never a free-run
// transcript. Copy must stay verbatim (scripts/test-live-npc.ts mirrors it).
export const LIVE_APPROVED_PLAYER_TEXT =
  "Sorry, my mistake — please get Jolly one kopi O kosong, no sugar.";

// One approved, PRE-RECORDED English clip, matched only by exact
// speaker + exact English text. audioUrl is the URL the existing
// express.static("./audio") route serves; fileName is the file on disk.
export interface RecordedEnglishClip {
  speaker: Speaker;
  english: string;
  fileName: string;
  audioUrl: string;
}

// PRODUCTION MAP IS EMPTY AND INTENTIONALLY SO: audio/ holds only
// PLACEHOLDER-NOTE.txt — no source-backed approved recorded clip exists, so
// no live line may carry a recorded audioUrl. Live turns therefore return
// audioUrl: null everywhere and end "partial" with the missing language
// listed. Exact-match serving is proven only with test-injected mappings
// over test-created files (see test/live-branch.test.ts); adding a real clip
// here requires Sum's approved recording AND the file present in audio/.
export const APPROVED_RECORDED_ENGLISH_CLIPS: readonly RecordedEnglishClip[] = [];

export const STUB_ENGLISH: Record<Speaker, string> = {
  ahbeng: "[STUB-ENGLISH] Ah Beng placeholder reply — not a live NPC line.",
  ahlian: "[STUB-ENGLISH] Ah Lian placeholder reply — not a live NPC line.",
  kopiboy: "[STUB-ENGLISH] Kopi boy placeholder line — not a live line.",
  jolly: "[STUB-ENGLISH] Jolly placeholder gloss — not a live line.",
};

export interface StubNpcLine {
  english: string;
  emotion: EmotionTag;
}

// audioUrl stays null: B0/B1 never return or claim real audio for stubs.
export function stubTurnResult(
  scene: number,
  englishAudioOk: boolean,
  hokkienAudioOk: boolean,
  npc?: StubNpcLine,
): TurnResult {
  const missing: MissingAudio[] = [];
  const npcSpeaker: Speaker = scene === 3 ? "ahbeng" : scene === 4 ? "ahlian" : "jolly";
  const english = npc?.english ?? STUB_ENGLISH[npcSpeaker];
  const emotion: EmotionTag = npc?.emotion ?? "neutral";
  const lines: Line[] = [];
  if (scene === 2) {
    // pure visual beat — no spoken lines
  } else if (scene === 1) {
    lines.push(
      {
        speaker: "jolly",
        language: "hokkien",
        text: HOKKIEN_PLACEHOLDER,
        // The English gloss of Jolly's Hokkien line is his reply selection —
        // defaulting to his approved fixed order line, verbatim.
        englishSubtitle: npc ? english : APPROVED_STUB_LINES.jollyOrder,
        emotion: null,
        audioUrl: null,
        source: "stub",
      },
      {
        speaker: "kopiboy",
        language: "english",
        text: STUB_ENGLISH.kopiboy,
        englishSubtitle: STUB_ENGLISH.kopiboy,
        emotion: null,
        audioUrl: null,
        source: "stub",
      },
    );
    if (!hokkienAudioOk) missing.push("hokkien");
  } else {
    if (scene === 3 && emotion === "angry") {
      // Optional aside, voiced inside the Hokkien clip (plan §2 line order).
      lines.push({
        speaker: "kopiboy",
        language: "english",
        text: APPROVED_STUB_LINES.kopiboyAside,
        englishSubtitle: APPROVED_STUB_LINES.kopiboyAside,
        emotion: null,
        audioUrl: null,
        source: "stub",
        aside: true,
      });
    }
    lines.push(
      {
        speaker: npcSpeaker,
        language: "english",
        text: english,
        englishSubtitle: english,
        emotion,
        audioUrl: null,
        source: "stub",
      },
      {
        speaker: "kopiboy",
        language: "hokkien",
        text: HOKKIEN_PLACEHOLDER,
        englishSubtitle: english, // interpret rule: subtitle === sourceText
        emotion: null,
        audioUrl: null,
        source: "stub",
        interprets: npcSpeaker,
        sourceText: english,
      },
    );
    if (!englishAudioOk) missing.push("english");
    if (!hokkienAudioOk) missing.push("hokkien");
  }
  return {
    playerText: HOKKIEN_PLACEHOLDER,
    playerLanguage: "hokkien",
    lines,
    scene,
    stub: true,
  };
}
