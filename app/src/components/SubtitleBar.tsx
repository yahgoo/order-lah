import React from "react";
import { StyleSheet, Text, View } from "react-native";
import type { Line } from "../types";
import { SCENE_COUNT } from "../types";

export function SubtitleBar({
  line,
  played,
  sceneIndex,
  rehearsal = false,
}: {
  line: Line | null;
  played: boolean;
  sceneIndex: number;
  // Rehearsal backend: never show the pending-validation placeholder text;
  // show only the claimed English subtitle (or the honest empty note).
  rehearsal?: boolean;
}) {
  if (!line) {
    const hint = played
      ? sceneIndex < SCENE_COUNT
        ? "Scene played — press Next ▶ to continue"
        : "Scene played — press Restart to start over"
      : "Press the button below to play this scene";
    return (
      <View style={styles.bar}>
        <Text style={styles.hint}>{hint}</Text>
      </View>
    );
  }
  if (line.speaker === "kopiboy") {
    // Kopi boy is audio-only: empty bar, no caption or fallback text of any kind.
    return <View style={styles.bar} />;
  }
  if (rehearsal) {
    return (
      <View style={styles.bar}>
        {line.englishSubtitle !== "" ? (
          <Text style={styles.subtitle}>{line.englishSubtitle}</Text>
        ) : (
          <Text style={styles.hint}>No translation claimed for this line</Text>
        )}
      </View>
    );
  }
  if (line.caption) {
    return (
      <View style={styles.bar}>
        {line.caption.split("\n").map((part, i) => (
          <Text key={i} style={styles.spoken}>
            {part}
          </Text>
        ))}
      </View>
    );
  }
  return (
    <View style={styles.bar}>
      <Text style={styles.spoken}>{line.text}</Text>
      {line.language === "hokkien" && line.englishSubtitle !== "" && (
        <Text style={styles.subtitle}>{line.englishSubtitle}</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    backgroundColor: "rgba(0,0,0,0.75)",
    borderRadius: 10,
    padding: 8,
    minHeight: 46,
    justifyContent: "center",
  },
  spoken: { color: "white", fontSize: 15, fontWeight: "700", textAlign: "center" },
  subtitle: {
    color: "#ffd28a",
    fontSize: 13,
    fontStyle: "italic",
    textAlign: "center",
    marginTop: 4,
  },
  hint: { color: "#cccccc", fontSize: 12, textAlign: "center" },
});
