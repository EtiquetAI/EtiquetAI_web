import {
  ApiConfigurationError,
  ApiHttpError,
  ApiNetworkError,
  ApiResponseError,
  AppError,
  SessionChangedError,
  classifyError,
  readJson,
} from "./errors.js";
import { authorizedRequest } from "./http.js";

export {
  ApiConfigurationError,
  ApiHttpError,
  ApiNetworkError,
  ApiResponseError,
} from "./errors.js";

export type UserRole = "USER" | "ADMIN";

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  role: string;
}

export interface User {
  id: string;
  name: string;
  email: string;
  phone_number?: string;
  role: UserRole;
  is_verified: boolean;
}

export interface RegisterRequest {
  name: string;
  email: string;
  phone_number?: string;
  password: string;
}

const REQUEST_TIMEOUT_MS = 30_000;

function getApiBaseUrl(): string {
  const configuredBaseUrl = import.meta.env.VITE_API_BASE_URL?.trim().replace(/\/+$/, "");

  if (!configuredBaseUrl) {
    throw new ApiConfigurationError("VITE_API_BASE_URL is not configured.");
  }

  try {
    const url = new URL(configuredBaseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("Unsupported protocol");
    }
  } catch {
    throw new ApiConfigurationError("VITE_API_BASE_URL must be a valid HTTP(S) URL.");
  }

  return configuredBaseUrl;
}

async function request(path: string, init: RequestInit = {}): Promise<unknown> {
  const url = `${getApiBaseUrl()}${path}`;
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");

  const callerSignal = init.signal;
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = (): void => controller.abort();

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort();
    } else {
      callerSignal.addEventListener("abort", abortFromCaller, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    let response: Response;
    try {
      response = await fetch(url, { ...init, headers, signal: controller.signal });
    } catch (error) {
      throw requestFailure(error, timedOut, callerSignal);
    }

    if (!response.ok) {
      let payload: unknown;
      try {
        payload = await readJson(response);
      } catch (error) {
        if (timedOut) {
          throw new AppError("timeout");
        }
        if (callerSignal?.aborted) {
          throw requestFailure(error, timedOut, callerSignal);
        }
      }
      if (timedOut) {
        throw new AppError("timeout");
      }
      throw new ApiHttpError(response.status, readErrorCode(payload));
    }

    if (response.status === 204) {
      return undefined;
    }

    try {
      return await readJson(response);
    } catch (error) {
      if (timedOut) {
        throw new AppError("timeout");
      }
      throw error;
    }
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  }
}

function requestFailure(error: unknown, timedOut: boolean, callerSignal?: AbortSignal | null): AppError {
  if (timedOut) {
    return new AppError("timeout");
  }

  const classified = classifyError(error);
  if (callerSignal?.aborted) {
    return classified.kind === "cancelled" ? classified : new SessionChangedError();
  }
  return classified.kind === "unknown" ? new ApiNetworkError() : classified;
}

function readErrorCode(payload: unknown): string | undefined {
  if (isRecord(payload) && typeof payload.error === "string") {
    return payload.error;
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseTokenResponse(payload: unknown): TokenResponse {
  if (
    !isRecord(payload) ||
    !isNonEmptyString(payload.access_token) ||
    !isNonEmptyString(payload.refresh_token) ||
    !isNonEmptyString(payload.role)
  ) {
    throw new ApiResponseError();
  }

  return {
    access_token: payload.access_token,
    refresh_token: payload.refresh_token,
    role: payload.role,
  };
}

function isUserRole(value: unknown): value is UserRole {
  return value === "USER" || value === "ADMIN";
}

export function parseUser(payload: unknown): User {
  if (
    !isRecord(payload) ||
    !isNonEmptyString(payload.id) ||
    !isNonEmptyString(payload.name) ||
    !isNonEmptyString(payload.email) ||
    !isUserRole(payload.role) ||
    typeof payload.is_verified !== "boolean"
  ) {
    throw new ApiResponseError();
  }

  const user: User = {
    id: payload.id,
    name: payload.name,
    email: payload.email,
    role: payload.role,
    is_verified: payload.is_verified,
  };

  if (typeof payload.phone_number === "string") {
    user.phone_number = payload.phone_number;
  }

  return user;
}

async function postJson(
  path: string,
  body: Record<string, string>,
  init: RequestInit = {},
): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  return request(path, {
    ...init,
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

export async function login(email: string, password: string): Promise<TokenResponse> {
  const response = await postJson("/api/v1/auth/login", { email, password });
  return parseTokenResponse(response);
}

export async function register(input: RegisterRequest): Promise<User> {
  const body: Record<string, string> = {
    name: input.name,
    email: input.email,
    password: input.password,
  };

  if (input.phone_number) {
    body.phone_number = input.phone_number;
  }

  const response = await postJson("/api/v1/auth/register", body);
  return parseUser(response);
}

export async function refresh(refreshToken: string, init: RequestInit = {}): Promise<TokenResponse> {
  const response = await postJson("/api/v1/auth/refresh", { refresh_token: refreshToken }, init);
  return parseTokenResponse(response);
}

export async function getCurrentUser(accessToken: string): Promise<User> {
  const response = await authorizedRequest("/api/v1/users/me", accessToken);
  return parseUser(await readJson(response));
}

export async function logout(accessToken: string): Promise<void> {
  await request("/api/v1/auth/logout", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
}

export const authApi = {
  login,
  register,
  refresh,
  getCurrentUser,
  logout,
};
