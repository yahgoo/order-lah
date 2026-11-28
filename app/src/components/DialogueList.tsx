import React, { useEffect, useRef } from "react";
import { ScrollView, StyleSheet, Text, View, type ScrollViewInstance } from "react-native";
import type { Line, Speaker } from "../types";
import { SourceBadge } from "./SourceBadge";
import { getLiveAudioView } from "../state/game";

const NAMES: Record<Speaker, string> = {
  jolly: "Jolly",
  kopiboy: "Kopi boy",
  ahbeng: "Ah Beng",
  ahlian: "Ah Lian",
};

function isPending(line: Line): boolean {
  return line.text.startsWith("[") && line.text.includes("pending validation");
}

export function DialogueList({
  lines,
  activeIndex,
}: {
  lines: Line[];
  activeIndex: number | null;
}) {
  // Sequential reveal: lines appear as they play; a finished or revisited
  // scene shows everything. -1 means the turn started but no line has begun.
  const shown = activeIndex === null ? lines.length : Math.max(0, activeIndex + 1);
  const scrollRef = useRef<ScrollViewInstance>(null);
  // Live-mode audio view: chips and the plain missingAudio list appear ONLY
  // in live mode on backend results. Mock mode renders exactly as before —
  // no new UI for null-audio mock lines.
  const audioView = getLiveAudioView();

  useEffect(() => {
    if (shown === 0) return;
    const t = setTimeout(() => {
      // Rehearsal: the compact landscape panel is short — keep the top of the
      // single visible card (speaker, badges) in view instead of scrolling to
      // the end, which clipped Jolly's card header under the banner.
      if (audioView.rehearsal) {
        scrollRef.current?.scrollTo({ y: 0, animated: false });
      } else {
        scrollRef.current?.scrollToEnd({ animated: true });
      }
    }, 30);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  const liveBackend = audioView.mode === "live";
  const missingNote =
    liveBackend && audioView.missingAudio.length > 0
      ? `Audio missing this turn: ${audioView.missingAudio.join(", ")}`
      : null;

  return (
    <ScrollView
      ref={scrollRef}
      style={styles.scroll}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={styles.scrollContent}
    >
      {lines.slice(0, shown).map((line, i) =>
        // Kopi boy is audio-only: no card, caption or text of his lines anywhere.
        line.speaker === "kopiboy" ? null : (
        <View
          key={i}
          style={[styles.row, i === activeIndex && styles.rowActive]}
        >
          <View style={styles.header}>
            <Text style={styles.speaker}>{NAMES[line.speaker]}</Text>
            <SourceBadge source={line.source} />
            {liveBackend && line.audioStatus === "MISSING" && (
              <View style={styles.audioMissingPill}>
                <Text style={styles.pendingText}>MISSING</Text>
              </View>
            )}
            {isPending(line) && (
              <View style={styles.pendingPill}>
                <Text style={styles.pendingText}>PENDING VALIDATION</Text>
              </View>
            )}
            {line.aside && (
              <View style={styles.asidePill}>
                <Text style={styles.pendingText}>HIS ASIDE</Text>
              </View>
            )}
            {line.interprets && (
              <Text style={styles.interprets}>
                interpreting {NAMES[line.interprets]}
              </Text>
            )}
          </View>
          <Text style={styles.text}>{line.text}</Text>
          {line.englishSubtitle !== "" && line.englishSubtitle !== line.text && (
            <Text style={styles.source}>English: “{line.englishSubtitle}”</Text>
          )}
          {line.sourceText && (
            <Text style={styles.source}>English source: “{line.sourceText}”</Text>
          )}
          {line.emotion && <Text style={styles.emotion}>{line.emotion}</Text>}
        </View>
        ),
      )}
      {missingNote && <Text style={styles.missingNote}>{missingNote}</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1, flexGrow: 1 },
  scrollContent: { paddingVertical: 2 },
  row: {
    backgroundColor: "rgba(255,255,255,0.92)",
    borderRadius: 10,
    padding: 8,
    marginBottom: 6,
    borderWidth: 1,
    borderColor: "#ddd",
  },
  rowActive: { borderWidth: 2, borderColor: "#e2a600" },
  header: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  speaker: { fontSize: 13, fontWeight: "800", color: "#333" },
  pendingPill: {
    backgroundColor: "#b07d00",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8,
    marginLeft: 6,
  },
  audioMissingPill: {
    backgroundColor: "#7d2b22",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8,
    marginLeft: 6,
  },
  missingNote: { fontSize: 11, color: "#7d2b22", marginTop: 2, textAlign: "center" },
  asidePill: {
    backgroundColor: "#666",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8,
    marginLeft: 6,
  },
  pendingText: { color: "white", fontSize: 9, fontWeight: "700" },
  interprets: { fontSize: 10, color: "#777", marginLeft: 8, fontStyle: "italic" },
  text: { fontSize: 13, color: "#111", marginTop: 3 },
  source: { fontSize: 11, color: "#555", marginTop: 3, fontStyle: "italic" },
  emotion: { fontSize: 10, color: "#8a5a00", marginTop: 4, fontStyle: "italic" },
});
