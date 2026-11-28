// B1 Jolly classifier — rule-based offline implementation. Given the player's
// English input, decide whether it matches Jolly's current order
// (scene 1: kopi kosong). The result feeds Jolly's reply selection.

import type { PlayerClassification } from "./types";

export function classifyPlayerInput(text: string): PlayerClassification {
  const t = (text ?? "").toLowerCase().trim();
  if (!t || t.includes("said nothing") || t.includes("(silence")) return "silence";
  // The order key for scene 1: kopi kosong and nothing contradicting it.
  if (/kopi\s+kosong/.test(t) && !/sugar|extra|milo|teh|peng|latte|cappuccino/.test(t)) {
    return "match";
  }
  if (/(stupid|idiot|dumb|useless|shut up|worst|suck|angry|mal|jialat|trash|clumsy)/.test(t)) {
    return "rude";
  }
  return "other";
}

export function isApology(text: string): boolean {
  return /(sorry|apolog|my fault|won't happen again|pai seh)/i.test(text ?? "");
}

export function isExcuse(text: string): boolean {
  const t = text ?? "";
  return !isApology(t) && /\b(but|because|busy|late|traffic|rained?|queue|forgot|didn't mean|wasn't me)\b/i.test(t);
}
