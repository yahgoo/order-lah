import { useCallback, useEffect, useRef, useState } from "react";
import type { MissingAudio, Speaker, TurnResult, TurnSource, TurnStatus } from "../types";
import { SCENE_COUNT } from "../types";
import { mockTurnResults } from "../api/mock";
import { ApiClientError, createSession, pollTurn, postTurn } from "../api/client";
import { API_BASE_URL } from "../config";
import { initPlayback, playLines, stopPlayback } from "../audio/playback";

export type Mode = "mock" | "live";
export type UiStatus = "idle" | "working" | "ready" | "error";

const STAGE_LABELS: Partial<Record<TurnStatus, string>> = {
  pending: "waiting…",
  asr: "listening…",
  npc: "thinking…",
  interpret: "interpreting…",
  tts: "voicing…",
  partial: "partial — audio missing…",
};

// App.tsx passes only lines/activeIndex to DialogueList, so the live-mode
// audio view (current mode + missingAudio list of the latest backend result)
// is mirrored here. Every mutation happens inside a callback that also sets
// React state, so the following render always sees the fresh value.
const liveAudioView: {
  mode: Mode;
  missingAudio: MissingAudio[];
  rehearsal: boolean;
  liveNpcReady: boolean;
} = {
  mode: "mock",
  missingAudio: [],
  rehearsal: false,
  liveNpcReady: false,
};

export function getLiveAudioView(): {
  mode: Mode;
  missingAudio: readonly MissingAudio[];
  rehearsal: boolean;
  liveNpcReady: boolean;
} {
  return liveAudioView;
}

export function useGame() {
  const [mode, setMode] = useState<Mode>("mock");
  const [sceneIndex, setSceneIndex] = useState(1);
  const [results, setResults] = useState<Record<number, TurnResult>>({});
  const [status, setStatus] = useState<UiStatus>("idle");
  const [stage, setStage] = useState("");
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [activeLine, setActiveLine] = useState<number | null>(null);
  // Rehearsal backend flag: true only when /health says mode "rehearsal" or a
  // live-mode result carries rehearsal:true. A failed probe leaves it false.
  const [rehearsal, setRehearsal] = useState(false);
  // B7: true ONLY when /health says liveNpcReady — the backend built the full
  // gated live NPC chain (pinned Plaud recording, ASR, text, English voice).
  // Every other state (no backend, gate closed, partial config) is false.
  const [liveNpcReady, setLiveNpcReady] = useState(false);
  // One short diagnostic line for rehearsal audio failures (never a URL).
  const [audioError, setAudioError] = useState<string | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const sessionIdRef = useRef<string | null>(null);

  const probeRehearsalHealth = useCallback(() => {
    if (!API_BASE_URL) return;
    fetch(`${API_BASE_URL}/health`)
      .then((r) =>
        r.ok ? (r.json() as Promise<{ mode?: string; liveNpcReady?: boolean }>) : null,
      )
      .then((b) => {
        if (!b) return;
        const ready = b.liveNpcReady === true;
        setLiveNpcReady(ready);
        liveAudioView.liveNpcReady = ready;
        if (b.mode === "rehearsal") {
          setRehearsal(true);
          liveAudioView.rehearsal = true;
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    initPlayback().catch(() => {});
    return () => stopPlayback();
  }, []);

  const showResult = useCallback((scene: number, result: TurnResult, backend = false) => {
    liveAudioView.missingAudio = backend ? (result.missingAudio ?? []) : [];
    setResults((prev) => ({ ...prev, [scene]: result }));
    setStatus("ready");
    setStage("");
    playLines(
      result.lines,
      {
        onLineStart: (i) => setActiveLine(i),
        onDone: () => setActiveLine(null),
      },
      // Mock path: no diagnostic caller, behavior exactly as before.
      backend ? (reason) => setAudioError(`Audio failed: ${reason}`) : undefined,
    );
  }, []);

  const startTurn = useCallback(
    async (source: TurnSource, audioBase64?: string) => {
      stopPlayback();
      setError(null);
      setAudioError(null);
      // -1 = turn started, no line voiced yet; null = no turn in progress.
      setActiveLine(-1);
      setStatus("working");

      if (modeRef.current === "mock") {
        setStage("mock");
        showResult(sceneIndex, mockTurnResults[sceneIndex]);
        return;
      }

      try {
        if (!sessionIdRef.current) {
          const session = await createSession();
          sessionIdRef.current = session.sessionId;
        }
        const { turnId } = await postTurn(sessionIdRef.current, source, audioBase64, sceneIndex);
        const poll = await pollTurn(sessionIdRef.current, turnId, (s) =>
          setStage(STAGE_LABELS[s] ?? s),
        );
        if (poll.status === "error" || !poll.result) {
          const err = poll.error ?? { code: "timeout", message: "turn failed" };
          liveAudioView.missingAudio = [];
          setError(err);
          setStatus("error");
          return;
        }
        // Backend result: carry the missingAudio list and flag lines whose
        // audio is absent. Only audioUrl-null lines get MISSING; lines that
        // really carry audio are never flagged, partial or not.
        if (poll.result.rehearsal === true) {
          setRehearsal(true);
          liveAudioView.rehearsal = true;
        }
        showResult(poll.result.scene, {
          ...poll.result,
          missingAudio: poll.missingAudio ?? [],
          lines: poll.result.lines.map((l) =>
            l.audioUrl ? l : { ...l, audioStatus: "MISSING" as const },
          ),
        }, true);
      } catch (e) {
        const code = e instanceof ApiClientError ? e.code : "timeout";
        const message = e instanceof Error ? e.message : "unknown error";
        liveAudioView.missingAudio = [];
        setError({ code, message });
        setStatus("error");
      }
    },
    [sceneIndex, showResult],
  );

  const navigate = useCallback((next: number) => {
    setSceneIndex((prev) => Math.min(SCENE_COUNT, Math.max(1, next ?? prev)));
    stopPlayback();
    setActiveLine(null);
    setStatus("idle");
    setStage("");
    setError(null);
    setAudioError(null);
    liveAudioView.missingAudio = [];
  }, []);

  const restart = useCallback(() => {
    stopPlayback();
    sessionIdRef.current = null;
    setResults({});
    setActiveLine(null);
    setSceneIndex(1);
    setStatus("idle");
    setStage("");
    setError(null);
    setAudioError(null);
    liveAudioView.missingAudio = [];
  }, []);

  const switchMode = useCallback((m: Mode) => {
    stopPlayback();
    sessionIdRef.current = null;
    setMode(m);
    setActiveLine(null);
    setStatus("idle");
    setStage("");
    setError(null);
    liveAudioView.mode = m;
    if (m === "mock") liveAudioView.missingAudio = [];
    setLiveNpcReady(false);
    liveAudioView.liveNpcReady = false;
    if (m === "live") probeRehearsalHealth();
    else {
      setRehearsal(false);
      liveAudioView.rehearsal = false;
    }
    setAudioError(null);
  }, [probeRehearsalHealth]);

  const current = results[sceneIndex];
  const currentLine =
    current && activeLine !== null && activeLine >= 0
      ? (current.lines[activeLine] ?? null)
      : null;

  return {
    mode,
    rehearsal,
    liveNpcReady,
    audioError,
    sceneIndex,
    current,
    currentLine,
    activeLine,
    status,
    stage,
    error,
    startTurn,
    navigate,
    next: () => navigate(sceneIndex + 1),
    back: () => navigate(sceneIndex - 1),
    restart,
    switchMode,
  };
}
