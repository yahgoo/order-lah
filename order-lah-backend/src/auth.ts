import { createHash, timingSafeEqual } from "crypto";

// Constant-time compare: hash both sides first so length differences do not
// leak and timingSafeEqual never sees mismatched lengths.
export function tokenMatches(presented: string, expected: string): boolean {
  if (!expected) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function bearerToken(header: string | undefined): string {
  if (!header) return "";
  const m = /^Bearer (.+)$/.exec(header);
  return m ? m[1] : "";
}
