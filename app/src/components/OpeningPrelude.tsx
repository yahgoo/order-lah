import React, { useEffect, useRef } from "react";
import { StyleSheet, Text, View } from "react-native";
import { playClip } from "../audio/playback";

// BEGIN opening-prelude (mock-only, removable).
// A local presentation pre-roll shown ONCE at the start of a run, BEFORE
// Jolly's scene 1: my recorded nervous "ai, ai, simi". It is NOT an entry
// in any scene or line array — no scene index, timing, count, replay
// behavior or the angry Beng line changes. The clip file
// (assets/audio/opening-ai-ai-simi.m4a, 6.480 s) plays unchanged: no
// trimming, re-encoding, speed or volume processing. Hold = the real clip
// duration (playback-driven) + a 0.6 s pause, then normal scene 1 exactly
// as before. Remove by deleting this file and the marked block in App.tsx.
// The wording is a personal recording, not validated Hokkien, and is not
// labeled as any verified language.

const PAUSE_MS = 600;

export function OpeningPrelude({ onDone }: { onDone: () => void }) {
  const doneRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await playClip("opening-ai-ai-simi.m4a");
      if (cancelled) return;
      await new Promise((r) => setTimeout(r, PAUSE_MS));
      if (!cancelled && !doneRef.current) {
        doneRef.current = true;
        onDone();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <View style={styles.banner} accessibilityLabel="Opening prelude">
      <View style={styles.header}>
        <Text style={styles.speaker}>You</Text>
        <View style={styles.recordedPill}>
          <Text style={styles.recordedText}>RECORDED</Text>
        </View>
      </View>
      <Text style={styles.text}>ai, ai, simi</Text>
      <Text style={styles.meaning}>W-what would you like?</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    backgroundColor: "rgba(0,0,0,0.75)",
    borderRadius: 10,
    padding: 8,
    marginBottom: 6,
  },
  header: { flexDirection: "row", alignItems: "center" },
  speaker: { color: "white", fontSize: 13, fontWeight: "800" },
  // Same pill style as the MOCK badge (SourceBadge), own label.
  recordedPill: {
    backgroundColor: "#666",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8,
    marginLeft: 6,
  },
  recordedText: { color: "white", fontSize: 9, fontWeight: "700" },
  text: { color: "white", fontSize: 15, fontWeight: "700", textAlign: "center", marginTop: 3 },
  meaning: {
    color: "#ffd28a",
    fontSize: 13,
    fontStyle: "italic",
    textAlign: "center",
    marginTop: 4,
  },
});
// END opening-prelude
