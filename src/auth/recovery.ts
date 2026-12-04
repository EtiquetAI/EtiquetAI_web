import { ApiHttpError, SessionChangedError, SessionExpiredError } from "../api/errors.js";
import { authApi, type TokenResponse } from "../api/auth.js";
import { clearSession, getSessionSignal, getSessionSnapshot, saveSession } from "./session.js";

interface RefreshFlight {
  sessionId: number;
  promise: Promise<TokenResponse>;
}

let refreshFlight: RefreshFlight | null = null;
const expiryListeners = new Set<() => void>();

/** The shell subscribes once; it is the only place that announces an expired session. */
export function onSessionExpired(listener: () => void): () => void {
  expiryListeners.add(listener);
  return () => {
    expiryListeners.delete(listener);
  };
}

/**
 * Clears the session only when it is still the one that was confirmed invalid, and tells the shell
 * once. A late failure of an older session cannot touch a newer one.
 */
export function expireSession(expectedSessionId: number): boolean {
  const snapshot = getSessionSnapshot();
  if (!snapshot || snapshot.id !== expectedSessionId) {
    return false;
  }
  if (!clearSession(expectedSessionId)) {
    return false;
  }

  for (const listener of [...expiryListeners]) {
    try {
      listener();
    } catch {
      // A presentation listener must not replace the classified session failure.
    }
  }
  return true;
}

/**
 * One refresh per active session identity. Concurrent 401s share the flight; a flight of an older
 * session can neither save its tokens nor clear the flight of a newer session.
 */
export function refreshSession(expectedSessionId: number): Promise<TokenResponse> {
  const inFlight = refreshFlight;
  if (inFlight !== null && inFlight.sessionId === expectedSessionId) {
    return inFlight.promise;
  }

  const snapshot = getSessionSnapshot();
  if (!snapshot || snapshot.id !== expectedSessionId) {
    return Promise.reject(new SessionChangedError());
  }

  const promise = authApi.refresh(snapshot.refreshToken, { signal: getSessionSignal() }).then(
    (tokens) => {
      if (getSessionSnapshot()?.id !== expectedSessionId) {
        throw new SessionChangedError();
      }
      saveSession(tokens);
      return tokens;
    },
    (error: unknown) => {
      if (isInvalidRefreshToken(error)) {
        expireSession(expectedSessionId);
        throw new SessionExpiredError();
      }
      throw error;
    },
  );

  const flight: RefreshFlight = { sessionId: expectedSessionId, promise };
  refreshFlight = flight;
  const clearFlight = (): void => {
    if (refreshFlight === flight) {
      refreshFlight = null;
    }
  };
  void promise.then(clearFlight, clearFlight);

  return promise;
}

/** Only the explicit contract answer invalidates: transport, 5xx, timeout and malformed success retain tokens. */
function isInvalidRefreshToken(error: unknown): boolean {
  return error instanceof ApiHttpError && error.status === 401 && error.code === "invalid_refresh_token";
}
