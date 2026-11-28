// B1 model output contract: reply text plus one leading [emotion] tag from
// the fixed set. Parsing is our own code (pure, no network — unit-testable).

import { EMOTION_TAGS } from "./personas";
import type { EmotionTag } from "./types";

export function parseNpcContract(raw: string): { english: string; emotion: EmotionTag } {
  const m = /^\s*\[([a-zA-Z-]+)\]\s*/.exec(raw ?? "");
  if (m) {
    const tag = m[1].toLowerCase();
    if ((EMOTION_TAGS as readonly string[]).includes(tag)) {
      return {
        english: (raw.slice(m[0].length).trim() || "(the helper said nothing)"),
        emotion: tag as EmotionTag,
      };
    }
    // Unknown steering tag: keep it out of the spoken text, default emotion.
    return { english: raw.slice(m[0].length).trim(), emotion: "neutral" };
  }
  return { english: (raw ?? "").trim(), emotion: "neutral" };
}
