# Order Lah! — Backend Plan (BACKEND-PLAN.md)

Status: **PLAN ONLY — not approved, nothing implemented.** Written 27 Nov 2026, revised same day per Sum's corrections.
Scope: the live backend behind the existing Expo app. The app, its mock mode, and the mock demo MP4 are untouched. The recorded mock backup video stays separate from the live path and is never presented as live.

Sources of truth: `Order Lah! — Build Plan (PRD v3).md`, PRD v3 PDF, app source (`app/src/types.ts`, `api/client.ts`, `api/mock.ts`, `audio/playback.ts`), existing `backend/` skeleton, and Sum's stated choices (27 Nov) which override earlier defaults. Provider contracts checked against current official docs (URLs in §9).

**Hokkien speech in this project is never native-speaker-validated.** All Hokkien text (seeds and dynamically generated) carries PENDING VALIDATION.

## 0. Contradictions (reported, NOT resolved)

1. **SDK pin**: PRD md says SDK 54 "MUST pin"; the app is SDK 58 and runs in Expo Go 58.0.7. PRD text is stale; app stays 58.
2. **Interpreter default**: PRD says SCRIPTED until Inworld AUP is clarified; Sum's choice makes **dynamic interpretation the live path**, scripted only as labelled STUB/backup. This plan follows Sum's choice; the PRD text disagrees. AUP chain compliance is UNRESOLVED (§3, §9) — not claimed prohibited, not claimed cleared.
3. **TTS failure**: PRD says degrade to `done` with `audioUrl:null`; Sum requires an explicit **partial** status naming the missing audio, never complete. This plan follows Sum. The current app contract (`types.ts` TurnStatus, `client.ts` pollTurn) has no `partial` — an app change set is needed later (separate approval; app untouched now).
4. **MERaLiON formats**: PRD says wav/mp3/ogg, "rejects m4a"; current console lists WAV/MP3/M4A. Send 16 kHz mono WAV regardless.
5. **Nosana latency**: PRD's 8 s TTS adapter vs job-based GPU execution (cold start can exceed 8 s). Cache-first; live Nosana best-effort, never blocks a turn.
6. **Jolly canonical lines**: PRD keeps MERaLiON TTS inputs human-authored via canonical order lines; dynamic NPC interpretation generates new Hokkien text. Scene 1 (Jolly's order) keeps the canonical mapping; scenes 3–4 interpretation is dynamic per Sum's choice.

## 1. Architecture

**Stage-demo host: Render (Sum's account, Hobby workspace, Free web service).** Mac on LAN is a development fallback only.

```
iPhone app (Expo, existing)
   │  Bearer APP_TOKEN, JSON, 1 s poll
   ▼
API — Express + TypeScript on Render Free (reuse backend/ skeleton — recommendation for review, §10)
   ├─ NPC text + English TTS .... Inworld (api.inworld.ai)
   ├─ ASR ....................... MERaLiON (api.meralion.ai)
   ├─ Interpret (live) .......... dynamic English→Hokkien (provider: Inworld Router chat recommended; AUP chain UNRESOLVED)
   ├─ Hokkien TTS ............... Nosana GPU job (api.nosana.com) — flag-gated, cache-first
   ├─ Live capture .............. Plaud MCP child process (credential route on Render UNRESOLVED, §4)
   └─ Durable state ............. Render Postgres Free (sessions, Plaud cursor, spend ledger, audio bytes)
```

Render Free facts (VERIFIED, https://render.com/docs/free): spins down after **15 min** without inbound traffic; spin-up takes **about one minute**; filesystem is **ephemeral** (lost on redeploy/restart/spin-down); **no persistent disks on Free**; 750 instance-hours/month; Free Postgres persists data (1 GB, expires 30 days after creation, 14-day grace then deletion); Free Key Value is **in-memory only** (data lost on restart). Free services may be suspended for uncommonly high service-initiated outbound traffic (external API calls) — a real risk for this API-heavy design; mitigation: keep call volume low, upgrade path exists.

Consequences built into this plan: all durable state (sessions, cursor, spend ledger, generated audio bytes) lives in Postgres, not on disk; pre-warm `/health` before the stage demo so the ~1 min spin-up doesn't eat the app's 60 s poll cap.

## 2. Endpoints and data contracts

Mirror `app/src/api/client.ts` and `app/src/types.ts`, with one required extension (partial):

| Endpoint | Request | Response |
|---|---|---|
| `GET /health` | no auth | `{ok, plaudReady, warnings[]}` |
| `POST /sessions` | Bearer | `{sessionId, scene, createdAt}`; snapshots Plaud cursor; works with `plaudReady:false` |
| `POST /sessions/:id/turns` | `{source:"plaud"}` | `202 {turnId, status:"pending"}` |
| `GET /sessions/:id/turns/:turnId` | Bearer | `{turnId, status, error?, result?, missingAudio?}` |
| `GET /audio/:id` | no auth (unguessable ids) | audio bytes served from Postgres |

- `status`: `pending | asr | npc | interpret | tts | done | partial | error`.
- **`partial`**: terminal status when English or Hokkien audio failed. `missingAudio: ("english"|"hokkien")[]` names exactly which audio is missing. **Never `done` when an audio is missing. Never substitute fake, placeholder or silent audio.** Text/subtitles for the failed line still return with `audioUrl:null`; the app must show what failed (app change set needed — §0.3).
- `source:"mic"` is **parked** — not implemented, not an equal path; only with Sum's explicit approval.
- Error envelope: `{error:{code,message}}`; codes `not_found, asr_failed, npc_failed, interpret_failed, tts_unavailable, plaud_unavailable, timeout`. Wrong/missing Bearer → 401 envelope.
- `result: TurnResult` = `{playerText, playerLanguage:"hokkien", lines: Line[], scene}`; `Line` fields exactly as `app/src/types.ts:17-31`.
- Audio returned as URLs; line order per NPC turn: **[English NPC line (AUDIO 1), kopi boy Hokkien line (AUDIO 2)]**, optional `aside:true` line before (voiced inside the Hokkien clip).

## 3. Language and audio flow (one live turn)

1. **Capture**: Plaud newest-only clip (> per-session cursor, dedupe by id). Transcode to 16 kHz mono WAV if needed (format not documented — handled defensively in code, no probe/re-test step; sync already tested and accepted by Sum).
2. **ASR**: MERaLiON `POST /v1/audio/transcriptions`, JSON `{"audio_url":"data:audio/wav;base64,..."}`, Bearer key; transcript at `choices[0].message.content`. Silence → `"(the helper said nothing)"`.
3. **NPC English text**: Inworld `POST /v1/chat/completions` (persona + goal + per-NPC memory + transcript + actual player input). English, 1–2 short referential sentences, one leading `[steering instruction]` tag → `emotion`. Scene 1 Jolly: classify → order key → canonical Hokkien order line (PRD).
4. **AUDIO 1 — English**: Inworld `POST /tts/v1/voice`, `inworld-tts-2` (steering, deliveryMode BALANCED), **Mortimer = Ah Beng, Sarah = Ah Lian (verified by earlier use on Sum's Inworld account)**. Flash fallback model (no steering). Failure → `partial`, `missingAudio:["english"]`.
5. **Interpret — LIVE default is dynamic**: kopi boy interprets the exact English reply into Hokkien (recommended provider: Inworld Router chat with a translator persona; single credential). Output Hokkien text is **never native-validated** — labelled. `interprets:<speaker>`, `sourceText` = exact English line, `englishSubtitle === sourceText`. Scripted fixed lines exist **only** as explicitly labelled STUB (offline phases) or backup (interpreter failure → `source:"scripted"` + SCRIPTED badge). AUP compliance of this chain: **UNRESOLVED** (below).
6. **AUDIO 2 — Hokkien**: cache hash(text+voice) first (pre-warmed clips). Miss + `HOKKIEN_TTS_ENABLED=true` + per-run approval → Nosana job (§6). Failure or gate closed → `partial`, `missingAudio:["hokkien"]`. No silent/placeholder substitution.
7. **Subtitles** from FINAL spoken text, server-side; `caption` with speaker attribution; app is dumb.
8. **App playback**: sequential English→Hokkien chaining (already verified in mock); null-audio holds `max(2500, len*60)` ms; `aside` holds 0; `playsInSilentMode:true`.

### Inworld AUP assessment (https://inworld.ai/aup/, last updated June 11, 2025)

No clause mentions translation or interpretation. The two relevant clauses, quoted exactly:

> **5. Do not use the Services or Output to train AI or compete with Inworld AI.** This includes:
> - Using any part of our Services or their Output to research and develop products, models, or services that compete with Inworld AI, or otherwise compete with Inworld AI.
> - Using any part of our Services or their Output as input for any machine learning or training of artificial intelligence models.
> - Using any part of our Services or their Output as part of a dataset that may be used for training, fine-tuning, developing, testing, or improving any machine learning or artificial intelligence technology.

> **6. Mandatory AI disclosure.** Always clearly and prominently disclose to users they are interacting with AI rather than a human.

(Developers section 3 also lists: "Failing to ensure that automated systems (e.g., chatbots) disclose to people that they are interacting with AI, unless it's obvious from the context".)

**What clause 5 could mean for the chain** (Inworld English output → interpreter LLM → Hokkien TTS): the chain does no training, fine-tuning, or dataset building, and the game does not compete with Inworld. The open question is sub-bullet 2: whether feeding Output as *inference-time input* to another AI model counts as "input for any machine learning" — the wording is ambiguous between training-only and any model input. **Compliance of the chain: UNRESOLVED.** Not prohibited on the face of the text; not cleared either. Action: obtain written clarification from Inworld (legal@inworld.ai per the AUP's contact) before the live chain runs on stage — a question for Sum (§12), not a risk for Sum to accept in place of checking.

**What clause 6 means for the app UI**: a clear, prominent, always-visible disclosure that the characters are AI (e.g. a persistent "AI characters — you are interacting with AI" line). Current MOCK/SCRIPTED badges are honesty labels about data source, not an AI disclosure. This is an app change set item (separate approval).

## 4. Plaud capture (live source)

Plaud is **the** live capture source. Phone-mic input is parked (not requested; needs explicit approval).

Verified from https://docs.plaud.ai/plaud-mcp-cli/mcp:
- Run `npx -y @plaud-ai/mcp@latest` (stdio MCP child, Node ≥ 20); backend speaks minimal JSON-RPC.
- Tools: `login, logout, get_current_user, list_files, get_file, get_note, get_transcript`; read-only except login/logout.
- `list_files` filters `query, date_from, date_to, page, page_size`; fields `id, name, created_at, start_at, duration (ms), serial_number`.
- `get_file` adds `presigned_url` (audio download, valid 24 h), `source_list`, `note_list`.
- OAuth via browser; tokens at `~/.plaud/tokens-mcp.json`.

Rules: per-session cursor snapshot at `POST /sessions`; newest-only > cursor; dedupe by id; never older clips; `plaud_unavailable` → app shows "record again" (mic fallback text only if mic ever approved). **Sync was already tested and accepted by Sum — no re-test, no probe step.**

**OPEN ITEM — credential route for a hosted backend**: browser OAuth cannot run on Render. Candidate (UNVERIFIED): copy `~/.plaud/tokens-mcp.json` into a Render secret file; headless token refresh behavior unknown (docs mention port-8199 forwarding for remote login). Also: the MCP child dies on spin-down; cursor must live in Postgres. Until resolved, Plaud works only in the Mac dev fallback. This is a decision for Sum (§12).

## 5. Secrets

- Local dev: `backend/.env` (Sum fills; `.env.example` blanks only). Never in chat, never in the app, never in any public file.
- Render: provider keys as service **environment variables**; Plaud token file (if approved) as a **secret file**. Never in the Docker image or public job definitions.
- App holds only `EXPO_PUBLIC_API_BASE_URL` + `EXPO_PUBLIC_APP_TOKEN` (embedded in bundle — demo-grade shared secret, rotatable; not a provider key).
- Nosana: `NOSANA_API_KEY` in the API process only. **Job definitions are pinned to public IPFS — no keys in them.** Nosana vaults are Solana funding accounts (SOL/NOS), not secret stores (verified). Hokkien TTS container should be self-contained (no provider keys inside).

## 6. Nosana Hokkien TTS

Verified (https://learn.nosana.com/api/intro.html, /api/jobs.html): base `https://api.nosana.com`, Bearer `nos_…`; credits balance required; Swagger https://api.nosana.com/api/docs; SDK `@nosana/kit`.
Flow: validate job definition → `ipfs.pin` → `jobs.post({ipfsHash, market, timeout})` (set short timeout; default 3600 s) → `jobs.get(address)` → results/logs via SDK → `jobs.stop(address)` → `{tx, job, delisted, outcome}`; `jobs.extend({address, seconds})`. `Idempotency-Key` header de-duplicates retries. Post response `credits.costUSD` → spend ledger.

**UNVERIFIED/TODO**: Hokkien-capable TTS model + container image (candidates MERaLiON-3 TTS, CosyVoice-family — none confirmed on Nosana); market choice; cold-start time; audio result retrieval; "confidential" job-definition feature.

Gates: `HOKKIEN_TTS_ENABLED=false` default; **per-run explicit approval**; cache-first so stage audio is a cache hit; failure → `partial` (never blocks the turn, never fake audio); stop runaway jobs. Prepaid credits balance is itself a provider-side hard spend cap (§7).

## 7. Security and budget

- **Live off by default**: `LIVE_ENABLED=false`; STUB-labelled responses until Sum approves each live phase. App default stays MOCK.
- Bearer auth except `/health`, `/audio/*` (unguessable ids). 1 concurrent turn/session; ≥3 s between posts; 25 MB body cap; audio duration cap; per-session turn cap.
- **Spend cap — restart-safe on Render Free.** On-disk JSONL is NOT acceptable (ephemeral filesystem + spin-down, verified). Options:
  - **A. Render Postgres Free (recommended)**: durable across restarts/spin-downs; same Render account; Sum creates one Free Postgres instance (1 GB; **expires 30 days after creation**, 14-day grace then deletion — create it close to the event; one Free DB per workspace; no backups). Cost: free. Ledger = one row per paid call; cap check reads the DB.
  - **B. External durable store** (e.g. Upstash Redis free tier or Supabase Free Postgres): durable, free tiers exist, but requires a **new external account** (Sum's action). Cost: free within limits.
  - **C. Provider-side caps**: Nosana prepaid credits = hard cap (fund only the approved amount). Inworld/MERaLiON portal-side spend limits: **UNVERIFIED** — check the portals.
  - Render Key Value Free is **rejected**: in-memory only, data lost on restart (verified).
- **Cap amount: my decision (Sum's).** No default number is set in this plan.
- No secrets in logs; safe error text only.

## 8. Deploy source (Render without GitHub)

Verified (https://render.com/docs/deploy-an-image, https://render.com/docs/cli): Render deploys **prebuilt Docker images** with no Git repo — Dashboard → New → *Existing Image*; `linux/amd64`, compressed ≤ 10 GB; private registries incl. Docker Hub; redeploy via Manual Deploy, deploy-hook webhook, or CLI `render deploys create <id> --image <url>`; `render services create --image` non-interactive.
Route: build image on the Mac → push to a registry → Render pulls. **No git anywhere.** Sum's Render account exists (Hobby); a registry account (default: Docker Hub private repo) is Sum's action when approving deploy. Image contains code only — all keys via env vars/secret files.

## 9. Verified vs unverified (doc URL per row)

| Contract | Status | Source |
|---|---|---|
| Inworld Basic auth; base api.inworld.ai | VERIFIED | https://docs.inworld.ai/portal/authentication.md |
| Inworld TTS `POST /tts/v1/voice`; tts-2 steering/deliveryMode; flash no steering; formats; 2000 chars | VERIFIED | https://docs.inworld.ai/tts/synthesize-speech.md (+ /tts/capabilities/steering.md, generating-audio.md) |
| Inworld chat `POST /v1/chat/completions` | VERIFIED | https://docs.inworld.ai/router/capabilities/text-chat.md |
| Inworld voices `GET /tts/v1/voices` | VERIFIED | https://docs.inworld.ai/api-reference/ttsAPI/texttospeech/list-voices.md |
| Mortimer (Ah Beng) / Sarah (Ah Lian) voice IDs | **VERIFIED by earlier use on Sum's Inworld account** | user account history (not a public doc) |
| Inworld AUP clause 5 & 6 exact text; no translation/interpretation clause; updated June 11 2025 | VERIFIED (text) | https://inworld.ai/aup/ |
| AUP compliance of Inworld-output → interpreter/Hokkien-TTS chain | **UNRESOLVED** | https://inworld.ai/aup/ clause 5 sub-bullet 2 ambiguity; written clarification needed |
| MERaLiON transcriptions endpoint, JSON audio_url, Bearer/X-API-Key, transcript path | VERIFIED | https://studio.meralion.ai/api-console (OpenAPI: https://api.meralion.ai/v1/docs) |
| MERaLiON model enum `MERaLiON/MERaLiON-3-3B-ASR-CTM` | **UNVERIFIED** | confirm from OpenAPI on first approved call |
| Nosana auth/credits; jobs post/get/stop/extend; Idempotency-Key; costUSD | VERIFIED | https://learn.nosana.com/api/intro.html , https://learn.nosana.com/api/jobs.html |
| Nosana vaults = funding accounts (not secrets) | VERIFIED | https://learn.nosana.com/api/vault-management.html |
| Nosana Hokkien model/image, market, cold start, result retrieval | **UNVERIFIED** | — |
| Plaud MCP command, tools, fields, presigned_url 24 h, token file | VERIFIED | https://docs.plaud.ai/plaud-mcp-cli/mcp |
| Plaud device→cloud sync | **VERIFIED by Sum's own test (accepted)** | user test, not a doc |
| Plaud audio codec behind presigned_url | **UNVERIFIED** (handled by defensive transcode; no probe step) | https://docs.plaud.ai/plaud-mcp-cli/mcp (silent on format) |
| Plaud credential route on hosted backend (headless OAuth/refresh) | **UNRESOLVED — open item** | https://docs.plaud.ai/plaud-mcp-cli/mcp (remote-login note only) |
| Render image deploy without Git; amd64/10 GB; hooks; CLI | VERIFIED | https://render.com/docs/deploy-an-image , https://render.com/docs/cli |
| Render Free: 15-min idle spin-down, ~1 min spin-up, ephemeral FS, no disks, 750 h/mo, outbound-traffic suspension risk | VERIFIED | https://render.com/docs/free |
| Render Free Postgres: 1 GB, 30-day expiry + 14-day grace, 1 per workspace, no backups | VERIFIED | https://render.com/docs/free |
| Render Free Key Value: in-memory only, lost on restart | VERIFIED | https://render.com/docs/free |
| Inworld/MERaLiON portal-side spend limits | **UNVERIFIED** | check portals |

## 10. Reuse (recommendation for review — not approved) and critical path

The existing Express/TS skeleton is viable; **no blind rewrite**. Exact disposition:

| File | Disposition |
|---|---|
| `backend/src/server.ts` | **Reuse** Bearer middleware, /health, /audio static, error envelope; **change**: mount new routes, serve audio from Postgres |
| `backend/src/config.ts` | **Reuse** env-parsing pattern; **change**: add `LIVE_ENABLED`, `DATABASE_URL`, dynamic-interpreter default |
| `backend/src/types.ts` | **Reuse** Line/TurnResult; **change**: add `partial` + `missingAudio` (app copy must sync later, separate approval) |
| `backend/.env.example` | **Reuse**; **change**: add new blank keys |
| `backend/package.json` | **Reuse** express 5 + tsx; **change**: add `pg`, `@nosana/kit` when approved |
| New files | `store.ts` (Postgres), `routes/{sessions,turns}.ts`, `pipeline.ts`, `npc/{personas,memory,inworldChat}.ts`, `interpret/{interpreter,backupLines}.ts`, `tts/{inworldTts,nosanaTts,cache}.ts`, `asr/meralion.ts`, `plaud/client.ts`, `spend/cap.ts`, `Dockerfile` |

Also reusable: app contract/client/mock/player (unchanged), 5 M4A clips + 4 stills, `beng-angry-mortimer.m4a` audition evidence. Backup copy `Order Lah-backup-before-sdk58/backend` = reference only. **No Order Lah zip exists on this Mac.** Unrelated backends (ClarityGate, cogniGuard) ignored.

**Critical path to one working end-to-end live turn** (each live step needs keys + written approval):
1. B0 offline: skeleton + STUB pipeline + Postgres store + cap (no keys, no network).
2. Resolve Plaud-on-Render credential route (§4 open item) — or develop against Mac fallback meanwhile.
3. Inworld NPC text + English TTS (Mortimer/Sarah) → MERaLiON ASR on a Plaud clip.
4. Dynamic interpret → Hokkien TTS (cache-first; Nosana live only per-run approval).
5. Partial-status handling + app change set (separate approval) → one clean live turn on Render.

## 11. Phases (offline-first; STUB labelled; live only after separate written approval; no time estimates)

- **B0 — skeleton + STUB pipeline** (offline): routes, Postgres store, STUB providers, cap table, LIVE_ENABLED gate. Accept: curl scripts pass offline — 202→poll→done/partial/error envelopes, 401, STUB badges, zero network calls; cap survives process restart (local Postgres or test DB).
- **B1 — Inworld NPC text** (key + approval): personas, memory, emotion parse, Jolly classifier. Accept: `test-npc.ts` — "kopi kosong"/silence/rude → 3 different referential replies with emotion tags; growing memory in logs.
- **B2 — English TTS + cache** (approval): Mortimer/Sarah; hash cache in Postgres. Accept: scene 3/4 English audio generated; cache hit on repeat; induced failure → `partial` + `missingAudio:["english"]`, never done, never fake audio.
- **B3 — ASR + Plaud on Render** (approval + credential route resolved): newest-only, dedupe, cursor in Postgres. Accept: one new recording picked up exactly once; older never read; `plaud_unavailable` path correct; spin-down/restart preserves cursor. (No sync re-test — already accepted.)
- **B4 — dynamic interpret + Hokkien TTS** (approval; AUP clarification status reported): live interpret default; SCRIPTED backup labelled. Accept: Hokkien line interprets exact English (`sourceText` match, subtitle === sourceText); induced TTS failure → `partial` + `missingAudio:["hokkien"]`; PENDING VALIDATION label present.
- **B5 — Nosana live synthesis** (per-run approval): model/image chosen, pre-warm. Accept: one approved run → Hokkien audio; costUSD in ledger; stop works; cache hit thereafter.
- **B6 — hardening + deploy**: error injection, 3 consecutive clean 60–90 s runs on Render Free (incl. spin-up pre-warm), RUNBOOK; app change set for partial + AI disclosure (separate approval). Accept: restart-safe cap proven across a Render spin-down; no secrets in any file; no `.git`.

## 12. Open questions (real decisions for Sum; recommended defaults)

1. **Spend cap amount** — *amount: my decision (Sum's).* No number is set here. Recommend deciding before B1; mechanism default = option A below.
2. **Spend cap store**: A) Render Postgres Free (recommended — same account, durable, free; mind 30-day expiry), B) external free store (new account), C) provider-side only (Nosana credits; Inworld/MERaLiON limits unverified). Recommend **A + Nosana credits as second hard stop**.
3. **Plaud credential route on Render**: approve attempting the token-file-as-secret-file route (recommended first attempt; refresh behavior unverified), with Mac fallback if it fails?
4. **AUP chain clarification**: approve sending a written question to Inworld (legal@inworld.ai) quoting clause 5 sub-bullet 2 about inference-time use of Output? Chain stays UNRESOLVED until answered. Recommended: yes, before stage use.
5. **App change set** (partial status display + persistent AI-disclosure line per AUP clause 6): approve as a separate later task? Recommended: yes.
6. **Nosana Hokkien model research** (read-only, no paid runs): approve researching MERaLiON-3 TTS / CosyVoice container options? Recommended: yes.
7. **Registry for Render deploy**: Docker Hub private repo (recommended; Sum creates when approving B6)?

---
**STOP: awaiting written approval before any implementation.**