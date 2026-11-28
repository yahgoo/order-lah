import type { TurnResult } from "../types";

// Mock dialogue for all four scenes, shaped exactly like the API result.
// Every line is source:"mock". Five approved prerecorded clips carry audioUrl;
// text-only lines (hints, aside) stay audioUrl:null. Hokkien wording is a
// pending-validation placeholder, never an invented spoken line; empty
// englishSubtitle means "no translation claimed yet". caption is the
// speaker-attributed English shown in the subtitle bar while a clip plays.

// UNVALIDATED Hokkien wording seeds — reference fixtures only, pending
// native-speaker check (PRD v3 §8). Never present these as approved lines.
export const hokkienSeeds = {
  // Proposed Hokkien rendering of Ah Beng's scolding (scene 3), user-supplied 25 Nov.
  jinGong: "jin gong",
  // Proposed Hokkien rendering of Ah Lian's sarcasm (scene 4), earlier proposal, not user-fixed.
  hosehliao: "Hosehliao",
} as const;

const JOLLY_ORDER_PLACEHOLDER =
  "[Hokkien order line pending validation - the order is kopi kosong]";
const INTERPRET_PLACEHOLDER = "[Hokkien interpretation pending validation]";

// Approved English wording (26 Nov), aligned to the prerecorded Hokkien clips.
const ahBengEnglish = "EMPTY CUP?! Kosong means no sugar, you know!";
const ahLianEnglish = "Brilliant service. I love my invisible coffee.";
const kopiboyAside = "Boss, omg angry already.";

export const mockTurnResults: Record<number, TurnResult> = {
  1: {
    playerText: "ai simi",
    playerLanguage: "hokkien",
    scene: 1,
    lines: [
      {
        speaker: "jolly",
        language: "hokkien",
        // Approved prerecorded Hokkien clip; written Hokkien form still
        // pending native-speaker validation, so the text stays a placeholder.
        text: JOLLY_ORDER_PLACEHOLDER,
        englishSubtitle: "I want one kopi kosong.",
        emotion: null,
        audioUrl: "jolly-order-v3.m4a",
        source: "mock",
        caption: "Jolly: I want one kopi kosong.",
      },
      {
        speaker: "kopiboy",
        language: "english",
        text: "He says the coffee has no sugar. Not no coffee.",
        englishSubtitle: "He says the coffee has no sugar. Not no coffee.",
        emotion: null,
        audioUrl: null,
        source: "mock",
      },
    ],
  },
  2: {
    // Empty cup is a pure visual beat: scene2.webp shows before any line plays.
    playerText: "ai simi",
    playerLanguage: "hokkien",
    scene: 2,
    lines: [
      {
        speaker: "jolly",
        language: "hokkien",
        // Approved prerecorded Hokkien clip; written Hokkien form still
        // pending native-speaker validation, so the text stays a placeholder.
        text: INTERPRET_PLACEHOLDER,
        englishSubtitle: "Where's my kopi?",
        emotion: null,
        audioUrl: "jolly-wheres-my-kopi-v3.m4a",
        source: "mock",
        caption: "Jolly: Where's my kopi?",
      },
    ],
  },
  3: {
    playerText: "ai simi",
    playerLanguage: "hokkien",
    scene: 3,
    lines: [
      {
        speaker: "ahbeng",
        language: "english",
        text: ahBengEnglish,
        englishSubtitle: ahBengEnglish,
        emotion: "[furious, shouting at a careless worker]",
        audioUrl: "scene3-beng-english.m4a",
        source: "mock",
        caption: `Ah Beng: ${ahBengEnglish}`,
      },
      {
        // Kopi boy's own aside to the player, heard at the start of the clip.
        speaker: "kopiboy",
        language: "english",
        text: kopiboyAside,
        englishSubtitle: kopiboyAside,
        emotion: null,
        audioUrl: null,
        source: "mock",
        aside: true,
      },
      {
        speaker: "kopiboy",
        language: "hokkien",
        // scene3-kopiboy-beng.m4a: the clip's Hokkien rendering corresponds to
        // hokkienSeeds.jinGong; written form still pending native-speaker check.
        text: INTERPRET_PLACEHOLDER,
        // No subtitle claim: the Hokkien is a rendering, not a word-for-word translation.
        englishSubtitle: "",
        emotion: null,
        audioUrl: "scene3-kopiboy-beng.m4a",
        source: "mock",
        interprets: "ahbeng",
        sourceText: ahBengEnglish,
        // No caption: while this clip plays the bar falls back to this line's
        // own text — the pending-validation placeholder (no translation claimed).
      },
    ],
  },
  4: {
    playerText: "ai simi",
    playerLanguage: "hokkien",
    scene: 4,
    lines: [
      {
        speaker: "ahlian",
        language: "english",
        text: ahLianEnglish,
        englishSubtitle: ahLianEnglish,
        emotion: "[sarcastic, amused, mocking]",
        audioUrl: "scene4-lian-english.m4a",
        source: "mock",
        caption: `Ah Lian: ${ahLianEnglish}`,
      },
      {
        speaker: "kopiboy",
        language: "hokkien",
        // scene4-kopiboy-lian.m4a: a Hokkien rendering of Lian's remark
        // (hokkienSeeds.hosehliao territory), not a word-for-word translation.
        text: INTERPRET_PLACEHOLDER,
        englishSubtitle: "",
        emotion: null,
        audioUrl: "scene4-kopiboy-lian.m4a",
        source: "mock",
        interprets: "ahlian",
        sourceText: ahLianEnglish,
        // No caption: same rule as scene 3 — the bar shows this line's own
        // pending-validation placeholder, not Ah Lian's English.
      },
    ],
  },
};
