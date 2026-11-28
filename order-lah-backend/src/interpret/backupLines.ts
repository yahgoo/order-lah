// B4 backup interpreter lines — the scripted fallback source.
//
// NEVER INVENT HOKKIEN, and never pass a phrase off as a sentence: an entry
// carries hokkienText ONLY if some file in this repo or the Expo app mock
// contains an EXACT whole-sentence Hokkien rendering of that English line,
// cited by file:line in `citation`. As of this revision NO such rendering
// exists anywhere — every approved line's entry is hokkienText: null with
// unverified: true. The previously reused hokkienSeeds tokens ("jin gong",
// "Hosehliao") were seed WORDS, not whole-sentence translations, and were
// never verified: they live in HOKKIEN_SEEDS below as explicitly seedOnly
// data and can never be served as a backup line.
//
// A null backup is unservable: the interpreter reports interpret_failed
// instead of inventing or truncating a line. Scripted-fallback behavior in
// tests runs through an injected test-only table (interpreter.ts
// buildBackupTable), never this production data.
//
// Every backup is bound to the EXACT English text AND the original speaking
// NPC. The kopi boy is the interpreter persona (interprets), not the source
// speaker — a lookup whose source speaker does not match the entry is
// rejected, never fuzzy-matched.

import { APPROVED_STUB_LINES } from "../fixtures";
import type { Speaker } from "../types";

// Raw unvalidated seed tokens, duplicated VERBATIM from their only existing
// source (app/src/api/mock.ts hokkienSeeds). Reference data for a future
// native-speaker validation pass. seedOnly: true — never a whole-line
// translation, never served as hokkienText.
export interface HokkienSeedToken {
  readonly value: string;
  readonly seedOnly: true;
  readonly unverified: true;
  readonly pendingValidation: true;
  readonly citation: string;
}

export const HOKKIEN_SEEDS: Readonly<Record<"jinGong" | "hosehliao", HokkienSeedToken>> = Object.freeze({
  jinGong: Object.freeze({
    value: "jin gong",
    seedOnly: true,
    unverified: true,
    pendingValidation: true,
    // app/src/api/mock.ts:14 — proposed Hokkien rendering of Ah Beng's
    // scolding (scene 3); a seed word, not a sentence.
    citation: "app/src/api/mock.ts:14",
  }),
  hosehliao: Object.freeze({
    value: "Hosehliao",
    seedOnly: true,
    unverified: true,
    pendingValidation: true,
    // app/src/api/mock.ts:16 — earlier proposal for Ah Lian's sarcasm
    // (scene 4), not user-fixed; a seed word, not a sentence.
    citation: "app/src/api/mock.ts:16",
  }),
});

export interface HokkienBackupLine {
  // The exact approved English line this backup interprets (whole-match only).
  english: string;
  // The NPC who ORIGINALLY SPOKE the English line. The kopi boy interprets
  // it; he is never the source speaker of these lines.
  speaker: Speaker;
  // The interpreter persona bound to the entry (always the kopi boy here).
  interprets: Speaker;
  // Exact whole-sentence Hokkien rendering, or null when none exists.
  // Null => the entry is unservable; the interpreter must refuse.
  hokkienText: string | null;
  // True for EVERY entry: no Hokkien in this project is native-validated.
  unverified: boolean;
  pendingValidation: true;
  nativeValidated: false;
  // File:line of the existing whole-sentence rendering; "none" when null.
  citation: string;
}

// Keyed by the EXACT English line. No entry may carry a seed token as its
// hokkienText — enforced at build time by assertBackupIntegrity().
const BACKUP_BY_ENGLISH: Readonly<Record<string, HokkienBackupLine>> = Object.freeze({
  [APPROVED_STUB_LINES.jollyOrder]: Object.freeze({
    english: APPROVED_STUB_LINES.jollyOrder,
    speaker: "jolly",
    interprets: "kopiboy",
    hokkienText: null,
    unverified: true,
    pendingValidation: true,
    nativeValidated: false,
    // No whole-sentence Hokkien rendering exists: fixtures.ts:12 and
    // app/src/api/mock.ts:40 hold English only; the mock's Jolly Hokkien
    // text is a placeholder bracket (app/src/api/mock.ts:19-20).
    citation: "none",
  }),
  [APPROVED_STUB_LINES.bengEmptyCup]: Object.freeze({
    english: APPROVED_STUB_LINES.bengEmptyCup,
    speaker: "ahbeng",
    interprets: "kopiboy",
    hokkienText: null,
    unverified: true,
    pendingValidation: true,
    nativeValidated: false,
    // "jin gong" (app/src/api/mock.ts:14) is a seed word, NOT this sentence's
    // translation — kept in HOKKIEN_SEEDS, never here.
    citation: "none",
  }),
  [APPROVED_STUB_LINES.lianInvisible]: Object.freeze({
    english: APPROVED_STUB_LINES.lianInvisible,
    speaker: "ahlian",
    interprets: "kopiboy",
    hokkienText: null,
    unverified: true,
    pendingValidation: true,
    nativeValidated: false,
    // "Hosehliao" (app/src/api/mock.ts:16) is a seed word, not a rendering.
    citation: "none",
  }),
  [APPROVED_STUB_LINES.kopiboyAside]: Object.freeze({
    english: APPROVED_STUB_LINES.kopiboyAside,
    // The aside IS the kopi boy's own English line — no NPC is being
    // interpreted, so no dynamic-interpreter source speaker can match it and
    // it is permanently unservable as a backup (hokkienText stays null).
    speaker: "kopiboy",
    interprets: "kopiboy",
    hokkienText: null,
    unverified: true,
    pendingValidation: true,
    nativeValidated: false,
    // fixtures.ts:15, app/src/api/mock.ts:26 — English only.
    citation: "none",
  }),
});

export function lookupBackupLine(english: string): HokkienBackupLine | null {
  // Exact-match only: an unknown or reworded English line has NO backup.
  return BACKUP_BY_ENGLISH[english] ?? null;
}

// Startup/test invariant: seed tokens must never appear as a backup line,
// and every entry is either an exact cited rendering or null.
export function assertBackupIntegrity(): void {
  for (const english of Object.keys(BACKUP_BY_ENGLISH)) {
    const entry = BACKUP_BY_ENGLISH[english];
    for (const seed of Object.values(HOKKIEN_SEEDS)) {
      if (entry.hokkienText === seed.value) {
        throw new Error(`backup integrity: seed token "${seed.value}" leaked into the backup table`);
      }
    }
    if (entry.hokkienText !== null && entry.citation === "none") {
      throw new Error("backup integrity: a non-null hokkienText must cite an existing file:line rendering");
    }
  }
}

assertBackupIntegrity();
