// Source-hygiene tests: prove B0/B1 contain no reachable live code paths, no
// provider SDKs, no network calls outside the UNREACHABLE live client file,
// no secrets-shaped strings, and no written Hokkien.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src");

// The sanctioned exceptions: the B1 live NPC client (its code referrers are
// the bounded opt-in script + that script's offline fake-fetch proof, plus —
// since the live-branch task — server.ts, whose static import is checked
// below as the ONE additional referrer and only behind config.liveEnabled)
// and the B2 live TTS client — which since the B7 live NPC task has exactly
// ONE referrer: server.ts, static import only, and its provider may only be
// constructed past the default-closed LIVE_NPC gate (asserted below). B8 adds
// the Plaud MCP transport/converter (plaudMcpClient.ts), built by server.ts
// ONLY when PLAUD_MCP_BIN names an existing binary. Every live turn still
// passes the fail-closed spend gates.
const LIVE_CLIENTS = ["inworldClient.ts", "inworldTtsClient.ts", "plaudMcpClient.ts"];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith(".ts") ? [p] : [];
  });
}

// Provider hosts, SDKs and network primitives that must appear NOWHERE in src
// code (comments stripped before scanning). API contract labels like
// source:"plaud" or code "plaud_unavailable" are deliberately NOT matched here.
const BANNED = [
  "inworld.ai",
  "meralion.com",
  "nosana.io",
  "plaud.ai",
  "dashscope",
  "api.render.com",
  "openai",
  "axios",
  "undici",
  "grpc",
  "ipfs",
  "solana",
  "fetch(",
  "http.request",
  "https.request",
  "node:http",
  "node:https",
  "node:net",
  "node:dns",
  "node:tls",
  "node:dgram",
  "node:worker_threads",
  "child_process",
  "WebSocket",
  "dotenv",
];

// Every shape that would make a live client reachable from code (the B8
// Plaud MCP transport joined the set). The matcher is self-tested below
// against fixture strings so the check itself is proven to fire.
function forbiddenClientRefs(text: string): string[] {
  const shapes: Array<[string, RegExp]> = [
    ["static import", /from\s*["'][^"']*(?:inworld(?:Tts)?|plaudMcp)Client[^"']*["']/],
    ["require", /require\s*\(\s*["'][^"']*(?:inworld(?:Tts)?|plaudMcp)Client[^"']*["']\s*\)/],
    ["dynamic import", /import\s*\(\s*["'][^"']*(?:inworld(?:Tts)?|plaudMcp)Client[^"']*["']\s*\)/],
  ];
  return shapes.filter(([, re]) => re.test(text)).map(([name]) => name);
}

describe("no live/provider/network code in src", () => {
  it("banned specifiers never appear outside comments/labels (live client excepted)", () => {
    const files = sourceFiles(SRC);
    assert.ok(files.length >= 12, "src has the expected B0/B1 files");
    for (const file of files) {
      if (LIVE_CLIENTS.includes(path.basename(file))) continue; // unreachable by design
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((raw, i) => {
        // strip // line comments before scanning — comments mention providers
        const line = raw.replace(/\/\/.*$/, "").toLowerCase();
        for (const needle of BANNED) {
          if (line.includes(needle)) {
            assert.fail(`${file}:${i + 1} contains banned "${needle}": ${raw.trim()}`);
          }
        }
      });
    }
  });

  it("only the bounded live-test script and the gated server.ts may reference the NPC client; the TTS client has no referrer", () => {
    for (const name of LIVE_CLIENTS) {
      assert.ok(fs.existsSync(path.join(SRC, name)), `live client ${name} exists as approved code`);
    }
    // The bounded opt-in script and its offline fake-fetch proof must both
    // exist (server.ts's gated import is validated separately, below).
    const script = path.join(ROOT, "scripts", "test-live-npc.ts");
    const scriptProof = path.join(ROOT, "test", "live-npc-script.test.ts");
    assert.ok(fs.existsSync(script), "the bounded live-test script exists");
    assert.ok(fs.existsSync(scriptProof), "the script has an offline proof file");
    assert.match(fs.readFileSync(script, "utf8"), /makeInworldNpcProvider/);
    // B8: the offline proof file and the discovery script reference the
    // Plaud MCP transport by design; b8-spend.test.ts is the offline fake
    // proof for the gated TTS client + turn router (never a live call).
    // b8-tts-contract.test.ts is the same class of offline fake proof for the
    // 2026-11-28 TTS request/response contract (in-process fetch double only).
    // b8-safe-log.test.ts is the offline fake proof for the code-written safe
    // log (TASK 2): temp-dir file, loopback /health, fetch double legs.
    // Nothing else in src/test/scripts may.
    const exempt = new Set(["hygiene.test.ts", "test-live-npc.ts", "live-npc-script.test.ts", "b8-plaud.test.ts", "b8-spend.test.ts", "plaud-find-id.ts", "b8-tts-contract.test.ts", "b8-tts-prefix-bound.test.ts", "b8-safe-log.test.ts"]);
    const dirs = [SRC, path.join(ROOT, "test"), path.join(ROOT, "scripts")];
    let scanned = 0;
    for (const dir of dirs) {
      for (const file of sourceFiles(dir)) {
        const base = path.basename(file);
        if (LIVE_CLIENTS.includes(base)) continue; // the clients themselves
        if (exempt.has(base)) continue; // enforcement tool + the two sanctioned NPC referrers
        scanned += 1;
        const text = fs.readFileSync(file, "utf8");

        // NARROW SCOPE CHANGE (live-branch task, extended by the B7 live NPC
        // task): server.ts is the ONE additional permitted live-client
        // referrer, and only in the strictest form. B7 adds the TTS client as
        // a second STATIC-IMPORT-ONLY referrer — forbiddenClientRefs above
        // still caps every other reach shape. The TTS provider may only be
        // CONSTRUCTED after the default-closed LIVE_NPC gate is checked, and
        // the gate refusal text must stay present.
        if (base === "server.ts") {
          assert.deepEqual(
            forbiddenClientRefs(text),
            ["static import"],
            "server.ts may reference the live clients ONLY via static imports",
          );
          assert.match(
            text,
            /config\.liveNpcEnabled[\s\S]*makeInworldTtsProvider\(/,
            "server.ts may construct the live TTS provider only past the LIVE_NPC gate check",
          );
          assert.match(
            text,
            /LIVE_NPC is not exactly "YES"/,
            "server.ts must keep the LIVE_NPC opt-in default-closed",
          );
          // Construction must sit behind the LIVE_ENABLED switch, and the
          // separate default-closed paid-call opt-in decides whether a live
          // provider is built at all.
          assert.match(
            text,
            /config\.liveEnabled[\s\S]*resolveLiveSet\(/,
            "server.ts may only resolve the live set when config.liveEnabled is checked",
          );
          assert.match(
            text,
            /resolveLiveSet[\s\S]*env\.LIVE_PAID_CALLS !== "YES"/,
            "server.ts must keep the LIVE_PAID_CALLS opt-in default-closed",
          );
          continue;
        }

        const hits = forbiddenClientRefs(text);
        assert.deepEqual(hits, [], `${file} references a live client: ${hits.join(", ")}`);
        // Stronger still for the B2 TTS client: no file anywhere (not even
        // the NPC-script referrers) may name its constructor — nothing may
        // call the TTS client in B2.
        if (base !== "hygiene.test.ts") {
          assert.ok(
            !text.includes("makeInworldTtsProvider"),
            `${file} must not reference the B2 live TTS client constructor`,
          );
        }
      }
    }
    assert.ok(scanned >= 15, "src, test and scripts were actually scanned");
  });

  it("npm test can never set RUN_LIVE_NPC", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
      assert.ok(
        !String(cmd).includes("RUN_LIVE_NPC"),
        `npm script "${name}" must never set RUN_LIVE_NPC`,
      );
    }
    assert.match(String(pkg.scripts.test ?? ""), /--test/);
    for (const dir of [path.join(ROOT, "test"), path.join(ROOT, "scripts")]) {
      for (const file of sourceFiles(dir)) {
        // This enforcement file legitimately contains the banned literals.
        // Only the bounded script reads the real env (via its env default);
        // tests pass a plain env record and must never touch process.env.
        if (path.basename(file) === "hygiene.test.ts") continue;
        const text = fs.readFileSync(file, "utf8");
        assert.ok(
          !/process\.env(\.RUN_LIVE_NPC|\[\s*["']RUN_LIVE_NPC)/.test(text),
          `${file} must never read or write the real RUN_LIVE_NPC variable`,
        );
        assert.ok(
          !/env\.RUN_LIVE_NPC\s*=[^=]/.test(text),
          `${file} must never assign RUN_LIVE_NPC into an env`,
        );
      }
    }
  });

  it("the widened no-client-ref matcher fires on every forbidden shape", () => {
    const fixtures = [
      'import { makeInworldNpcProvider } from "./inworldClient";',
      'import { makeInworldNpcProvider } from "./inworldClient.js";',
      'const mod = require("./inworldClient");',
      'const mod = require("./inworldClient.js");',
      'const mod = import("../src/inworldClient");',
      'const mod = await import("./inworldClient");',
      'import { makeInworldTtsProvider } from "./inworldTtsClient";',
      'const mod = require("./inworldTtsClient.js");',
      'const mod = await import("../src/inworldTtsClient");',
      'import { makePlaudMcpSource } from "./plaudMcpClient";',
      'const mod = require("./plaudMcpClient.js");',
      'const mod = await import("../src/plaudMcpClient");',
    ];
    for (const src of fixtures) {
      assert.ok(forbiddenClientRefs(src).length > 0, `must reject: ${src}`);
    }
    const allowed = [
      'import { npcReply } from "./npcBrain";',
      'const spec = "./inworldClient"; // a string, never imported',
      'import fs from "fs";',
    ];
    for (const src of allowed) {
      assert.deepEqual(forbiddenClientRefs(src), [], `must allow: ${src}`);
    }
  });

  it("the only express static route serves ./audio; only the ledger and the B2 file cache may write files", () => {
    const server = fs.readFileSync(path.join(SRC, "server.ts"), "utf8");
    assert.match(server, /express\.static\(path\.join\(__dirname, "\.\.", "audio"\)\)/);
    const writers = new Set(["fileSpend.ts", "audioCache.ts"]); // durable ledger + temporary local audio cache
    for (const file of sourceFiles(SRC)) {
      if (writers.has(path.basename(file))) continue;
      const text = fs.readFileSync(file, "utf8");
      assert.ok(
        !/(?:fs\.)?writeFile|createWriteStream|renameSync/.test(text),
        `${file} must not write files (only fileSpend.ts and audioCache.ts are sanctioned writers)`,
      );
    }
  });

  it("LIVE_ENABLED defaults to false", () => {
    const config = fs.readFileSync(path.join(SRC, "config.ts"), "utf8");
    assert.match(config, /bool\(env\.LIVE_ENABLED,\s*false\)/);
  });

  it("tests perform no network I/O beyond localhost", () => {
    for (const file of sourceFiles(path.join(ROOT, "test"))) {
      const text = fs.readFileSync(file, "utf8");
      assert.ok(!/api\.inworld|https?:\/\/(?!127\.0\.0\.1|localhost)/.test(text), `${file} touches a remote host`);
    }
  });
});

describe("no written Hokkien, stub labels everywhere", () => {
  it("src contains zero CJK characters — Hokkien exists only as the placeholder marker", () => {
    for (const file of sourceFiles(SRC)) {
      const text = fs.readFileSync(file, "utf8");
      assert.ok(
        !/[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(text),
        `${file} contains CJK text; B0 forbids written Hokkien`,
      );
    }
  });

  it("the Hokkien placeholder marker carries PENDING VALIDATION", () => {
    const fixtures = fs.readFileSync(path.join(SRC, "fixtures.ts"), "utf8");
    assert.match(fixtures, /HOKKIEN-PLACEHOLDER.*PENDING VALIDATION/);
  });

  it("every stub result is labelled (stub:true / source stub / mode stub)", () => {
    const all = sourceFiles(SRC).map((f) => fs.readFileSync(f, "utf8")).join("\n");
    assert.match(all, /stub:\s*true/);
    assert.match(all, /source:\s*"stub"/);
    assert.match(all, /mode:\s*"stub"/);
  });
});

describe("project hygiene", () => {
  it("package.json dependencies stay inside the B0 allowlist", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    const allowed = new Set(["express"]);
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      assert.ok(allowed.has(name), `runtime dependency "${name}" is not allowed in B0`);
    }
    const devAllowed = new Set(["@types/express", "@types/node", "tsx", "typescript"]);
    for (const name of Object.keys(pkg.devDependencies ?? {})) {
      assert.ok(devAllowed.has(name), `dev dependency "${name}" is not allowed in B0`);
    }
  });

  it("no git repo, no .env file, audio/ exists for labelled fixtures only", () => {
    assert.equal(fs.existsSync(path.join(ROOT, ".git")), false, "B0 forbids git init");
    assert.equal(fs.existsSync(path.join(ROOT, ".env")), false, "no real .env may exist in the tree");
    assert.ok(fs.existsSync(path.join(ROOT, "audio")), "audio/ dir must exist (labelled fixtures only)");
  });

  it("the Expo app and backend/ skeleton were not modified by B0 code (src imports are local only)", () => {
    for (const file of sourceFiles(SRC)) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/from\s+"([^".][^"]*)"/g)) {
        const spec = m[1];
        assert.ok(
          spec === "express" ||
            spec === "path" ||
            spec === "fs" ||
            spec === "crypto" ||
            spec === "node:crypto" ||
            spec === "node:fs" ||
            spec === "node:path" ||
            // B8: the sanctioned Plaud MCP live file spawns its child and
            // needs a temp dir; allowed for exactly that one src file.
            ((spec === "node:child_process" || spec === "node:os") && path.basename(file) === "plaudMcpClient.ts"),
          `unexpected external import "${spec}" in ${file}`,
        );
      }
      assert.ok(!/\.\.[\\/](app|backend)\b/.test(text), `${file} must not reach outside order-lah-backend`);
    }
  });
});
