import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authApi } from "../../src/api/auth.js";
import {
  ApiHttpError,
  ApiNetworkError,
  classifyError,
  SessionChangedError,
  SessionExpiredError,
} from "../../src/api/errors.js";
import { authorizedRequest } from "../../src/api/http.js";
import { onSessionExpired } from "../../src/auth/recovery.js";
import { restoreUserSession } from "../../src/auth/restore.js";
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getSessionSnapshot,
  saveSession,
} from "../../src/auth/session.js";
import { flush, json, mockFetch, readPayload } from "./helpers.js";

const OLD = { access_token: "old-access", refresh_token: "old-refresh", role: "USER" };
const FRESH = { access_token: "fresh-access", refresh_token: "fresh-refresh", role: "USER" };
const NEW = { access_token: "new-access", refresh_token: "new-refresh", role: "USER" };
const USER = { id: "user-1", name: "Test Operator", email: "operator@example.test", role: "USER", is_verified: false };

let expiryCalls = 0;
let unsubscribeExpiry: (() => void) | null = null;

beforeEach(() => {
  sessionStorage.clear();
  clearSession();
  expiryCalls = 0;
  unsubscribeExpiry = onSessionExpired(() => {
    expiryCalls += 1;
  });
});

afterEach(() => {
  unsubscribeExpiry?.();
  unsubscribeExpiry = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearSession();
  sessionStorage.clear();
});

function refreshCalls(calls: Array<{ path: string }>): number {
  return calls.filter((call) => call.path === "/api/v1/auth/refresh").length;
}

describe("session recovery", () => {
  it("recovers a protected current-user request after login", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "GET /api/v1/users/me": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json(USER)
          : json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });

    await expect(authApi.getCurrentUser(OLD.access_token)).resolves.toMatchObject({ id: USER.id });
    expect(refreshCalls(calls)).toBe(1);
  });

  it.each(["caller", "session", "timeout"] as const)(
    "preserves %s cancellation during an HTTP error body",
    async (reason) => {
      saveSession(OLD);
      vi.useFakeTimers();
      const caller = new AbortController();
      const before = [getAccessToken(), getRefreshToken()];
      vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) =>
        new Response(new ReadableStream({
          start(controller) {
            init.signal?.addEventListener("abort", () => {
              controller.error(new DOMException("aborted", "AbortError"));
            }, { once: true });
          },
        }), { status: 500 })));
      const pending = authorizedRequest("/api/v1/reads", OLD.access_token, {
        signal: caller.signal,
      }).catch((error: unknown) => error);
      await Promise.resolve();
      await Promise.resolve();
      if (reason === "caller") caller.abort();
      else if (reason === "session") clearSession();
      else await vi.advanceTimersByTimeAsync(30_000);

      expect(classifyError(await pending).kind).toBe(reason === "timeout" ? "timeout" : "cancelled");
      if (reason !== "session") {
        expect([getAccessToken(), getRefreshToken()]).toEqual(before);
      }
    },
  );

  it("refreshes an expired access token and retries the protected request once", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "GET /api/v1/reads": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json([readPayload()])
          : json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });

    const response = await authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" });

    expect(await response.json()).toHaveLength(1);
    expect(getAccessToken()).toBe(FRESH.access_token);
    expect(getRefreshToken()).toBe(FRESH.refresh_token);
    expect(refreshCalls(calls)).toBe(1);
    expect(calls.find((call) => call.path === "/api/v1/auth/refresh")?.body).toEqual({
      refresh_token: OLD.refresh_token,
    });
    expect(
      calls.filter((call) => call.path === "/api/v1/reads").map((call) => call.headers.get("Authorization")),
    ).toEqual(["Bearer old-access", "Bearer fresh-access"]);
  });

  it("shares one refresh between simultaneous 401s", async () => {
    saveSession(OLD);
    let refreshStarted = false;
    let releaseRefresh: (() => void) | null = null;
    const { calls } = mockFetch({
      "GET /api/v1/reads": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json([])
          : json({ error: "unauthorized" }, 401),
      "GET /api/v1/images": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json([])
          : json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => {
        refreshStarted = true;
        return new Promise<Response>((resolve) => {
          releaseRefresh = () => resolve(json(FRESH));
        });
      },
    });

    const reads = authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" });
    const images = authorizedRequest("/api/v1/images", OLD.access_token, { method: "GET" });

    await vi.waitFor(() => expect(refreshStarted).toBe(true));
    await flush();
    expect(refreshCalls(calls)).toBe(1);

    releaseRefresh!();
    await Promise.all([reads, images]);

    expect(refreshCalls(calls)).toBe(1);
    expect(getAccessToken()).toBe(FRESH.access_token);
  });

  it("retries with the current access token when another request already rotated it", async () => {
    saveSession(OLD);
    let releaseExpiredReads: (() => void) | null = null;
    let oldReadsCalls = 0;
    const { calls } = mockFetch({
      "GET /api/v1/reads": (call) => {
        if (call.headers.get("Authorization") === "Bearer fresh-access") {
          return json([readPayload()]);
        }
        oldReadsCalls += 1;
        if (oldReadsCalls === 1) {
          return new Promise<Response>((resolve) => {
            releaseExpiredReads = () => resolve(json({ error: "unauthorized" }, 401));
          });
        }
        return json({ error: "unauthorized" }, 401);
      },
      "GET /api/v1/images": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json([])
          : json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });

    const pending = authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" });
    await flush();

    await authorizedRequest("/api/v1/images", OLD.access_token, { method: "GET" });
    releaseExpiredReads!();

    const response = await pending;

    expect(await response.json()).toHaveLength(1);
    expect(refreshCalls(calls)).toBe(1);
    expect(
      calls.filter((call) => call.path === "/api/v1/reads").map((call) => call.headers.get("Authorization")),
    ).toEqual(["Bearer old-access", "Bearer fresh-access"]);
  });

  it("keeps an unrelated same-session response when only the tokens rotate", async () => {
    saveSession(OLD);
    const sessionId = getSessionSnapshot()!.id;
    let releaseReads: (() => void) | null = null;
    mockFetch({
      "GET /api/v1/reads": () =>
        new Promise<Response>((resolve) => {
          releaseReads = () => resolve(json([readPayload()]));
        }),
      "GET /api/v1/images": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json([])
          : json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });

    const pending = authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" });
    await flush();
    await authorizedRequest("/api/v1/images", OLD.access_token, { method: "GET" });

    expect(getSessionSnapshot()?.id).toBe(sessionId);
    releaseReads!();

    expect(await (await pending).json()).toHaveLength(1);
  });

  it("ends the session once when the retried protected requests are rejected again", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "GET /api/v1/reads": () => json({ error: "unauthorized" }, 401),
      "GET /api/v1/images": () => json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });

    const results = await Promise.allSettled([
      authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" }),
      authorizedRequest("/api/v1/images", OLD.access_token, { method: "GET" }),
    ]);
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));

    expect(errors).toHaveLength(2);
    expect(errors.some((error) => error instanceof SessionExpiredError)).toBe(true);
    expect(errors.every((error) => error instanceof SessionExpiredError || error instanceof SessionChangedError)).toBe(true);
    expect(expiryCalls).toBe(1);
    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(refreshCalls(calls)).toBe(1);
  });

  it("clears the session when the refresh token is explicitly rejected", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "GET /api/v1/reads": () => json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json({ error: "invalid_refresh_token" }, 401),
    });

    await expect(authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" }))
      .rejects.toBeInstanceOf(SessionExpiredError);

    expect(expiryCalls).toBe(1);
    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(refreshCalls(calls)).toBe(1);
    expect(calls.filter((call) => call.path === "/api/v1/reads")).toHaveLength(1);
  });

  for (const [description, refreshResponse] of [
    ["network", () => Promise.reject(new TypeError("offline"))],
    ["a 500", () => json({ error: "internal_error" }, 500)],
    ["a malformed success", () => json({ access_token: "incomplete" }, 200)],
  ] as Array<[string, () => Response | Promise<Response>]>) {
    it(`retains the tokens when refresh fails with ${description}`, async () => {
      saveSession(OLD);
      const { calls } = mockFetch({
        "GET /api/v1/reads": () => json({ error: "unauthorized" }, 401),
        "POST /api/v1/auth/refresh": refreshResponse,
      });

      const error = await authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" }).catch(
        (reason: unknown) => reason,
      );

      expect(["network", "server", "invalid-response"]).toContain(classifyError(error).kind);
      expect(expiryCalls).toBe(0);
      expect(getAccessToken()).toBe(OLD.access_token);
      expect(getRefreshToken()).toBe(OLD.refresh_token);
      expect(refreshCalls(calls)).toBe(1);
      expect(calls.filter((call) => call.path === "/api/v1/reads")).toHaveLength(1);
    });
  }

  it("does not let a refresh landing after logout restore the session", async () => {
    saveSession(OLD);
    const sessionId = getSessionSnapshot()!.id;
    let releaseRefresh: (() => void) | null = null;
    mockFetch({
      "GET /api/v1/reads": () => json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () =>
        new Promise<Response>((resolve) => {
          releaseRefresh = () => resolve(json(FRESH));
        }),
    });

    const pending = authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" });
    await vi.waitFor(() => expect(releaseRefresh).not.toBeNull());

    clearSession(sessionId);
    releaseRefresh!();

    await expect(pending).rejects.toBeInstanceOf(SessionChangedError);
    expect(getAccessToken()).toBeNull();
    expect(expiryCalls).toBe(0);
  });

  it("does not let a late refresh of an old session overwrite a newer login", async () => {
    saveSession(OLD);
    const sessionId = getSessionSnapshot()!.id;
    let releaseRefresh: (() => void) | null = null;
    mockFetch({
      "GET /api/v1/reads": () => json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () =>
        new Promise<Response>((resolve) => {
          releaseRefresh = () => resolve(json(FRESH));
        }),
    });

    const pending = authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" });
    await vi.waitFor(() => expect(releaseRefresh).not.toBeNull());

    clearSession(sessionId);
    saveSession(NEW, { replace: true });
    releaseRefresh!();

    await expect(pending).rejects.toBeInstanceOf(SessionChangedError);
    expect(getAccessToken()).toBe(NEW.access_token);
    expect(getRefreshToken()).toBe(NEW.refresh_token);
    expect(expiryCalls).toBe(0);
  });

  it("does not let a response of an old session clear a newer login", async () => {
    saveSession(OLD);
    let releaseOldResponse: (() => void) | null = null;
    const { calls } = mockFetch({
      "GET /api/v1/reads": () =>
        new Promise<Response>((resolve) => {
          releaseOldResponse = () => resolve(json({ error: "unauthorized" }, 401));
        }),
    });

    const pending = authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" });
    await flush();

    saveSession(NEW, { replace: true });
    releaseOldResponse!();

    await expect(pending).rejects.toBeInstanceOf(SessionChangedError);
    expect(getAccessToken()).toBe(NEW.access_token);
    expect(refreshCalls(calls)).toBe(0);
    expect(expiryCalls).toBe(0);
  });

  it("classifies a stalled request as a timeout without ending the session", async () => {
    saveSession(OLD);
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init: RequestInit = {}) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
              once: true,
            });
          }),
      ),
    );

    const pending = authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" }).catch(
      (reason: unknown) => reason,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await pending;

    expect(classifyError(error).kind).toBe("timeout");
    expect(getAccessToken()).toBe(OLD.access_token);
    expect(expiryCalls).toBe(0);
  });

  it("aborts a protected request as soon as the session ends", async () => {
    saveSession(OLD);
    const sessionId = getSessionSnapshot()!.id;
    let requestSignal: AbortSignal | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init: RequestInit = {}) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init.signal ?? undefined;
            requestSignal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
              once: true,
            });
          }),
      ),
    );

    const pending = authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" });
    await flush();

    expect(requestSignal?.aborted).toBe(false);
    clearSession(sessionId);

    await expect(pending).rejects.toBeInstanceOf(SessionChangedError);
    expect(requestSignal?.aborted).toBe(true);
  });

  it("neither refreshes nor replays a protected request that fails for another reason", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "GET /api/v1/reads": () => json({ error: "internal_error" }, 500),
    });

    await expect(authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" }))
      .rejects.toBeInstanceOf(ApiHttpError);

    expect(calls.filter((call) => call.path === "/api/v1/reads")).toHaveLength(1);
    expect(refreshCalls(calls)).toBe(0);
    expect(getAccessToken()).toBe(OLD.access_token);
  });

  it("does not recover a 401 that is not the auth middleware contract", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "GET /api/v1/reads": () => json({ error: "not_authorized_for_this" }, 401),
    });

    const error = await authorizedRequest("/api/v1/reads", OLD.access_token, { method: "GET" }).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(ApiHttpError);
    expect((error as ApiHttpError).code).toBe("not_authorized_for_this");
    expect(refreshCalls(calls)).toBe(0);
    expect(expiryCalls).toBe(0);
    expect(getAccessToken()).toBe(OLD.access_token);
  });
});

describe("safe request replay", () => {
  it("replays a mutation rejected by the auth middleware with the same string body", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "POST /api/v1/reads": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json(readPayload(), 201)
          : json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });

    const response = await authorizedRequest("/api/v1/reads", OLD.access_token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "x" }),
    });

    expect(await response.json()).toMatchObject({ id: "read-1" });
    const posts = calls.filter((call) => call.path === "/api/v1/reads");
    expect(posts).toHaveLength(2);
    expect(posts.map((call) => call.body)).toEqual([{ content: "x" }, { content: "x" }]);
  });

  it("replays a FormData upload because that body is still reusable", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "POST /api/v1/images": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json({ id: "image-1" }, 201)
          : json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });
    const form = new FormData();
    form.append("file", new File(["x"], "label.png", { type: "image/png" }));

    const response = await authorizedRequest("/api/v1/images", OLD.access_token, { method: "POST", body: form });

    expect(await response.json()).toEqual({ id: "image-1" });
    const posts = calls.filter((call) => call.path === "/api/v1/images");
    expect(posts).toHaveLength(2);
    expect(posts.every((call) => (call.body as FormData).get("file") instanceof File)).toBe(true);
  });

  it("does not replay a request whose body cannot be reused", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "POST /api/v1/reads": () => json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x"));
        controller.close();
      },
    });

    await expect(
      authorizedRequest("/api/v1/reads", OLD.access_token, {
        method: "POST",
        body: stream,
      } as RequestInit),
    ).rejects.toBeInstanceOf(ApiHttpError);

    expect(calls.filter((call) => call.path === "/api/v1/reads")).toHaveLength(1);
    expect(refreshCalls(calls)).toBe(0);
  });
});

describe("session restoration", () => {
  it("recovers an expired access token through the same protected request path", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "GET /api/v1/users/me": (call) =>
        call.headers.get("Authorization") === "Bearer fresh-access"
          ? json(USER)
          : json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => json(FRESH),
    });

    const user = await restoreUserSession();

    expect(user?.id).toBe(USER.id);
    expect(getAccessToken()).toBe(FRESH.access_token);
    expect(refreshCalls(calls)).toBe(1);
  });

  it("keeps the tokens and reports the failure when refresh is transient during restoration", async () => {
    saveSession(OLD);
    mockFetch({
      "GET /api/v1/users/me": () => json({ error: "unauthorized" }, 401),
      "POST /api/v1/auth/refresh": () => Promise.reject(new TypeError("offline")),
    });

    await expect(restoreUserSession()).rejects.toBeInstanceOf(ApiNetworkError);

    expect(getAccessToken()).toBe(OLD.access_token);
    expect(getRefreshToken()).toBe(OLD.refresh_token);
    expect(expiryCalls).toBe(0);
  });
});

describe("login", () => {
  it("does not interpret a login 401 as an expired session", async () => {
    saveSession(OLD);
    const { calls } = mockFetch({
      "POST /api/v1/auth/login": () => json({ error: "invalid_credentials" }, 401),
    });

    await expect(authApi.login("operator@example.test", "wrong")).rejects.toBeInstanceOf(ApiHttpError);

    expect(getAccessToken()).toBe(OLD.access_token);
    expect(expiryCalls).toBe(0);
    expect(refreshCalls(calls)).toBe(0);
  });
});
