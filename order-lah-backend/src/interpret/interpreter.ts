// B4 dynamic interpreter (offline slice). Live dynamic English→Hokkien
// interpretation sits behind an injectable provider; this phase ships a FAKE
// for tests and an UNREACHABLE live stub that always refuses — nothing here
// calls any model provider, reads a key, or touches the network.
//
// Settled rules (BACKEND-PLAN §3.5):
//  - sourceText is the EXACT English line and englishSubtitle MUST equal it —
//    enforced in dynamicLine(), tested.
//  - Hokkien output is NEVER native-validated: pendingValidation is always
//    true; a provider returning anything else is rejected as a contract
//    violation (a fabricated "validated" flag cannot survive this module).
//  - Provider failure => scripted fallback from the backup table (SCRIPTED
//    badge, source:"scripted"), never a fabricated line. A backup entry whose
//    hokkienText is null cannot be served — production entries are ALL null
//    (no whole-sentence Hokkien rendering exists; the mock.ts tokens are seed
//    words, kept as seedOnly data), so a production fallback reports
//    interpret_failed. Fallback mechanics are tested through an injected
//    test-only table (buildBackupTable), never production data.
//  - The caller passes the ORIGINAL speaking NPC; a lookup whose speaker
//    does not match the bound entry is rejected (interpret_failed), never
//    fuzzy-matched.
//  - No usable backup at all => InterpretError with the B0 envelope code
//    "interpret_failed".

import { StubFailure } from "../providers";
import type { ErrorCode, Speaker } from "../types";
import { HOKKIEN_SEEDS, lookupBackupLine } from "./backupLines";
import type { HokkienBackupLine } from "./backupLines";

// A backup lookup binds the EXACT English line to the ORIGINAL speaking NPC.
// Production uses backupLines' table (every entry null as of this revision);
// tests inject a synthetic table to exercise the scripted-fallback mechanics
// without production data.
export type BackupLookup = (english: string, sourceSpeaker: Speaker) => HokkienBackupLine | null;

// Production table: exact-English match, bound speakers, all-null hokkienText.
export const productionBackupLookup: BackupLookup = (english, sourceSpeaker) => {
  const entry = lookupBackupLine(english);
  // A mismatched source speaker is a REJECTED lookup, never a fuzzy match:
  // the kopi boy is the interpreter persona, not the source speaker.
  if (entry === null || entry.speaker !== sourceSpeaker) return null;
  return entry;
};

// Build an INJECTED, test-only backup table. Entries are bound to the exact
// English AND the original speaking NPC. Guarded so a seed token can never
// become a servable line even in a test table.
export function buildBackupTable(
  entries: ReadonlyArray<HokkienBackupLine & { speaker: Speaker }>,
): BackupLookup {
  const byEnglish: Record<string, HokkienBackupLine> = {};
  for (const e of entries) {
    for (const seed of Object.values(HOKKIEN_SEEDS)) {
      if (e.hokkienText === seed.value) {
        throw new Error(`test backup table: seed token "${seed.value}" may never be a backup line`);
      }
    }
    byEnglish[e.english] = Object.freeze({ ...e });
  }
  return (english, sourceSpeaker) => {
    const entry = byEnglish[english] ?? null;
    if (entry === null || entry.speaker !== sourceSpeaker) return null;
    return entry;
  };
}

export const INTERPRET_PENDING_VALIDATION_LABEL = "PENDING VALIDATION" as const;

export interface DynamicInterpretRequest {
  speaker: Speaker;
  englishText: string;
}

export interface DynamicInterpretRaw {
  // Null is legal: the provider has no verified Hokkien rendering and refuses
  // to invent one. dynamicLine() then reports a contract violation, never a
  // fabricated line.
  hokkienText: string | null;
  // Must be the exact English input (=== request.englishText).
  sourceText: string;
  // Must equal sourceText exactly.
  englishSubtitle: string;
  // Must be true; native-validated Hokkien output does not exist in this project.
  pendingValidation: true;
}

export interface DynamicInterpreterProvider {
  readonly name: string;
  interpret(req: DynamicInterpretRequest): Promise<DynamicInterpretRaw>;
}

export interface InterpretedLine {
  // Interpreter persona delivering the Hokkien line (always the kopi boy).
  speaker: Speaker;
  // The ORIGINAL speaking NPC whose exact English line is interpreted.
  interprets?: Speaker;
  hokkienText: string;
  sourceText: string;
  englishSubtitle: string;
  source: "dynamic" | "scripted";
  pendingValidation: true;
  // A Hokkien line is never marked native-validated, dynamic or scripted.
  nativeValidated: false;
  // SCRIPTED badge — present only on the scripted backup path.
  scriptedBadge?: "SCRIPTED";
  // Why the dynamic path was not used (scripted fallback only).
  dynamicFailure?: string;
  // Present on the scripted path: the backup entry stayed PENDING VALIDATION.
  unverified?: boolean;
}

export class InterpretError extends StubFailure {
  readonly englishText: string;
  readonly reason: string;

  constructor(englishText: string, reason: string) {
    super("interpret_failed", `interpret_failed: no usable line for "${englishText}" — ${reason}`);
    this.name = "InterpretError";
    this.englishText = englishText;
    this.reason = reason;
  }
}

export function isInterpretError(e: unknown): e is InterpretError {
  return e instanceof InterpretError;
}

// The subtitle === sourceText invariant, plus the never-native-validated and
// always-pendingValidation invariants. A violation throws — it can never be
// stored or served.
export function dynamicLine(speaker: Speaker, raw: DynamicInterpretRaw): InterpretedLine {
  if (typeof raw.hokkienText !== "string" || raw.hokkienText === "") {
    throw new Error(
      "interpret_contract: dynamic provider returned no Hokkien string — refusing to fabricate a line",
    );
  }
  if (raw.englishSubtitle !== raw.sourceText) {
    throw new Error(
      `interpret_contract: englishSubtitle must equal sourceText exactly (subtitle="${raw.englishSubtitle}")`,
    );
  }
  if (raw.pendingValidation !== true) {
    throw new Error("interpret_contract: Hokkien output is never native-validated — pendingValidation must be true");
  }
  return Object.freeze({
    speaker,
    hokkienText: raw.hokkienText,
    sourceText: raw.sourceText,
    englishSubtitle: raw.englishSubtitle,
    source: "dynamic" as const,
    pendingValidation: true as const,
    nativeValidated: false as const,
  });
}

export function scriptedFallback(
  sourceSpeaker: Speaker,
  englishText: string,
  dynamicFailure: string,
  lookup: BackupLookup = productionBackupLookup,
): InterpretedLine {
  const backup = lookup(englishText, sourceSpeaker);
  if (backup === null) {
    throw new InterpretError(
      englishText,
      `no scripted backup line is bound to speaker "${sourceSpeaker}" for this exact English line (${dynamicFailure})`,
    );
  }
  if (backup.hokkienText === null) {
    // The backup entry exists but its Hokkien stays null + unverified:
    // reporting interpret_failed is honest; inventing a line is not.
    throw new InterpretError(
      englishText,
      `backup entry is unverified with hokkienText:null — refusing to invent Hokkien (${dynamicFailure})`,
    );
  }
  return Object.freeze({
    // Served by the bound interpreter persona (the kopi boy), interpreting
    // the original NPC — never a silent reassignment of speakers.
    speaker: backup.interprets,
    interprets: backup.speaker,
    hokkienText: backup.hokkienText,
    sourceText: englishText,
    englishSubtitle: englishText,
    source: "scripted" as const,
    pendingValidation: true as const,
    nativeValidated: false as const,
    scriptedBadge: "SCRIPTED" as const,
    dynamicFailure,
    unverified: backup.unverified,
  });
}

// LIVE default path: try the dynamic provider, fall back to the scripted
// backup on failure, error with interpret_failed when neither yields a line.
// `sourceSpeaker` is the ORIGINAL speaking NPC (never guessed, never the
// kopi boy by default); the served line's interpreter persona comes from the
// backup entry. Offline/dynamic callers may override it to kopiboy.
export async function interpretLine(
  provider: DynamicInterpreterProvider,
  sourceSpeaker: Speaker,
  englishText: string,
  lookup: BackupLookup = productionBackupLookup,
): Promise<InterpretedLine> {
  if (typeof englishText !== "string" || englishText === "") {
    throw new InterpretError(String(englishText), "empty English line — nothing to interpret");
  }
  let raw: DynamicInterpretRaw;
  try {
    raw = await provider.interpret({ speaker: sourceSpeaker, englishText });
  } catch (e) {
    return scriptedFallback(
      sourceSpeaker,
      englishText,
      e instanceof Error ? e.message : "dynamic provider failed",
      lookup,
    );
  }
  if (raw.sourceText !== englishText) {
    // Source tampering is a provider bug, not a silent rewrite of the invariant.
    throw new InterpretError(englishText, "dynamic provider returned sourceText that is not the exact English input");
  }
  try {
    return dynamicLine(sourceSpeaker, raw);
  } catch (e) {
    return scriptedFallback(
      sourceSpeaker,
      englishText,
      e instanceof Error ? e.message : "dynamic contract violated",
      lookup,
    );
  }
}

export interface FakeProviderOptions {
  hokkienText?: string | null;
  subtitleMismatch?: boolean;
  pendingValidation?: boolean; // tests feed contract violations through the cast
  sourceMismatch?: boolean;
  failure?: string;
}

// Offline test double. Echoes the exact English as sourceText/subtitle unless
// a mismatch is deliberately requested to prove the contract guards.
export function makeFakeDynamicInterpreter(opts: FakeProviderOptions = {}): DynamicInterpreterProvider & {
  calls: Array<DynamicInterpretRequest>;
} {
  const calls: Array<DynamicInterpretRequest> = [];
  return {
    name: "fake-dynamic-interpreter",
    calls,
    async interpret(req) {
      calls.push(req);
      if (opts.failure) throw new Error(opts.failure);
      const hokkien = opts.hokkienText === undefined ? `[fake hokkien of: ${req.englishText}]` : opts.hokkienText;
      return {
        hokkienText: hokkien,
        sourceText: req.englishText,
        englishSubtitle: opts.sourceMismatch ? req.englishText : opts.subtitleMismatch ? "MISMATCH" : req.englishText,
        pendingValidation: (opts.pendingValidation ?? true) as true,
      } as DynamicInterpretRaw;
    },
  };
}

// The future live interpreter is a STUB in this phase and stays unreachable:
// it refuses BEFORE any request could leave, even with LIVE_ENABLED=true, a
// key present in the environment, or a spend cap set. Nothing in src or test
// constructs it except tests asserting the refusal.
export class UnreachableLiveDynamicInterpreter implements DynamicInterpreterProvider {
  readonly name = "live-dynamic-interpreter-stub";

  constructor(_opts: { liveEnabled?: boolean; hasApiKey?: boolean; spendCapUsd?: number } = {}) {}

  async interpret(_req: DynamicInterpretRequest): Promise<DynamicInterpretRaw> {
    throw new StubFailure(
      "live_refused",
      "B4 refuses the live dynamic interpreter — no provider call exists in this phase (AUP chain clarification unresolved)",
    );
  }
}

// B0 envelope code this module reports (typed reference; tests assert it).
export const INTERPRET_ERROR_CODE: ErrorCode = "interpret_failed";
