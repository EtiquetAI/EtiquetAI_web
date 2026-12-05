import type { TokenResponse } from "../api/auth.js";

const ACCESS_TOKEN_KEY = "access_token";
const REFRESH_TOKEN_KEY = "refresh_token";

export interface SessionSnapshot {
  /** Identity of the signed-in session. Rotating tokens keeps it; login, logout and expiry replace it. */
  readonly id: number;
  readonly accessToken: string;
  readonly refreshToken: string;
}

let generation = 0;
let active = false;
let lifetime = new AbortController();

/**
 * Starts the session with the given tokens, or rotates the tokens of the active one.
 * A login passes `replace` so every request of whatever session was active is aborted.
 */
export function saveSession(
  tokens: Pick<TokenResponse, "access_token" | "refresh_token">,
  options: { replace?: boolean } = {},
): number {
  if (options.replace) {
    endSession();
  }
  if (!active) {
    active = true;
    generation += 1;
    lifetime = new AbortController();
  }

  sessionStorage.setItem(ACCESS_TOKEN_KEY, tokens.access_token);
  sessionStorage.setItem(REFRESH_TOKEN_KEY, tokens.refresh_token);
  return generation;
}

/** The tokens and identity in force, or null when there is no session to recover. */
export function getSessionSnapshot(): SessionSnapshot | null {
  const accessToken = getAccessToken();
  const refreshToken = getRefreshToken();
  if (!accessToken || !refreshToken) {
    return null;
  }

  if (!active) {
    active = true;
    generation += 1;
    lifetime = new AbortController();
  }

  return { id: generation, accessToken, refreshToken };
}

export function getAccessToken(): string | null {
  return getStoredToken(ACCESS_TOKEN_KEY);
}

export function getRefreshToken(): string | null {
  return getStoredToken(REFRESH_TOKEN_KEY);
}

/** Aborted when the session ends, so no request of it survives a logout, expiry or new login. */
export function getSessionSignal(): AbortSignal {
  return lifetime.signal;
}

/**
 * Ends the session. `expectedId` protects a newer session from an old result that finishes late.
 * Returns false when the session it was asked to clear is no longer the current one.
 */
export function clearSession(expectedId?: number): boolean {
  if (expectedId !== undefined && expectedId !== generation) {
    return false;
  }

  const hadSession =
    active ||
    getStoredToken(ACCESS_TOKEN_KEY) !== null ||
    getStoredToken(REFRESH_TOKEN_KEY) !== null;

  sessionStorage.removeItem(ACCESS_TOKEN_KEY);
  sessionStorage.removeItem(REFRESH_TOKEN_KEY);

  if (hadSession) {
    endSession();
  }
  return true;
}

function endSession(): void {
  if (!active) {
    return;
  }
  active = false;
  generation += 1;
  lifetime.abort();
}

function getStoredToken(key: string): string | null {
  const token = sessionStorage.getItem(key);
  return token?.trim() || null;
}
