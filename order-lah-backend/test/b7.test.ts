// B7 — cloud-prep STATIC CHECKS ONLY.
//
// Docker is NOT installed on this machine, so NOTHING here was built or run
// in a container. Every test parses the text of Dockerfile, .dockerignore,
// .env.example, package.json, tsconfig files and the unchanged src/ config
// readers. A green run proves the artifacts SAY the right things; it is NOT
// build proof and confers no deployment readiness claim.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.join(__dirname, "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");

const dockerfile = read("Dockerfile");
const dockerignore = read(".dockerignore");
const envExample = read(".env.example");
const pkg = JSON.parse(read("package.json")) as {
  main?: string;
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const configSrc = read("src/config.ts");
const serverSrc = read("src/server.ts");
const nosanaConfigSrc = read("src/nosana/config.ts");

// Split the Dockerfile into stages at each FROM line, dropping comment lines.
const lines = dockerfile
  .split("\n")
  .filter((l) => !l.trim().startsWith("#"));
const fromIndexes = lines
  .map((l, i) => (/^FROM\s/.test(l) ? i : -1))
  .filter((i) => i >= 0);
assert.ok(fromIndexes.length >= 2, "static check only: Dockerfile must be multi-stage");
const stageName = (i: number): string => {
  const m = lines[fromIndexes[i]].match(/AS\s+(\S+)/i);
  return m ? m[1] : String(i);
};
const stages = new Map<string, string>();
fromIndexes.forEach((start, idx) => {
  const end = idx + 1 < fromIndexes.length ? fromIndexes[idx + 1] : lines.length;
  stages.set(stageName(idx), lines.slice(start, end).join("\n"));
});
const buildStage = stages.get("build") ?? "";
const runtimeStage = stages.get("runtime") ?? "";
assert.ok(buildStage && runtimeStage, "static check only: build and runtime stages must be named");

// COPY instructions of the runtime stage only (what actually lands in the image).
const runtimeCopies = runtimeStage
  .split("\n")
  .filter((l) => /^\s*COPY(\s|$)/.test(l));

describe("b7 Dockerfile — static check only (never built here)", () => {
  it("no build script exists; the Dockerfile compiles with the project's own tsc", () => {
    // Documented premise: package.json has no build script, so the app today
    // starts via tsx (a devDependency) running src/server.ts directly.
    assert.ok(!pkg.scripts.build, "premise: package.json must still have no build script");
    assert.match(pkg.scripts.start ?? "", /tsx\s+src\/server\.ts/);
    assert.match(pkg.scripts.dev ?? "", /tsx watch src\/server\.ts/);
    assert.equal(JSON.parse(read("tsconfig.json")).compilerOptions.noEmit, true);
    // The build stage compensates with the project's own compiler binary and
    // the new emit config — not any third-party bundler.
    assert.match(buildStage, /node_modules\/\.bin\/tsc\s+-p\s+tsconfig\.build\.json/);
    const buildTs = JSON.parse(read("tsconfig.build.json"));
    assert.equal(buildTs.extends, "./tsconfig.json");
    assert.equal(buildTs.compilerOptions.noEmit, false);
    assert.equal(buildTs.compilerOptions.outDir, "dist");
    assert.deepEqual(buildTs.include, ["src/**/*.ts"], "static check only: compile src only, never test/");
  });

  it("build stage installs ALL deps and copies no test files or env files", () => {
    assert.match(buildStage, /npm ci(?!\s+--omit)/);
    assert.ok(!/COPY\s+\S*test/.test(buildStage), "tests must not even reach the build context");
    assert.ok(!/COPY\s+\S*\.env/.test(buildStage), "no env file is copied anywhere");
  });

  it("runtime stage: Node LTS slim base, prod deps only, non-root user", () => {
    assert.match(runtimeStage, /^FROM\s+node:(?:\d{2}|lts(?:-\w+)?)-slim\b/m);
    assert.match(runtimeStage, /npm ci --omit=dev/);
    assert.match(runtimeStage, /^USER\s+(?!root)\S+/m);
    // devDependencies must be absent: the only runtime dependency is express,
    // and no tsx/typescript line exists in the runtime stage.
    assert.ok(!/\btsx\b/.test(runtimeStage), "runtime must not need tsx (a devDependency)");
    assert.ok(!/typescript/i.test(runtimeStage), "runtime must not need typescript (a devDependency)");
    assert.deepEqual(Object.keys(pkg.dependencies), ["express"]);
  });

  it("runtime stage copies ONLY compiled output, worker source, audio and prod deps", () => {
    const allowed = [
      /^COPY package\.json package-lock\.json \.\/$/,
      /^COPY --from=build \/app\/dist \.\/dist$/,
      /^COPY worker \.\/worker$/,
      /^COPY audio \.\/audio$/,
    ];
    for (const c of runtimeCopies) {
      assert.ok(
        allowed.some((re) => re.test(c.trim())),
        `static check only: unexpected runtime COPY would place files in the image: ${c}`,
      );
    }
    // Belt and braces: nothing secret-shaped, ledger-shaped, test-shaped or
    // env-shaped can ride any COPY line of either stage.
    for (const line of lines.filter((l) => /^\s*COPY(\s|$)/.test(l))) {
      assert.ok(!/\.env|spend-ledger|audio-cache|\btest\b|node_modules/.test(line), `forbidden COPY source: ${line}`);
    }
  });

  it("start command is the compiled twin of package.json's entry; port comes from PORT", () => {
    const cmd = runtimeStage.match(/^CMD\s+\[([^\]]+)\]/m);
    assert.ok(cmd, "runtime stage must declare CMD");
    const argv = cmd[1].split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
    assert.deepEqual(argv, ["node", "dist/server.js"]);
    // dist/server.js is exactly the tsc emit of package.json main/start target.
    const srcEntry = pkg.main ?? "src/server.ts";
    const compiledTwin = srcEntry.replace(/^src\//, "dist/").replace(/\.ts$/, ".js");
    assert.equal(argv[1], compiledTwin);
    // PORT: config reads the env var; server listens on config.port, no host
    // literal; the Dockerfile sets ENV PORT and only the default is EXPOSEd.
    assert.match(configSrc, /env\.PORT/);
    assert.match(serverSrc, /app\.listen\(config\.port/);
    assert.ok(!/app\.listen\([\s\S]{0,40}["'](?:localhost|127\.0\.0\.1)["']/.test(serverSrc), "no host assumption in listen");
    assert.match(runtimeStage, /ENV[\s\S]*PORT=8787/);
  });

  it("ledger and cache paths come from env vars for a mounted disk, not from the image", () => {
    assert.match(configSrc, /env\.SPEND_LEDGER_FILE/);
    assert.match(configSrc, /env\.AUDIO_CACHE_DIR/);
    assert.match(nosanaConfigSrc, /env\.NOSANA_SPEND_LEDGER_FILE/);
    assert.match(serverSrc, /env\.NOSANA_JOB_STATE_FILE/);
    // No RUN line creates or seeds a ledger/cache inside the image; /data is
    // only a mount placeholder owned by the non-root user.
    for (const line of runtimeStage.split("\n")) {
      if (/^\s*RUN\s/.test(line)) {
        assert.ok(!/ledger|audio-cache/i.test(line), `runtime RUN must not seed durable state: ${line}`);
      }
    }
    assert.match(runtimeStage, /mkdir -p \/data[\s\S]*chown -R node:node \/data/);
  });

  it("no ENV line bakes a secret-shaped value into the runtime image", () => {
    const envLines = runtimeStage
      .replace(/\\\n/g, " ") // join line continuations first
      .split("\n")
      .filter((l) => /^\s*ENV\s/.test(l))
      .flatMap((l) => l.replace(/^\s*ENV\s+/, "").split(/\s+/).filter(Boolean))
      .map((kv) => kv.split("=")[0]);
    const safe = new Set(["NODE_ENV", "PORT"]);
    for (const name of envLines) {
      assert.ok(safe.has(name), `static check only: ENV ${name} would bake config into the image; it must be runtime-provided`);
    }
  });
});

describe("b7 .dockerignore — static check only", () => {
  const patterns = dockerignore
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  it("blocks every secret, ledger, cache, media and test path from the context", () => {
    const mustBlock = [".env", ".env.*", "spend-ledger-live.json", "node_modules/", "audio-cache/", "test/", "*.log", ".git"];
    for (const p of mustBlock) {
      assert.ok(patterns.includes(p), `.dockerignore must block ${p}`);
    }
    // Personal media shapes (root-level only; audio/** is untouched because
    // a dockerignore wildcard without "/" matches the context root only).
    for (const p of ["*.m4a", "*.mp4", "*.WEBP", "*.png"]) {
      assert.ok(patterns.includes(p), `.dockerignore must block root personal media ${p}`);
    }
    assert.ok(!patterns.some((p) => p.startsWith("!")), "no negation may re-admit an ignored file");
    assert.ok(!patterns.includes("audio"), "audio/ (approved clips) must NOT be blocked");
  });
});

describe("b7 .env.example — static check only (names only, blank values)", () => {
  const assignments = new Map<string, string>();
  for (const l of envExample.split("\n")) {
    const m = l.match(/^([A-Z][A-Z0-9_]+)=(.*)$/);
    if (m) assignments.set(m[1], m[2]);
  }

  it("adds every gate name for GPU, Inworld, MERaLiON and Plaud with a blank value", () => {
    const added = [
      "LIVE_PAID_CALLS",
      "INWORLD_API_KEY",
      "INWORLD_MODEL",
      // B8 retires LIVE_CALL_EST_USD (typed price table) and adds the Plaud
      // MCP binary path gate.
      "PLAUD_MCP_BIN",
      "AUDIO_URL_SECRET",
      "NOSANA_PAID_CALLS",
      "NOSANA_API_KEY",
      "NOSANA_API_BASE",
      "NOSANA_MARKET",
      "NOSANA_JOB_NAME",
      "NOSANA_WORKER_TOKEN",
      "NOSANA_RATE_PER_HOUR_USD",
      "NOSANA_HOLD_USD",
      "NOSANA_FEE_USD",
      "NOSANA_MAX_RUN_MINUTES",
      "NOSANA_SPEND_CAP_USD",
      "NOSANA_SPEND_LEDGER_FILE",
      "NOSANA_JOB_STATE_FILE",
      "MERALION_API_KEY",
      "PLAUD_MCP_TOKENS_FILE",
    ];
    for (const name of added) {
      assert.ok(assignments.has(name), `${name} must be listed`);
      assert.equal(assignments.get(name), "", `${name} must have a BLANK value (names only)`);
    }
    // each block names its gate in the preceding comment
    assert.match(envExample, /Gate: the NPC live path/);
    assert.match(envExample, /Gate: the GPU Hokkien path/);
    assert.match(envExample, /Gate: MERaLiON ASR/);
    assert.match(envExample, /Gate: Plaud live capture/);
    assert.match(envExample, /Gate: B5b signed audio links/);
  });

  it("covers every env name the server itself reads (worker job env excluded)", () => {
    const readNames = new Set<string>();
    for (const srcText of [configSrc, serverSrc, nosanaConfigSrc, read("src/audioRoute.ts")]) {
      for (const m of srcText.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)) readNames.add(m[1]);
      const viaConst = srcText.match(/_ENV = "([A-Z][A-Z0-9_]+)"/);
      if (viaConst) readNames.add(viaConst[1]);
    }
    for (const name of readNames) {
      assert.ok(assignments.has(name), `.env.example is missing a name the server reads: ${name}`);
    }
    assert.ok(readNames.size >= 20, "sanity: the server reads a substantial env surface");
  });

  it("contains no secret-shaped value anywhere (all nonblank values are safe defaults)", () => {
    for (const [name, value] of assignments) {
      if (value === "") continue;
      assert.ok(
        ["PORT", "STUB_STEP_MS", "LIVE_ENABLED"].includes(name) && /^(8787|50|false)$/.test(value),
        `${name} must stay blank or be a known safe default`,
      );
    }
  });
});

describe("b7 health route — static check only", () => {
  it("an unauthenticated, state-free GET /health is registered before the auth gate", () => {
    const healthAt = serverSrc.indexOf('app.get("/health"');
    const authAt = serverSrc.indexOf("const auth =");
    const sessionsAt = serverSrc.indexOf('app.post("/sessions"');
    assert.ok(healthAt >= 0, "GET /health must exist");
    assert.ok(healthAt < authAt && authAt < sessionsAt, "/health must be mounted before auth");
    const handler = serverSrc.slice(healthAt, serverSrc.indexOf("});", healthAt));
    // Static literal body only: no config, store, env or ledger reference.
    assert.match(handler, /res\.json\(\{ ok: true/);
    assert.ok(!/config\.|store|process\.env|env\./.test(handler), "/health must reveal no state");
    // Live behavioural proof already exists (not re-run here):
    // test/http.test.ts "401 on missing or wrong token; /health open and secret-free".
    assert.match(read("test/http.test.ts"), /\/health must not leak the app token/);
  });
});
