// B2 LIVE English-TTS client — constructed ONLY by the gated server.ts live
// set (B7): the hygiene static check allows exactly one static-import
// referrer, and only behind the default-closed LIVE_NPC + LIVE_PAID_CALLS
// gates. With either gate closed nothing constructs or calls this client, so
// this build still ships zero live TTS calls by default. Every provider
// attempt passes through the B1 spend gate exactly once.
//
// Route (plan §3.4): POST https://api.inworld.ai/tts/v1/voice, model
// inworld-tts-2 with deliveryMode BALANCED; Authorization is
// "Basic <credential>" with the COMPLETE Base64 credential used verbatim,
// never re-encoded. The 2000-char text limit is enforced in ttsFlow BEFORE
// any provider call (no reservation is ever made for over-limit text).

import { cacheAudioKey } from "./audioCache";
import { sniffAudioContentType } from "./audioRoute";
import type { AudioUrlSigner } from "./audioRoute";
import { gatedLiveCall, PreDispatchError, type SpendStore } from "./spend";
import { StubFailure, type EnglishTtsProvider } from "./providers";
import {
  ENGLISH_TTS_DELIVERY_MODE,
  ENGLISH_TTS_MODEL,
  resolveEnglishVoice,
  synthesizeEnglishTts,
} from "./ttsFlow";
import type { AudioCache } from "./audioCache";

export interface InworldTtsCreds {
  // COMPLETE Base64 credential exactly as the Inworld portal provides it —
  // goes directly after "Basic ", NEVER re-encoded here.
  credential: string;
}

export interface InworldTtsClientOptions {
  creds: InworldTtsCreds;
  spend: SpendStore;
  // Estimated per-call cost in USD. REQUIRED: no default — Sum's decision.
  estimatedCostUsd: number;
  // Flash fallback model id. UNSET by default: unset blocks any live
  // fallback attempt (ttsFlow reports UNVERIFIED pending docs). Offline
  // tests inject a fake id.
  fallbackModelId?: string;
  // Optional cache: read before the gate (a hit is zero provider calls),
  // written under the "live" namespace after success. Stub bytes can never
  // answer a live read — the namespace is checked on read.
  cache?: AudioCache;
  // B7: explicit English voice id from config (INWORLD_TTS_VOICE_ID). When
  // set it overrides the verified map for every speaker; empty/absent keeps
  // the map (jolly->Jason, ahbeng->Mortimer, ahlian->Sarah) and unmapped
  // speakers (kopi boy) still refuse.
  voiceIdOverride?: string;
  // B7: the signed-link issuer (src/audioRoute.ts). When configured, the
  // accepted live bytes are handed to the phone as a short-lived signed
  // /audio/<key> link — the same machinery as rehearsal. Unset issues nothing
  // and the result stays audioUrl:null (never a fake link).
  signer?: AudioUrlSigner;
  // B8: the price-table dispatch bound (TTS_CHAR_BOUND, 300 chars). Enforced
  // in ttsFlow BEFORE any provider call; the reservation already covers this
  // worst-case bound, so over-bound text is refused, never split-charged.
  maxTextChars?: number;
  baseUrl?: string;
  timeoutMs?: number;
}

export function makeInworldTtsProvider(opts: InworldTtsClientOptions): EnglishTtsProvider {
  const base = opts.baseUrl ?? "https://api.inworld.ai";
  return {
    async synth(speaker, text, emotion) {
      const voiceId = resolveEnglishVoice(speaker, opts.voiceIdOverride); // unmapped speaker without an override: config error, never a silent default
      const key = cacheAudioKey(text, voiceId, ENGLISH_TTS_MODEL);
      if (opts.cache) {
        const hit = await opts.cache.get(key, "live");
        // A cache hit is zero provider calls; with a signer the stored live
        // bytes are served through the same signed link as a fresh synthesis.
        if (hit !== null) return { audioUrl: opts.signer ? opts.signer.sign(key) : null };
      }
      const result = await synthesizeEnglishTts({
        speaker,
        text,
        emotion,
        fallbackModelId: opts.fallbackModelId,
        voiceIdOverride: opts.voiceIdOverride,
        charLimit: opts.maxTextChars, // B8: 300-char priced bound, checked before dispatch
        transport: (req) =>
          gatedLiveCall(opts.spend, opts.estimatedCostUsd, `inworld-tts:${req.model}`, async () => {
            if (!opts.creds.credential) {
              throw new PreDispatchError("tts creds incomplete — request not sent");
            }
            let url: string;
            try {
              url = new URL("/tts/v1/voice", base).toString();
            } catch {
              throw new PreDispatchError(`invalid base URL "${base}" — request not sent`);
            }
            const body = JSON.stringify({
              // 28 Nov 2026 docs: modelId/voiceId are the field names; the
              // inworld-tts-2 delivery mode is BALANCED; MP3 encoding. The
              // flash fallback carries neither deliveryMode nor a prefix.
              modelId: req.model,
              text: req.spokenText,
              voiceId: req.voiceId,
              audioConfig: { audioEncoding: "MP3" },
              ...(req.model === ENGLISH_TTS_MODEL ? { deliveryMode: ENGLISH_TTS_DELIVERY_MODE } : {}),
            });
            const timeoutMs = opts.timeoutMs ?? 30000;
            const ac = new AbortController();
            const timer = setTimeout(() => {
              ac.abort(new Error(`inworld tts request timed out after ${String(timeoutMs)}ms`));
            }, timeoutMs);
            try {
              const res = await fetch(url, {
                method: "POST",
                headers: {
                  Authorization: `Basic ${opts.creds.credential}`,
                  "Content-Type": "application/json",
                },
                body,
                signal: ac.signal,
              });
              if (!res.ok) {
                throw new StubFailure("tts_unavailable", `TTS provider returned HTTP ${String(res.status)}`);
              }
              const contentType = res.headers.get("content-type") ?? "";
              if (contentType.includes("json")) {
                // 28 Nov 2026 docs: a 200 carries audioContent (base64 MP3).
                // Any other shape fails closed — no fake bytes, no retry.
                const json = (await res.json()) as Record<string, unknown>;
                const b64 = json.audioContent;
                if (typeof b64 !== "string" || b64 === "") {
                  throw new StubFailure(
                    "tts_unavailable",
                    "TTS 200 JSON carries no audioContent string — failing closed, no fake bytes",
                  );
                }
                const bytes = new Uint8Array(Buffer.from(b64, "base64"));
                if (bytes.byteLength === 0) {
                  throw new StubFailure("tts_unavailable", "TTS audioContent decoded to zero bytes — failing closed");
                }
                return bytes;
              }
              if (!contentType.startsWith("audio")) {
                throw new StubFailure(
                  "tts_unavailable",
                  "TTS response is neither JSON nor an audio content type — failing closed",
                );
              }
              const raw = new Uint8Array(await res.arrayBuffer());
              if (raw.byteLength === 0 || sniffAudioContentType(raw) === null) {
                throw new StubFailure("tts_unavailable", "TTS raw audio bytes are empty or unrecognized — failing closed");
              }
              return raw;
            } finally {
              clearTimeout(timer);
            }
          }),
      });
      if (opts.cache) await opts.cache.put(key, result.audio, "live");
      // B7: with a configured signer the bytes are served as a short-lived
      // signed link (src/audioRoute.ts machinery). No signer => no link, and
      // nothing is claimed as served.
      return { audioUrl: opts.signer ? opts.signer.sign(key) : null };
    },
  };
}
