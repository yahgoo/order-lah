# Order Lah — B0 Backend (STUB ONLY)

Implements **B0 of BACKEND-PLAN.md** in isolation. Nothing here talks to any
provider: no network, no keys, no database, no git. `backend/` and the Expo app
are untouched; this folder copied (not edited) the skeleton's patterns.

## Run

```bash
npm install
APP_TOKEN=$(openssl rand -hex 16) npm run dev   # refuses to start without APP_TOKEN
curl -s localhost:8787/health                    # {"ok":true,"mode":"stub",...}
```

Routes (plan §2): `GET /health`, `POST /sessions`, `POST /sessions/:id/turns`
(202, `source:"plaud"` only — mic parked), `GET /sessions/:id/turns/:turnId`,
`GET /audio/:id` (labelled stub fixtures only; B0 serves none → 404).
Statuses: `pending | asr | npc | interpret | tts | done | partial | error`.
Errors: `{error:{code,message}}` envelope.

## Test

```bash
npm test          # node --test --import tsx  (offline; localhost HTTP only)
npm run typecheck
```

## What B0 does

- Full HTTP surface with Bearer `APP_TOKEN` auth (constant-time compare, fail
  closed: server refuses to start without the token).
- STUB pipeline behind provider interfaces (capture, ASR, NPC text, English
  TTS, interpreter, Hokkien TTS) with fault injection for tests.
- Every result is labelled: `stub:true` top-level, `source:"stub"` lines,
  `mode:"stub"` on `/health`. A stub never reads as live.
- **No fake audio, ever**: stub turns return `audioUrl:null`; any missing audio
  is terminal `partial` with `missingAudio:["english"|"hokkien"]`, never `done`.
- No Hokkien lines: all Hokkien text is `[HOKKIEN-PLACEHOLDER] (PENDING VALIDATION)`.
- `LIVE_ENABLED` defaults false; in B0 **any** live path returns
  `live_refused` without calling a provider.
- Spend store interface + in-memory fake: atomic `reserve/settle/release`,
  cap unset by default; no cap or store error ⇒ every live path fails closed.

## What B1 added (offline only — still ZERO live calls)

- **NPC text personas + brain** (`personas.ts`, `npcBrain.ts`, `classify.ts`):
  our own prompts, memory and emotion parsing — not a hosted character
  service. Jolly tracks his kopi kosong order and whether you got it right;
  Beng reacts differently to apology / excuse / same mistake twice; Lian is
  sarcastic about your actual reply and only interjects occasionally. Only
  the scene's NPC answers per turn.
- **Emotion contract** (`npcContract.ts`): structured replies — text plus
  one tag from `neutral | angry | sarcastic | pleased`; unknown/missing tags
  fall back to `neutral`. Stubs return fixed tags.
- **Session memory**: per-session entries appended every spoken turn,
  visible in server logs (`[memory] ...`) and asserted by tests.
- **Approved fixed lines verbatim** (`fixtures.ts APPROVED_STUB_LINES`) —
  never reworded.
- **Inworld live client** (`inworldClient.ts`): written to the verified
  chat-completions route (Basic key, model id per request) but
  **unreachable** — nothing imports it, the pipeline still refuses all live
  paths, and hygiene tests enforce both.
- **Spend gate wired** (`spend.ts gatedLiveCall`): reserve BEFORE the
  provider call, settle on success, release only on a provably pre-dispatch
  failure (explicit `PreDispatchError`, request never sent), refuse closed on
  unset cap / cap reached / invalid estimate / store error.
  Ambiguous or post-dispatch provider failures (timeout, dropped connection,
  non-2xx, parse error) are counted as spent in full and reconciled manually —
  never auto-released. If settle itself fails, the reservation stays pending,
  keeps counting against the cap, and a `SpendAccountingError` names its id.
- **Durable local ledger** (`fileSpend.ts`): JSON file, atomic write
  (temp + rename), survives process restart. **This is local-only
  durability, not hosted spend safety** — Render Free's filesystem is
  ephemeral; the hosted store is the Postgres path (gated). Missing,
  unwritable or corrupt ledger ⇒ every live path fails closed.

## What B2 added (offline only — still ZERO live calls)

English TTS plus an audio cache, stubs only:

- `src/ttsFlow.ts` — pure offline TTS flow: verified voice map
  (Mortimer = Ah Beng, Sarah = Ah Lian; ANY other speaker id is an explicit
  `TtsConfigError`, never a silent default), the documented 2000-char text
  limit enforced BEFORE any provider call, and primary (`inworld-tts-2` +
  `deliveryMode: BALANCED` + emotion steering) → flash fallback selection.
  The fallback model id is **UNSET by design** (`TTS_FALLBACK_MODEL`), which
  blocks any live fallback call; offline tests inject a fake id. Exactly one
  primary attempt, at most one fallback, never more.
- `src/audioCache.ts` — `AudioCache` interface shaped for the plan's future
  Postgres audio store, key = sha256(text+voiceId+modelId), entries carrying
  a namespace (`"stub"`/`"live"`) **checked on read** — stub bytes can never
  answer a live read and vice versa. `FileAudioCache` is a TEMPORARY
  local-only adapter (atomic temp+rename writes, survives restart, corrupt
  entry = miss, non-hex key = explicit throw); an unwritable cache directory
  fails closed with an explicit report (the server refuses to start).
  A cache hit costs zero provider work.
- Stub English TTS now caches clearly labelled fixture bytes
  (`stub:true voice=mortimer|sarah … PENDING VALIDATION`) under the stub
  namespace; served `audioUrl` stays `null` — never fake served audio.
- Failure contract unchanged: any English audio failure (fault, both models
  failing, broken cache) → terminal `partial` with
  `missingAudio: ["english"]`, never `done`, text/subtitles still returned.
- Live stays refused: even with `LIVE_ENABLED=true`, a key present, or a
  spend cap set, every live path returns `live_refused` before any provider
  runs. `src/inworldTtsClient.ts` is written but has **no referrer anywhere**
  (hygiene-enforced, unlike the NPC client's one bounded script) — nothing
  may call the TTS client yet. Spend-gate accounting (B1 conservative
  settlement: reserve first, release only provably pre-dispatch, settle the
  full estimate on ambiguity, pending on settlement failure, no retries)
  applies per attempt and is unchanged.

## UNVERIFIED until a separately approved live test

Real model access (Inworld auth/rate limits), variable NPC replies (vs the
deterministic stub brain), persona quality, live memory behavior. All are
stub-proven offline only. The file ledger is local-only durability.
B2 adds: English voice quality (Mortimer/Sarah), the flash fallback model id
(config unset, pending docs confirmation), live TTS latency, and the actual
audio response format — all UNVERIFIED; the file audio cache is a temporary
local-only adapter pending the Postgres audio store (separate approval).
**B1 live acceptance is still open** (the bounded NPC run last returned
HTTP 401 pending credential correction on Sum's side; the ledger's
conservative `spent=0.01` stands until reconciled manually).

## scripts/test-live-npc.ts — bounded live NPC test (written, NOT yet approved to run)

Smallest real proof: exactly ONE Ah Beng reply, max_tokens 150, 30s abort
timeout, payload < 8,000 chars checked pre-dispatch, no retry, no fallback.
npm test only ever fake-tests it (an injected fetch — zero real network), and
running it against the real API needs Sum's approval. Required
env (all fail-closed; the key value is never printed or written):

- `RUN_LIVE_NPC=YES` — exact value; anything else = dry exit before anything
  is constructed. **npm test never sets this** (hygiene-enforced).
- `INWORLD_API_KEY` — the COMPLETE Base64 credential exactly as the Inworld
  portal provides it (used verbatim after `Basic `; never re-encoded, never a
  raw `keyId:secret` pair). Keep it in a private file like
  `~/.order-lah-inworld.env` (mode 600) sourced in a Bash subprocess — real
  secrets never go in `.env.example`.
- `INWORLD_MODEL` — model id per request, no default.
- `SPEND_CAP_USD` — required, no default (Sum's decision).
- `LIVE_CALL_EST_USD` — per-call cost estimate, no default.
- `SPEND_LEDGER_FILE` — durable local ledger path.

Future approved run: `RUN_LIVE_NPC=YES npx tsx scripts/test-live-npc.ts`.
Any request/parse failure prints the ledger state (spent/pending/headroom)
and exits non-zero; the gate's conservative accounting applies unchanged.

## NOT proven in B0

**Restart-safety of the spend cap is NOT proven** — the store is an in-memory
fake; totals reset on process restart. `schema.sql` defines the real Postgres
store but is not run and no database is installed.

## LIVE GATES — each needs Sum's separate written approval

1. Provider keys (Inworld, MERaLiON, Nosana, Plaud).
2. Spend cap **amount — Sum's decision** (nothing is set here).
3. Plaud hosted credential route for Render — **unresolved**.
4. Inworld AUP clause 5 clarification for the Inworld-output → interpreter/TTS
   chain — **unresolved** (written question to Inworld pending).
5. Postgres store (run `schema.sql`, install `pg`).
6. Nosana Hokkien TTS — startup/latency behavior **unresolved**.
7. Render deploy + container registry account.
8. App change set: display `partial` + persistent AI disclosure (AUP clause 6).
9. Native-speaker validation of the Hokkien seed tokens and all Hokkien output.

Until gate approvals exist, `backend/` + the Expo app's mock mode remain the
demo path, and the mock backup video stays clearly separate from any live run.
