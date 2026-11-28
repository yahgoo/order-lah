import React from "react";
import { StyleSheet, Text, View } from "react-native";
import type { MissingAudio, TurnResult } from "../types";
import { SourceBadge } from "./SourceBadge";

// B7: the LIVE turn view. Transcript + the NPC's English reply, played from
// the backend's signed link by the shared playback path. Pending Hokkien and
// any missing voice are shown as short reasons — never a spinner that hangs
// and never a faked line.

function missingReason(missing: readonly MissingAudio[]): string | null {
  if (missing.length === 0) return null;
  if (missing.includes("english") && missing.includes("hokkien"))
    return "Partial — English voice and Hokkien audio missing";
  if (missing.includes("english")) return "Partial — English voice missing";
  return "Partial — Hokkien translation pending";
}

export function LiveTurnPanel({
  result,
  missingAudio,
  audioError,
}: {
  result: TurnResult;
  missingAudio: readonly MissingAudio[];
  audioError: string | null;
}) {
  const reason = missingReason(missingAudio);
  const replies = result.lines.filter((l) => l.language === "english");
  return (
    <View style={styles.container}>
      <Text style={styles.transcript}>You (Plaud): {result.playerText}</Text>
      {replies.map((line, i) => (
        <View key={i} style={styles.card}>
          <View style={styles.cardHead}>
            <Text style={styles.speaker}>{line.speaker === "jolly" ? "Jolly" : line.speaker}</Text>
            <SourceBadge source={line.source} />
            {line.audioStatus === "MISSING" && <Text style={styles.missing}>MISSING</Text>}
          </View>
          <Text style={styles.lineText}>{line.text}</Text>
        </View>
      ))}
      {reason && <Text style={styles.partial}>{reason}</Text>}
      {audioError && <Text style={styles.audioError}>{audioError}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 6 },
  transcript: { fontSize: 12, fontStyle: "italic", color: "#333" },
  card: {
    backgroundColor: "#f4f6f8",
    borderRadius: 8,
    padding: 8,
  },
  cardHead: { flexDirection: "row", alignItems: "center" },
  speaker: { fontSize: 11, fontWeight: "800", color: "#222" },
  lineText: { fontSize: 13, color: "#222", marginTop: 2 },
  missing: { fontSize: 9, fontWeight: "800", color: "#c0392b", marginLeft: 6 },
  partial: { fontSize: 11, color: "#b07d00", fontWeight: "700" },
  audioError: { fontSize: 11, color: "#c0392b" },
});
