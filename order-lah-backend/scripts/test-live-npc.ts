// B1 BOUNDED live-test script — written and fake-tested OFFLINE only. It is
// NOT executed against the real Inworld API in B1 and npm test never runs it
// (hygiene tests assert no npm script sets RUN_LIVE_NPC). Real execution
// needs separate approval.
//
// Smallest real proof: EXACTLY ONE Ah Beng reply to one fixed player
// apology. The provider's own gatedLiveCall owns all money semantics
// (reserve → one attempt → settle full estimate on any billable failure;
// release only on PreDispatchError) — this script wraps nothing around it.
// On any failure it prints the ledger state and exits non-zero.
//
// Future approved run:
//   RUN_LIVE_NPC=YES npx tsx scripts/test-live-npc.ts

import { FileSpendStore } from "../src/fileSpend";
import { makeInworldNpcProvider } from "../src/inworldClient";

export interface LiveNpcDeps {
  env?: Record<string, string | undefined>;
  say?: (line: string) => void;
  // Test-only overrides of the safety bounds; defaults are the approved ones.
  timeoutMs?: number;
  maxPayloadChars?: number;
  playerText?: string;
}

export const FIXED_LIVE_NPC_INPUT =
  "Sorry, my mistake — please get Jolly one kopi O kosong, no sugar.";

export const LIVE_NPC_BOUNDS = {
  maxTokens: 150,
  timeoutMs: 30000,
  payloadBudgetChars: 8000, // total request payload must be UNDER this
  bengScene: 3,
};

const REQUIRED_ENV = [
  "INWORLD_API_KEY",
  "INWORLD_MODEL",
  "SPEND_CAP_USD",
  "LIVE_CALL_EST_USD",
  "SPEND_LEDGER_FILE",
] as const;

function positiveNumber(raw: string): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

// Returns the process exit code. Prints nothing that reveals the key.
export async function runBoundedLiveNpcTest(deps: LiveNpcDeps = {}): Promise<number> {
  const say = deps.say ?? ((line: string) => console.log(line));
  const env = deps.env ?? process.env;

  // 1. Explicit opt-in — checked BEFORE anything is read or constructed.
  if (env.RUN_LIVE_NPC !== "YES") {
    say('RUN_LIVE_NPC is not exactly "YES" — DRY EXIT: nothing constructed, no config read, no request sent.');
    return 0;
  }

  // 2. Config from env only, all fail-closed. Names are printed, never values.
  const missing = REQUIRED_ENV.filter((name) => !env[name]);
  if (missing.length > 0) {
    say(`live_refused: missing required env: ${missing.join(", ")} (values are never printed)`);
    return 2;
  }
  const capUsd = positiveNumber(env.SPEND_CAP_USD as string);
  const estimateUsd = positiveNumber(env.LIVE_CALL_EST_USD as string);
  if (capUsd === undefined || estimateUsd === undefined) {
    say("live_refused: SPEND_CAP_USD and LIVE_CALL_EST_USD must both be finite numbers > 0");
    return 2;
  }
  // The portal provides the COMPLETE Base64 credential (already the exact
  // value that goes after "Basic "); it is passed through verbatim — never
  // re-encoded, and never split like a raw keyId:secret pair.
  const credential = env.INWORLD_API_KEY as string;
  if (!/^[A-Za-z0-9+/=]{16,}$/.test(credential)) {
    say("live_refused: INWORLD_API_KEY must be the complete Base64 credential from the Inworld portal (value not printed)");
    return 2;
  }

  let store: FileSpendStore;
  try {
    store = FileSpendStore.open(env.SPEND_LEDGER_FILE as string, capUsd);
  } catch (e) {
    say(`live_refused: spend ledger could not be opened — ${e instanceof Error ? e.message : "unknown"}`);
    return 2;
  }

  const printLedger = () => {
    const t = store.totals();
    say(
      `ledger: spent=${String(t.spentUsd)} pending=${String(t.reservedUsd)} ` +
        `headroom=${String(capUsd - t.spentUsd - t.reservedUsd)}`,
    );
  };

  let usage: Record<string, unknown> | undefined;
  const npc = makeInworldNpcProvider({
    creds: { credential, model: env.INWORLD_MODEL as string },
    spend: store,
    estimatedCostUsd: estimateUsd,
    maxTokens: LIVE_NPC_BOUNDS.maxTokens,
    timeoutMs: deps.timeoutMs ?? LIVE_NPC_BOUNDS.timeoutMs,
    maxPayloadChars: deps.maxPayloadChars ?? LIVE_NPC_BOUNDS.payloadBudgetChars,
    onUsage: (u) => {
      usage = u;
    },
  });

  try {
    // 3. Exactly ONE call — the client's gate is not wrapped again here.
    const reply = await npc.reply(
      LIVE_NPC_BOUNDS.bengScene,
      deps.playerText ?? FIXED_LIVE_NPC_INPUT,
      [],
    );
    say("LIVE NPC TEST OK — exactly one bounded request");
    say(`reply: ${reply.english}`);
    say(`emotion: ${reply.emotion}`);
    say(`usage: ${usage === undefined ? "(provider reported no token usage)" : JSON.stringify(usage)}`);
    printLedger();
    return 0;
  } catch (e) {
    say(
      `live npc test FAILED: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}` +
        ` — the spend gate already applied its accounting; reconciled manually if pending`,
    );
    printLedger();
    return 1;
  }
}

if (require.main === module) {
  void runBoundedLiveNpcTest().then((code) => {
    process.exitCode = code;
  });
}
