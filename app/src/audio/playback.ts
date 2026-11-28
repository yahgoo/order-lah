import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from "expo-audio";
import type { Line } from "../types";
// BEGIN TEMP record-driver logging (delete after recording)
import { fireDemoEvent } from "./demoTempBus";
// END TEMP record-driver logging

// Sequential line playback, fully separate from scene logic.
// Lines without audioUrl hold their subtitle for a readable duration.

let generation = 0;
let activePlayer: AudioPlayer | null = null;

// Prerecorded Hokkien clips bundled in the app. audioUrl strings that match a
// key here resolve to the local asset; anything else is treated as a URL.
const CLIPS: Record<string, number> = {
  // BEGIN opening-prelude (mock-only, removable — see OpeningPrelude.tsx)
  "opening-ai-ai-simi.m4a": require("../../assets/audio/opening-ai-ai-simi.m4a"),
  // END opening-prelude
  "scene1-jolly-order.m4a": require("../../assets/audio/scene1-jolly-order.m4a"),
  "jolly-order-v3.m4a": require("../../assets/audio/jolly-order-v3.m4a"),
  "jolly-wheres-my-kopi-v3.m4a": require("../../assets/audio/jolly-wheres-my-kopi-v3.m4a"),
  "scene3-beng-english.m4a": require("../../assets/audio/scene3-beng-english.m4a"),
  "scene3-kopiboy-beng.m4a": require("../../assets/audio/scene3-kopiboy-beng.m4a"),
  "scene4-lian-english.m4a": require("../../assets/audio/scene4-lian-english.m4a"),
  "scene4-kopiboy-lian.m4a": require("../../assets/audio/scene4-kopiboy-lian.m4a"),
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function initPlayback() {
  // The iPhone silent switch must not mute the stage demo.
  await setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false });
}

export async function playLines(
  lines: Line[],
  handlers: { onLineStart?: (index: number) => void; onDone?: () => void },
  // Rehearsal/live diagnostics only: when present, a remote clip that never
  // loads or a player that throws reports ONE short reason (no URLs, no
  // secrets). Omitted on the mock path — mock behavior is unchanged.
  onError?: (reason: string) => void,
) {
  const gen = ++generation;
  // BEGIN TEMP record-driver logging (delete after recording)
  const seq = gen;
  fireDemoEvent("seq-start", { seq, lineCount: lines.length });
  // END TEMP record-driver logging
  for (let i = 0; i < lines.length; i++) {
    if (gen !== generation) return;
    handlers.onLineStart?.(i);
    const line = lines[i];
    if (line.audioUrl) {
      await playUrl(line.audioUrl, gen, onError);
    } else if (!line.aside) {
      // The aside is voiced inside the following Hokkien clip: no silent hold.
      await sleep(Math.max(2500, line.text.length * 60));
    }
  }
  if (gen === generation) {
    // BEGIN TEMP record-driver logging (delete after recording)
    fireDemoEvent("seq-done", { seq });
    // END TEMP record-driver logging
    handlers.onDone?.();
  }
}

async function playUrl(url: string, gen: number, onError?: (reason: string) => void) {
  let player: AudioPlayer | null = null;
  try {
    player = createAudioPlayer(CLIPS[url] ?? url);
    activePlayer = player;
    player.play();
    const startedAt = Date.now();
    for (;;) {
      if (gen !== generation) break;
      const s = player.currentStatus;
      if (s.didJustFinish) break;
      if (s.duration > 0 && s.currentTime >= s.duration - 0.05) break;
      // Remote clip that never even produced media: fail fast (8 s) instead
      // of silently burning the full 30 s cap, and say why (only when the
      // caller asked for a reason — the mock path is untouched).
      if (onError && Date.now() - startedAt > 8_000 && !(s.duration > 0 || s.playing || s.currentTime > 0)) {
        onError("clip did not load");
        break;
      }
      if (Date.now() - startedAt > 30_000) break;
      await sleep(200);
    }
  } catch {
    // Playback failure must not crash the scene: it stays readable. With a
    // diagnostic caller (rehearsal/live) the reason is surfaced — never the
    // URL, whose query carries the link signature.
    onError?.("player error");
    await sleep(3000);
  }
  if (player) {
    try {
      player.remove();
    } catch {}
  }
  if (activePlayer === player) activePlayer = null;
  // BEGIN TEMP record-driver logging (delete after recording)
  fireDemoEvent("clip-end", { url, wall: Date.now() });
  // END TEMP record-driver logging
}

export function stopPlayback() {
  generation++;
  if (activePlayer) {
    try {
      activePlayer.pause();
      activePlayer.remove();
    } catch {}
    activePlayer = null;
  }
}

// BEGIN opening-prelude (mock-only, removable): plays ONE bundled clip
// through the same player/asset machinery as scene lines. stopPlayback()
// cancels it via the shared generation counter.
export async function playClip(url: string): Promise<void> {
  await playUrl(url, ++generation);
}
// END opening-prelude
