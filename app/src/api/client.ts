import { API_BASE_URL, APP_TOKEN } from "../config";
import type { TurnPollResponse, TurnSource } from "../types";

export class ApiClientError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(
  path: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
): Promise<T> {
  if (!API_BASE_URL) {
    throw new ApiClientError(
      "not_configured",
      "EXPO_PUBLIC_API_BASE_URL is not set (app/.env)",
    );
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${APP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiClientError("timeout", "backend unreachable");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = data?.error ?? {};
    throw new ApiClientError(err.code ?? "timeout", err.message ?? res.statusText);
  }
  return data as T;
}

export function createSession() {
  return request<{ sessionId: string; scene: number; createdAt: string }>(
    "/sessions",
    "POST",
  );
}

export function postTurn(sessionId: string, source: TurnSource, audioBase64?: string, scene?: number) {
  return request<{ turnId: string; status: "pending" }>(
    `/sessions/${sessionId}/turns`,
    "POST",
    { source, ...(audioBase64 ? { audioBase64 } : {}), ...(scene !== undefined ? { scene } : {}) },
  );
}

const POLL_MS = 1000;
const GIVE_UP_MS = 60_000;

export async function pollTurn(
  sessionId: string,
  turnId: string,
  onStatus: (status: TurnPollResponse["status"]) => void,
): Promise<TurnPollResponse> {
  const deadline = Date.now() + GIVE_UP_MS;
  for (;;) {
    const poll = await request<TurnPollResponse>(
      `/sessions/${sessionId}/turns/${turnId}`,
    );
    onStatus(poll.status);
    // "partial" is a terminal backend state (text returned, audio missing):
    // returning it here prevents the 60 s poll-forever on real partial turns.
    if (poll.status === "done" || poll.status === "partial" || poll.status === "error") {
      return poll;
    }
    if (Date.now() > deadline) {
      throw new ApiClientError("timeout", "Turn took over 60 seconds");
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
