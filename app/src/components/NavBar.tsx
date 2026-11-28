import React from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { SCENE_COUNT } from "../types";

export function NavBar({
  sceneIndex,
  onBack,
  onNext,
  onRestart,
}: {
  sceneIndex: number;
  onBack: () => void;
  onNext: () => void;
  onRestart: () => void;
}) {
  return (
    <View style={styles.bar}>
      <TouchableOpacity
        style={[styles.button, sceneIndex <= 1 && styles.disabled]}
        onPress={onBack}
        disabled={sceneIndex <= 1}
      >
        <Text style={styles.label}>Back</Text>
      </TouchableOpacity>
      <View style={styles.dots}>
        {Array.from({ length: SCENE_COUNT }, (_, i) => (
          <View
            key={i}
            style={[styles.dot, i + 1 === sceneIndex && styles.dotActive]}
          />
        ))}
      </View>
      <TouchableOpacity style={styles.button} onPress={onRestart}>
        <Text style={[styles.label, { color: "#8a5a00" }]}>Restart</Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={[styles.button, sceneIndex >= SCENE_COUNT && styles.disabled]}
        onPress={onNext}
        disabled={sceneIndex >= SCENE_COUNT}
      >
        <Text style={styles.label}>Next</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  button: {
    paddingVertical: 7,
    paddingHorizontal: 10,
    backgroundColor: "#f0f0f0",
    borderRadius: 10,
  },
  disabled: { opacity: 0.35 },
  label: { fontSize: 13, fontWeight: "700", color: "#222" },
  dots: { flex: 1, flexDirection: "row", justifyContent: "center", gap: 6 },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: "#ccc",
  },
  dotActive: { backgroundColor: "#e2a600" },
});
