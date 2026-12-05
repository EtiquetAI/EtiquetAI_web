import {
  ApiConfigurationError,
  ApiHttpError,
  ApiNetworkError,
  ApiResponseError,
  AppError,
  SessionChangedError,
  SessionExpiredError,
  classifyError,
} from "./errors.js";
import { expireSession, refreshSession } from "../auth/recovery.js";
import { getSessionSignal, getSessionSnapshot } from "../auth/session.js";

const REQUEST_TIMEOUT_MS = 30_000;

const PROTECTED_PATHS = [
  "/api/v1/users/me",
  "/api/v1/images",
  "/api/v1/reads",
  "/api/v1/metrics/summary",
];

export function apiBaseUrl(): string {
  const configured = import.meta.env.VITE_API_BASE_URL?.trim().replace(/\/+$/, "");
  if (!configured) {
    throw new ApiConfigurationError("VITE_API_BASE_URL is not configured.");
  }
  return configured;
}

/** Optional QR adapters are unauthenticated: never forward session credentials or refresh them. */
export async function unauthenticatedRequest(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.delete("Authorization");
  const { response, guard } = await openRequest(url, { ...init, headers, credentials: "omit" }, "", null);
  try {
    if (!response.ok) throw await httpError(response, null, guard);
    return await settleResponse(response, null, guard);
  } finally {
    guard.cleanup();
  }
}

/**
 * The one authenticated request seam: it recovers an expired access token once, reuses the current
 * token when another request already rotated it, and discards any answer that belongs to a session
 * that has since ended.
 */
export async function authorizedRequest(path: string, accessToken: string, init: RequestInit = {}): Promise<Response> {
  const url = `${apiBaseUrl()}${path}`;
  const snapshot = getSessionSnapshot();
  const sessionId = snapshot?.id ?? null;
  const pathname = path.split("?")[0];
  let token = snapshot?.accessToken ?? accessToken;

  const first = await openRequest(url, init, token, sessionId);
  if (first.response.ok) {
    try {
      return await settleResponse(first.response, sessionId, first.guard);
    } finally {
      first.guard.cleanup();
    }
  }

  if (first.response.status !== 401) {
    try {
      throw await httpError(first.response, sessionId, first.guard);
    } finally {
      first.guard.cleanup();
    }
  }

  let reuseCurrentToken = false;
  try {
    const code = await readErrorCode(first.response);
    assertRequestActive(sessionId, first.guard);
    const canRecover =
      sessionId !== null &&
      code === "unauthorized" &&
      isProtectedPath(pathname) &&
      isReplayable(init.body);
    if (!canRecover) {
      throw new ApiHttpError(401, code);
    }

    const current = getSessionSnapshot();
    if (!current || current.id !== sessionId) {
      throw new SessionChangedError();
    }
    if (current.accessToken !== token) {
      token = current.accessToken;
      reuseCurrentToken = true;
    }
  } finally {
    discard(first.response);
    first.guard.cleanup();
  }

  if (!reuseCurrentToken) {
    if (sessionId === null) {
      throw new SessionChangedError();
    }
    const tokens = await refreshSession(sessionId);
    token = tokens.access_token;
  }

  if (getSessionSnapshot()?.id !== sessionId) {
    throw new SessionChangedError();
  }

  const retry = await openRequest(url, init, token, sessionId);
  if (retry.response.ok) {
    try {
      return await settleResponse(retry.response, sessionId, retry.guard);
    } finally {
      retry.guard.cleanup();
    }
  }

  try {
    const retryCode = await readErrorCode(retry.response);
    assertRequestActive(sessionId, retry.guard);
    if (retry.response.status === 401 && retryCode === "unauthorized") {
      if (sessionId !== null && getSessionSnapshot()?.id === sessionId) {
        expireSession(sessionId);
        throw new SessionExpiredError();
      }
      throw new SessionChangedError();
    }
    throw new ApiHttpError(retry.response.status, retryCode);
  } finally {
    discard(retry.response);
    retry.guard.cleanup();
  }
}

interface GuardedSignal {
  signal: AbortSignal;
  timedOut(): boolean;
  cleanup(): void;
}

function guardSignal(sessionSignal: AbortSignal | null, callerSignal: AbortSignal | null | undefined): GuardedSignal {
  const controller = new AbortController();
  let timedOut = false;
  const removers: Array<() => void> = [];

  const follow = (source: AbortSignal): void => {
    if (source.aborted) {
      controller.abort();
      return;
    }
    const listener = (): void => controller.abort();
    source.addEventListener("abort", listener, { once: true });
    removers.push(() => source.removeEventListener("abort", listener));
  };

  if (sessionSignal) follow(sessionSignal);
  if (callerSignal) follow(callerSignal);

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  const guarded: GuardedSignal = {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      for (const remove of removers) remove();
    },
  };
  return guarded;
}

interface OpenedRequest {
  response: Response;
  guard: GuardedSignal;
}

function assertRequestActive(sessionId: number | null, guard: GuardedSignal): void {
  if (sessionId !== null && getSessionSnapshot()?.id !== sessionId) {
    throw new SessionChangedError();
  }
  if (guard.timedOut()) throw new AppError("timeout");
  if (guard.signal.aborted) throw new SessionChangedError();
}

async function openRequest(
  url: string,
  init: RequestInit,
  accessToken: string,
  sessionId: number | null,
): Promise<OpenedRequest> {
  if (sessionId !== null && getSessionSnapshot()?.id !== sessionId) {
    throw new SessionChangedError();
  }

  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (accessToken) {
    headers.set("Authorization", `Bearer ${accessToken}`);
  }

  const sessionSignal = sessionId === null ? null : getSessionSignal();
  const guard = guardSignal(sessionSignal, init.signal);

  try {
    const response = await fetch(url, { ...init, headers, signal: guard.signal });
    assertRequestActive(sessionId, guard);
    return { response, guard };
  } catch (error) {
    guard.cleanup();
    if (sessionId !== null && getSessionSnapshot()?.id !== sessionId) {
      throw new SessionChangedError();
    }
    if (guard.timedOut()) {
      throw new AppError("timeout");
    }
    if (init.signal?.aborted) {
      const classified = classifyError(error);
      throw classified.kind === "cancelled" ? classified : new SessionChangedError();
    }
    const classified = classifyError(error);
    throw classified.kind === "unknown" ? new ApiNetworkError() : classified;
  }
}

async function settleResponse(
  response: Response,
  sessionId: number | null,
  guard: GuardedSignal,
): Promise<Response> {
  let buffer: ArrayBuffer;
  try {
    buffer = await response.arrayBuffer();
  } catch (error) {
    assertRequestActive(sessionId, guard);
    const classified = classifyError(error);
    throw classified.kind === "unknown" ? new ApiResponseError() : classified;
  }

  assertRequestActive(sessionId, guard);

  return new Response(buffer.byteLength > 0 ? buffer : null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function httpError(response: Response, sessionId: number | null, guard: GuardedSignal): Promise<ApiHttpError> {
  try {
    const code = await readErrorCode(response);
    assertRequestActive(sessionId, guard);
    return new ApiHttpError(response.status, code);
  } finally {
    discard(response);
  }
}

export async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const text = await response.clone().text();
    if (!text) {
      return undefined;
    }
    const body: unknown = JSON.parse(text);
    if (isRecord(body) && typeof body.error === "string") {
      return body.error;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isProtectedPath(pathname: string): boolean {
  return PROTECTED_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function isReplayable(body: BodyInit | null | undefined): boolean {
  if (body === null || body === undefined || typeof body === "string") {
    return true;
  }
  return (
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof Blob ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  );
}

function discard(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // The body is already locked or gone; there is nothing else to release.
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
