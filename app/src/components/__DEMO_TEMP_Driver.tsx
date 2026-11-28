// BEGIN TEMP record-driver (default-off: only mounts when
// EXPO_PUBLIC_DEMO_DRIVER=1 is set in Metro's environment). Renders nothing,
// changes no game logic — it presses the same controls the demo uses, in the
// approved order, and logs wall-clock events for the video mux. DELETE after
// recording.
import React, { useEffect, useRef } from "react";
import { View } from "react-native";
import type { useGame } from "../state/game";
import { onDemoEvent } from "../audio/demoTempBus";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function DemoDriver({
  game,
  preludeDone,
  onFlash,
}: {
  game: ReturnType<typeof useGame>;
  preludeDone: boolean;
  onFlash: (on: boolean) => void;
}) {
  // game.startTurn closes over the render's sceneIndex — always call the
  // freshest instance via ref.
  const gameRef = useRef(game);
  gameRef.current = game;
  const ranRef = useRef(false);

  useEffect(() => {
    if (!preludeDone || ranRef.current) return;
    ranRef.current = true;
    let cancelled = false;
    const events: { name: string; at: number; data?: any }[] = [];
    const off = onDemoEvent((name, data) =>
      events.push({ name, at: Date.now(), data }),
    );
    const ev = (name: string, data?: unknown) =>
      console.log(`DEMOEV ${JSON.stringify({ name, wall: Date.now(), data })}`);
    // Blue absolute-band flash = anchor detectable in the recorded video.
    // The hide timer is scheduled AFTER the awaited sleep, so the on-state
    // is committed and visible for a full window.
    const flashNow = async (label: string, ms = 1500) => {
      ev("flash", label);
      onFlash(true);
      await sleep(ms);
      onFlash(false);
    };
    const waitSeqDone = (maxMs: number) =>
      new Promise<boolean>((resolve) => {
        const started = Date.now();
        let target = -1;
        const poll = setInterval(() => {
          if (cancelled) return clearInterval(poll), resolve(false);
          for (const e of events) {
            if (e.name === "seq-start") target = e.data?.seq ?? -1;
          }
          if (target >= 0 && events.some((e) => e.name === "seq-done" && e.data?.seq === target)) {
            clearInterval(poll);
            resolve(true);
          } else if (Date.now() - started > maxMs) {
            clearInterval(poll);
            resolve(false);
          }
        }, 150);
      });
    (async () => {
      ev("driver-start");
      await flashNow("start", 4000);
      await sleep(300);
      const g = () => gameRef.current;
      for (let pass = 1; pass <= 2; pass++) {
        if (pass === 2) {
          ev("restart");
          g().restart();
          await sleep(1500);
        }
        for (let scene = 1; scene <= 4; scene++) {
          if (cancelled) return;
          if (scene > 1) {
            ev("nav", { scene, pass });
            g().next();
            await sleep(1200);
          }
          await flashNow(`turn-${scene}-${pass}`);
          ev("turn", { scene, pass });
          g().startTurn("plaud");
          await sleep(400);
          const ok = await waitSeqDone(30000);
          ev("scene-played", { scene, pass, ok });
          await sleep(1200);
        }
      }
      ev("flow-finish");
      await flashNow("finish", 4000);
      off();
    })();
    return () => {
      cancelled = true;
      off();
    };
  }, [preludeDone]);

  return null;
}

// Thin absolute-band anchor: plain View, no Modal, no extra native view
// controller (the Modal crashed landscape Expo Go with
// UIApplicationInvalidInterfaceOrientation). Spans the full layout height on
// the right edge; visible after the portrait-lock rotate as a vertical band.
export function DemoFlashBar({ on }: { on: boolean }) {
  if (!on) return null;
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        right: 0,
        width: "45%",
        backgroundColor: "#0000ff",
        zIndex: 999,
      }}
    />
  );
}
// END TEMP record-driver
