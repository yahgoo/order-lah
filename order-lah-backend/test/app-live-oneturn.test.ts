// B8 LIVE one-turn guard — offline static proof of the app's LIVE screen
// (app/src/components/TurnControls.tsx) and the protected mock file. No
// runner, no network: the app has no JS test harness, so the shipped
// behavior is asserted on source text, exactly like b7's static checks.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const APP = path.join(__dirname, "..", "..", "app");
const turnControls = fs.readFileSync(path.join(APP, "src", "components", "TurnControls.tsx"), "utf8");

describe("b8 LIVE screen one-shot button (static)", () => {
  it("the live action posts at most one turn per app run", () => {
    assert.match(turnControls, /const \[liveTurnSent, setLiveTurnSent\] = useState\(false\)/);
    assert.match(turnControls, /title="Send saved Plaud recording"/);
    assert.match(turnControls, /disabled=\{liveTurnSent\}/);
    // The guard flips BEFORE onStartTurn fires, and the handler self-blocks.
    const press = turnControls.slice(
      turnControls.indexOf("onPress={() => {", turnControls.indexOf("Send saved Plaud")),
    );
    assert.match(press.slice(0, 400), /if \(liveTurnSent\) return;\s*setLiveTurnSent\(true\);\s*lastSource\.current = "plaud";\s*onStartTurn\("plaud"\);/);
  });

  it("no automatic retry or resubmit exists in the LIVE controls", () => {
    assert.doesNotMatch(turnControls, /setInterval|setTimeout/, "timers could resubmit without a tap");
    assert.doesNotMatch(turnControls, /retryLive|autoStart/, "no auto-live path");
    // The visible Retry button is mock-only: live errors show text, no second send.
    assert.match(turnControls, /mode === "mock" && \(\s*<Button\s+title="Retry"/);
  });

  it("MOCK path and labels are untouched", () => {
    assert.match(turnControls, /title="Simulate turn \(MOCK\)"/);
    assert.match(turnControls, /mode === "mock" \?\s*\(/);
  });
});

describe("b8 protected files hash-verified unchanged", () => {
  it("app/src/api/mock.ts carries its locked digest", () => {
    const bytes = fs.readFileSync(path.join(APP, "src", "api", "mock.ts"));
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      "80f549f151a8ca8db61f2732883a383362f6bb54fb1abe26c0e005b32912309f",
    );
  });
});
