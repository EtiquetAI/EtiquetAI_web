import type { User } from "../api/auth.js";
import { parseUser } from "../api/auth.js";
import { SessionChangedError, SessionExpiredError, readJson } from "../api/errors.js";
import { authorizedRequest } from "../api/http.js";
import { clearSession, getSessionSnapshot } from "./session.js";

/**
 * Restores the signed-in account through the same recovery path as any other protected request.
 * Confirmed invalidity ends the session; a transient failure keeps the tokens for a later retry.
 */
export async function restoreUserSession(): Promise<User | null> {
  const snapshot = getSessionSnapshot();
  if (!snapshot) {
    clearSession();
    return null;
  }

  try {
    const response = await authorizedRequest("/api/v1/users/me", snapshot.accessToken, { method: "GET" });
    return parseUser(await readJson(response));
  } catch (error) {
    if (error instanceof SessionExpiredError || error instanceof SessionChangedError) {
      return null;
    }
    throw error;
  }
}
