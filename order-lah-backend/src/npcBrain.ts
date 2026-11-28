// B1 offline NPC brain — our own deterministic persona logic (the STUB
// answer). The live path would ask the (unreachable) Inworld client instead.
// Personas remember via the session memory entries appended each turn.

import { classifyPlayerInput, isApology, isExcuse } from "./classify";
import { APPROVED_STUB_LINES } from "./fixtures";
import { npcForScene } from "./personas";
import type { MemoryEntry, NpcReply, PlayerClassification } from "./types";

export function npcReply(scene: number, playerText: string, memory: MemoryEntry[]): NpcReply {
  const speaker = npcForScene(scene);
  const cls = classifyPlayerInput(playerText);
  if (scene === 3) return { speaker, ...bengReply(cls, playerText, memory) };
  if (scene === 4) return { speaker, ...lianReply(cls, memory) };
  return { speaker, ...jollyReply(cls, memory) };
}

function jollyReply(
  cls: PlayerClassification,
  memory: MemoryEntry[],
): { english: string; emotion: NpcReply["emotion"] } {
  const priorMatches = memory.filter((m) => m.scene === 1 && m.classification === "match").length;
  switch (cls) {
    case "match":
      return {
        english: priorMatches > 0
          ? "Correct again, my kopi kosong! You really remember now, steady."
          : "Correct! One kopi kosong, black, no sugar. That is all I want.",
        emotion: "pleased",
      };
    case "silence":
      return {
        english: `Hello? I said it already: ${APPROVED_STUB_LINES.jollyOrder} No rush, I am still waiting.`,
        emotion: "neutral",
      };
    case "rude":
      return {
        english: `Aiyo, why so sharp with me? I only came nicely and said: ${APPROVED_STUB_LINES.jollyOrder}`,
        emotion: "angry",
      };
    default:
      return {
        english: `Hmm, that is not what I ordered. Listen once more: ${APPROVED_STUB_LINES.jollyOrder}`,
        emotion: "neutral",
      };
  }
}

function bengReply(
  cls: PlayerClassification,
  playerText: string,
  memory: MemoryEntry[],
): { english: string; emotion: NpcReply["emotion"] } {
  const priorMistakes = memory.filter(
    (m) => m.scene === 3 && (m.classification === "other" || m.classification === "rude"),
  ).length;
  if (cls === "match") {
    return { english: "Finally — one kopi kosong, correct. See, you can concentrate!", emotion: "pleased" };
  }
  if (isApology(playerText)) {
    return { english: "Okay okay, apology accepted. Next time you focus only, then no problem.", emotion: "pleased" };
  }
  if (cls === "rude") {
    return { english: "You talk like that to your own kopitiam? I the customer here, remember?", emotion: "angry" };
  }
  if (isExcuse(playerText)) {
    return { english: "Cannot always have excuse ah. Busy busy, late late — my cup still empty.", emotion: "angry" };
  }
  if (priorMistakes >= 1) {
    // Same mistake twice: the approved fixed line, verbatim, never reworded.
    return { english: APPROVED_STUB_LINES.bengEmptyCup, emotion: "angry" };
  }
  return { english: "Aiyo, wrong cup again. One kopi kosong — cannot even read the label?", emotion: "angry" };
}

function lianReply(
  cls: PlayerClassification,
  memory: MemoryEntry[],
): { english: string; emotion: NpcReply["emotion"] } {
  if (cls === "silence") {
    return { english: "(the helper said nothing)", emotion: "neutral" };
  }
  const herTurns = memory.filter((m) => m.scene === 4).length;
  if (cls === "rude") {
    // Her signature sarcasm about the service: approved fixed line, verbatim.
    return { english: APPROVED_STUB_LINES.lianInvisible, emotion: "sarcastic" };
  }
  if (cls === "match") {
    return { english: "Oh, a correct order today. Should I be impressed, or just worried?", emotion: "sarcastic" };
  }
  if (herTurns % 2 === 1) {
    // She only interjects occasionally.
    return { english: "(Lian chooses not to comment this time.)", emotion: "neutral" };
  }
  return { english: `Another one wrong. ${APPROVED_STUB_LINES.lianInvisible}`, emotion: "sarcastic" };
}
