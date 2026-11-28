import React, { useState } from "react";
import { SafeAreaView, StyleSheet, Text, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { useGame } from "./src/state/game";
import { SceneView } from "./src/components/SceneView";
import { TurnControls } from "./src/components/TurnControls";
import { NavBar } from "./src/components/NavBar";
import { DialogueList } from "./src/components/DialogueList";
import { SubtitleBar } from "./src/components/SubtitleBar";
// B7: LIVE-mode turn view (transcript + live English reply only).
import { LiveTurnPanel } from "./src/components/LiveTurnPanel";
// BEGIN opening-prelude (mock-only, removable — delete this import and the
// marked block below to remove the prelude entirely)
import { OpeningPrelude } from "./src/components/OpeningPrelude";
// END opening-prelude
// BEGIN TEMP record-driver (default-off, delete after recording)
import { DemoDriver, DemoFlashBar } from "./src/components/__DEMO_TEMP_Driver";
// END TEMP record-driver

const SCENE_TITLES = ["Order", "Empty cup", "Scold", "Sarcasm"];

export default function App() {
  const game = useGame();
  // BEGIN opening-prelude: once per app run, mock mode only, before scene 1.
  const [preludeDone, setPreludeDone] = useState(false);
  // END opening-prelude
  // BEGIN TEMP record-driver: root-level blue band anchor overlay (delete after recording)
  const [demoFlash, setDemoFlash] = useState(false);
  // END TEMP record-driver
  return (
    <SafeAreaView style={styles.row}>
      <StatusBar style="light" />
      <View style={styles.artArea}>
        <SceneView sceneIndex={game.sceneIndex} />
      </View>
      <View style={styles.panel}>
        <View style={styles.header}>
          <Text style={styles.title}>Order Lah!</Text>
          <Text style={styles.sceneTitle}>
            Scene {game.sceneIndex}/4 — {SCENE_TITLES[game.sceneIndex - 1]}
          </Text>
          <View style={styles.modeRow}>
            <Text style={styles.modeLabel}>Data:</Text>
            <Text
              style={[styles.modeChip, game.mode === "mock" && styles.modeActive]}
              onPress={() => game.switchMode("mock")}
            >
              MOCK
            </Text>
            <Text
              style={[styles.modeChip, game.mode === "live" && styles.modeActive]}
              onPress={() => game.switchMode("live")}
            >
              LIVE
            </Text>
          </View>
        </View>
        {/* BEGIN opening-prelude (mock-only, removable block) */}
        {game.mode === "mock" && !preludeDone && (
          <OpeningPrelude onDone={() => setPreludeDone(true)} />
        )}
        {/* END opening-prelude */}
        {/* BEGIN TEMP record-driver (default-off, delete after recording) */}
        {process.env.EXPO_PUBLIC_DEMO_DRIVER === "1" && game.mode === "mock" && (
          <DemoDriver game={game} preludeDone={preludeDone} onFlash={setDemoFlash} />
        )}
        {/* END TEMP record-driver */}
        {game.mode === "mock" && (
          <View style={styles.mockBanner}>
            <Text style={styles.mockBannerText}>
              MOCK DATA — placeholder dialogue, not live AI
            </Text>
          </View>
        )}
        {/* B6i: the LIVE screen shows no rehearsal artifacts and no dialogue
            content — the recorded/mock pipeline stays mock-only. */}
        {game.mode === "mock" && (
          <>
            {game.current && (
              <DialogueList lines={game.current.lines} activeIndex={game.activeLine} />
            )}
            <SubtitleBar
              line={game.currentLine}
              played={!!game.current}
              sceneIndex={game.sceneIndex}
            />
          </>
        )}
        {/* B7: after a live turn, the transcript and the NPC's English reply
            with its LIVE label; short reasons for partial/error, no hang. */}
        {game.mode === "live" && game.liveNpcReady && game.current && (
          <LiveTurnPanel
            result={game.current}
            missingAudio={game.current.missingAudio ?? []}
            audioError={game.audioError}
          />
        )}
        <TurnControls
          mode={game.mode}
          status={game.status}
          stage={game.stage}
          error={game.error}
          liveReady={game.liveNpcReady}
          sceneIndex={game.sceneIndex}
          onStartTurn={game.startTurn}
        />
        <NavBar
          sceneIndex={game.sceneIndex}
          onBack={game.back}
          onNext={game.next}
          onRestart={game.restart}
        />
      </View>
      {/* BEGIN TEMP record-driver: blue band anchor overlay, no Modal (delete after recording) */}
      <DemoFlashBar on={demoFlash} />
      {/* END TEMP record-driver */}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  row: { flex: 1, backgroundColor: "#fff", flexDirection: "row" },
  // Landscape: art keeps its 3:2 shape; panel scrolls if content is tall.
  artArea: { flex: 55, backgroundColor: "#111" },
  panel: {
    flex: 45,
    padding: 8,
    paddingBottom: 14,
    gap: 6,
    justifyContent: "flex-end",
  },
  header: {},
  title: { fontSize: 17, fontWeight: "900", color: "#222" },
  sceneTitle: { fontSize: 12, color: "#666", marginTop: 1 },
  modeRow: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 4 },
  modeLabel: { fontSize: 10, color: "#888" },
  modeChip: {
    fontSize: 10,
    fontWeight: "700",
    color: "#888",
    backgroundColor: "#eee",
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 7,
    overflow: "hidden",
  },
  modeActive: { backgroundColor: "#e2a600", color: "white" },
  mockBanner: {
    backgroundColor: "#fff3cd",
    borderRadius: 7,
    paddingVertical: 3,
    paddingHorizontal: 6,
  },
  mockBannerText: { color: "#8a5a00", fontSize: 10, fontWeight: "700", textAlign: "center" },
});
