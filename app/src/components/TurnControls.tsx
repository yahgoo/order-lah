import React, { useRef, useState } from "react";
import { ActivityIndicator, Button, StyleSheet, Text, View } from "react-native";
import { useAudioRecorder } from "expo-audio";
import type { TurnSource } from "../types";
import type { Mode, UiStatus } from "../state/game";
import {
  enableRecordingMode,
  ensureMicPermission,
  fileToBase64,
  micRecordingOptions,
} from "../audio/recorder";

// The single live status for Jolly's Hokkien-only scenes (mirrors the backend
// refusal). No recorded clip is ever presented as live.
const HOKKIEN_PENDING = "Jolly speaks Hokkien. Live Hokkien is pending.";

export function TurnControls({
  mode,
  status,
  stage,
  error,
  liveReady,
  sceneIndex,
  onStartTurn,
}: {
  mode: Mode;
  status: UiStatus;
  stage: string;
  error: { code: string; message: string } | null;
  // B7: true only when /health reported liveNpcReady — the one live action.
  liveReady: boolean;
  // The app's current scene: LIVE is English-only for Ah Beng (3) / Ah Lian
  // (4); Jolly's scenes (1, 2) stay Hokkien-pending and never send a live turn.
  sceneIndex: number;
  onStartTurn: (source: TurnSource, audioBase64?: string) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  // B8 one-turn cap: once a live turn has been sent, the LIVE button stays
  // dead until the app is reloaded. Backend refusal still guards the cap;
  // this is the client-side one-shot.
  const [liveTurnSent, setLiveTurnSent] = useState(false);
  const lastSource = useRef<TurnSource>("plaud");
  const recorder = useAudioRecorder(micRecordingOptions);
  const working = status === "working";

  async function toggleMic() {
    setMicError(null);
    if (!recording) {
      const granted = await ensureMicPermission();
      if (!granted) {
        setMicError("Microphone permission denied");
        return;
      }
      await enableRecordingMode(true);
      await recorder.prepareToRecordAsync();
      recorder.record();
      setRecording(true);
      return;
    }
    recorder.stop();
    await enableRecordingMode(false);
    setRecording(false);
    const uri = recorder.uri;
    if (!uri) {
      setMicError("Recording failed, try again");
      return;
    }
    const base64 = await fileToBase64(uri);
    lastSource.current = "mic";
    onStartTurn("mic", base64);
  }

  return (
    <View style={styles.container}>
      {error && (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>
            {error.code}: {error.message}
          </Text>
          {/* B8: no Retry in LIVE — a second live turn needs an app reload. */}
          {mode === "mock" && (
            <Button
              title="Retry"
              onPress={() => onStartTurn(lastSource.current)}
              color="white"
            />
          )}
        </View>
      )}
      {micError && <Text style={styles.micError}>{micError}</Text>}
      {working ? (
        <View style={styles.statusRow}>
          <ActivityIndicator />
          <Text style={styles.statusText}>{stage || "working…"}</Text>
        </View>
      ) : mode === "mock" ? (
        <Button
          title="Simulate turn (MOCK)"
          onPress={() => {
            lastSource.current = "plaud";
            onStartTurn("plaud");
          }}
        />
      ) : sceneIndex === 1 || sceneIndex === 2 ? (
        // Jolly's scenes: Hokkien only, no English live NPC. The button stays
        // disabled with the pending status; the MOCK clips above are unchanged.
        <View style={styles.liveColumn}>
          <Text style={styles.liveStatus}>{HOKKIEN_PENDING}</Text>
          <Button title="Send saved Plaud recording" disabled />
        </View>
      ) : liveReady ? (
        // B7: the backend built the full gated live NPC chain. One action:
        // post one turn from the pinned Plaud recording.
        <View style={styles.liveColumn}>
          <Text style={styles.liveStatus}>
            {liveTurnSent ? "Live turn used — reload the app to run again" : "Live NPC ready"}
          </Text>
          <Button
            title="Send saved Plaud recording"
            disabled={liveTurnSent}
            onPress={() => {
              if (liveTurnSent) return;
              setLiveTurnSent(true);
              lastSource.current = "plaud";
              onStartTurn("plaud");
            }}
          />
        </View>
      ) : (
        // B6i: LIVE has no reachable request, recording or playback yet. The
        // mic handler stays defined above but is only reachable when enabled.
        <View style={styles.liveColumn}>
          <Text style={styles.liveStatus}>Live NPC not connected.</Text>
          <Button title="Mic not connected" onPress={toggleMic} disabled />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {},
  errorBanner: {
    backgroundColor: "#c0392b",
    borderRadius: 10,
    padding: 8,
    marginBottom: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  errorText: { color: "white", flex: 1, fontSize: 12 },
  micError: { color: "#c0392b", fontSize: 12, marginBottom: 6, textAlign: "center" },
  statusRow: { flexDirection: "row", alignItems: "center", gap: 8, padding: 8 },
  statusText: { fontSize: 14, color: "#444" },
  liveColumn: { gap: 8 },
  liveStatus: { fontSize: 13, fontWeight: "700", color: "#444", textAlign: "center" },
});
