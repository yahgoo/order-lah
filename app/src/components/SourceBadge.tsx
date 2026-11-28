import React from "react";
import { StyleSheet, Text, View } from "react-native";
import type { LineSource } from "../types";

const LABELS: Partial<Record<LineSource, { text: string; color: string }>> = {
  live: { text: "LIVE", color: "#1b7a3d" },
  mock: { text: "MOCK", color: "#b07d00" },
  scripted: { text: "SCRIPTED", color: "#b07d00" },
};

// A source the app does not know (e.g. backend "stub", or any future value)
// renders a neutral badge with the raw source text — never a crash.
export function badgeFor(source: LineSource): { text: string; color: string } {
  return LABELS[source] ?? { text: String(source).toUpperCase() || "UNKNOWN", color: "#666" };
}

export function SourceBadge({ source }: { source: LineSource }) {
  const label = badgeFor(source);
  return (
    <View style={[styles.pill, { backgroundColor: label.color }]}>
      <Text style={styles.text}>{label.text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8,
    marginLeft: 6,
  },
  text: { color: "white", fontSize: 9, fontWeight: "700" },
});
