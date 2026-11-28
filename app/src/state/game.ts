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

// LIVE status strings (the only new live strings). The limit/cap notice replaces
// "Mic not connected" once the backend reports the approved test limit is used;
// a failed fetch shows "Backend unreachable".
export const LIVE_LIMIT_REACHED = "Approved test limit reached. No further live calls.";
export const LIVE_BACKEND_UNREACHABLE = "Backend unreachable";

function liveNoticeFor(err: { code: string; message: string }): string | null {
  if (/live_turn_limit_reached|SPEND_CAP|headroom|in flight/i.test(err.message)) {
    return LIVE_LIMIT_REACHED;
  }
  if (err.code === "timeout" && /unreachable/i.test(err.message)) {
    return LIVE_BACKEND_UNREACHABLE;
  }
  return null;
}

const NPC_NAMES: Record<Speaker, string> = {
  jolly: "Jolly",
  kopiboy: "Kopi boy",
  ahbeng: "Ah Beng",
  ahlian: "Ah Lian",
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
  // LIVE status notice (limit reached / backend unreachable), shown in place
  // of "Mic not connected" when set.
  const [liveNotice, setLiveNotice] = useState<string | null>(null);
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
      setLiveNotice(null);
      // -1 = turn started, no line voiced yet; null = no turn in progress.
      setActiveLine(-1);
      setStatus("working");

      if (modeRef.current === "mock") {
        setStage("mock");
        showResult(sceneIndex, mockTurnResults[sceneIndex]);
        return;
      }

      // LIVE follows the MOCK speaker sequence. Jolly and the kopi boy are
      // Hokkien: their lines always play the recorded MOCK clips (MOCK badge),
      // never a live request and never faked. Only Ah Beng (scene 3) and Ah
      // Lian (scene 4) request live English (LIVE badge).
      const scene = sceneIndex;
      const mockScene = mockTurnResults[scene];
      const englishNpc: Speaker | null = scene === 3 ? "ahbeng" : scene === 4 ? "ahlian" : null;
      if (!englishNpc) {
        // Jolly's scenes (1, 2): recorded MOCK Hokkien clips, no live call.
        showResult(scene, mockScene);
        return;
      }

      try {
        if (!sessionIdRef.current) {
          const session = await createSession();
          sessionIdRef.current = session.sessionId;
        }
        const { turnId } = await postTurn(sessionIdRef.current, source, audioBase64, scene);
        const poll = await pollTurn(sessionIdRef.current, turnId, (s) =>
          setStage(STAGE_LABELS[s] ?? s),
        );
        if (poll.status === "error" || !poll.result) {
          const err = poll.error ?? { code: "timeout", message: "turn failed" };
          liveAudioView.missingAudio = [];
          setLiveNotice(liveNoticeFor(err));
          setError(err);
          setStatus("error");
          return;
        }
        if (poll.result.rehearsal === true) {
          setRehearsal(true);
          liveAudioView.rehearsal = true;
        }
        // Graft the live English voice onto the MOCK skeleton: the Beng/Lian
        // line becomes LIVE only when a real live link was served. On failure
        // it stays MISSING with the status text — the recorded clip is NEVER
        // silently swapped in. Every Hokkien line keeps its MOCK clip + badge.
        const liveEnglish = poll.result.lines.find(
          (l) => l.language === "english" && l.speaker === englishNpc && l.source === "live",
        );
        const served = liveEnglish && liveEnglish.audioUrl ? liveEnglish.audioUrl : null;
        const name = NPC_NAMES[englishNpc];
        const lines = mockScene.lines.map((l) => {
          if (l.speaker !== englishNpc || l.language !== "english") return l;
          if (liveEnglish && served) {
            return {
              ...l,
              text: liveEnglish.text,
              englishSubtitle: liveEnglish.text,
              caption: `${name}: ${liveEnglish.text}`,
              emotion: liveEnglish.emotion,
              audioUrl: served,
              source: "live" as const,
            };
          }
          return { ...l, audioUrl: null, audioStatus: "MISSING" as const, source: "live" as const };
        });
        showResult(scene, { ...mockScene, lines, missingAudio: served ? [] : ["english"] }, true);
      } catch (e) {
        const code = e instanceof ApiClientError ? e.code : "timeout";
        const message = e instanceof Error ? e.message : "unknown error";
        liveAudioView.missingAudio = [];
        setLiveNotice(liveNoticeFor({ code, message }));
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
    setLiveNotice(null);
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
    setLiveNotice(null);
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
    setLiveNotice(null);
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
    liveNotice,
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
