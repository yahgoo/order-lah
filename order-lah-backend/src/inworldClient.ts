// B1 LIVE Inworld NPC-text client — WRITTEN BUT UNREACHABLE FROM THE
// PIPELINE. Nothing in src or test constructs or imports this module; the
// single sanctioned code referrer is the bounded live-test SCRIPT
// (scripts/test-live-npc.ts), which npm test never executes against the real
// API (its offline proof injects a fake fetch). All pipeline live paths stay
// refused before any provider runs. This file is the only src file allowed to
// contain a network call, for B2+ approval.
//
// Route (verified in plan §9): OpenAI-compatible chat completions at
// api.inworld.ai/v1/chat/completions. Authorization is "Basic <credential>"
// with the COMPLETE Base64 credential the portal provides — used verbatim,
// never re-encoded. Model id per request. Personas/memory/parsing are ours
// (personas.ts, npcContract.ts) — NOT the retired Character Studio /
// @inworld/runtime.

import { parseNpcContract } from "./npcContract";
import { PERSONA_PROMPTS, npcForScene } from "./personas";
import { gatedLiveCall, PreDispatchError, type SpendStore } from "./spend";
import { StubFailure, type NpcTextProvider } from "./providers";
import type { MemoryEntry } from "./types";

export interface InworldCreds {
  // COMPLETE Base64 credential exactly as the Inworld portal provides it.
  // It goes directly after "Basic " in the Authorization header — the
  // client must NEVER re-encode it (double-encoding fails auth).
  credential: string;
  // Model id sent per request, e.g. the account's chat model.
  model: string;
}

export interface InworldClientOptions {
  creds: InworldCreds;
  spend: SpendStore;
  // Estimated per-call cost in USD. REQUIRED: no default number — the cap
  // amount and per-call estimate are Sum's decisions.
  estimatedCostUsd: number;
  baseUrl?: string;
  maxTokens?: number;
  temperature?: number;
  // Bounded-live-test guards (scripts/test-live-npc.ts):
  // AbortController timeout for the whole request+parse (default 30s).
  timeoutMs?: number;
  // Pre-dispatch payload budget in characters: >= budget throws
  // PreDispatchError BEFORE fetch, so the gate may release (request not sent).
  maxPayloadChars?: number;
  // B8: hard UTF-8 byte bound on the WHOLE request body (the price table
  // counts 1 byte = 1 token for input). Over-bound => PreDispatchError, the
  // reservation is released, nothing is sent, the turn gets a new bound.
  maxRequestBytes?: number;
  // Receives the response's usage object (tokens) when present.
  onUsage?: (usage: Record<string, unknown>) => void;
}

export function makeInworldNpcProvider(opts: InworldClientOptions): NpcTextProvider {
  const base = opts.baseUrl ?? "https://api.inworld.ai";
  return {
    async reply(scene: number, playerText: string, memory: MemoryEntry[]) {
      // Spend gate BEFORE any provider call: reserve → call → settle/release.
      return gatedLiveCall(opts.spend, opts.estimatedCostUsd, "inworld-npc", async () => {
        // Provably pre-dispatch failures only (nothing sent => the gate may
        // release the reservation). Everything after fetch is billable.
        if (!opts.creds.credential || !opts.creds.model) {
          throw new PreDispatchError("creds incomplete — request not sent");
        }
        let url: string;
        try {
          url = new URL("/v1/chat/completions", base).toString();
        } catch {
          throw new PreDispatchError(`invalid base URL "${base}" — request not sent`);
        }
        const speaker = npcForScene(scene);
        const history = memory.slice(-8).flatMap((m) => [
          { role: "user", content: m.playerText },
          { role: "assistant", content: `[${m.emotion}] ${m.english}` },
        ]);
        const body = JSON.stringify({
          model: opts.creds.model,
          messages: [
            { role: "system", content: PERSONA_PROMPTS[speaker] },
            ...history,
            { role: "user", content: playerText },
          ],
          max_tokens: opts.maxTokens ?? 120,
          temperature: opts.temperature ?? 0.7,
        });
        if (opts.maxPayloadChars !== undefined && body.length >= opts.maxPayloadChars) {
          throw new PreDispatchError(
            `request payload ${String(body.length)} chars exceeds budget ${String(opts.maxPayloadChars)} — request not sent`,
          );
        }
        if (opts.maxRequestBytes !== undefined && Buffer.byteLength(body, "utf8") > opts.maxRequestBytes) {
          throw new PreDispatchError(
            `request body ${String(Buffer.byteLength(body, "utf8"))} UTF-8 bytes exceeds the priced bound ${String(opts.maxRequestBytes)} (1 byte = 1 token) — request not sent`,
          );
        }
        // Post-dispatch from here on: any later failure is billable (the gate
        // settles the full estimate).
        const timeoutMs = opts.timeoutMs ?? 30000;
        const ac = new AbortController();
        const timer = setTimeout(() => {
          ac.abort(new Error(`inworld request timed out after ${String(timeoutMs)}ms`));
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
            throw new StubFailure("npc_failed", `NPC provider returned HTTP ${String(res.status)}`);
          }
          const json = (await res.json()) as {
            choices?: { message?: { content?: string } }[];
            usage?: Record<string, unknown>;
          };
          if (opts.onUsage && json.usage) opts.onUsage(json.usage);
          const raw = json.choices?.[0]?.message?.content ?? "";
          const parsed = parseNpcContract(raw);
          return { speaker, english: parsed.english, emotion: parsed.emotion };
        } finally {
          clearTimeout(timer);
        }
      });
    },
  };
}
