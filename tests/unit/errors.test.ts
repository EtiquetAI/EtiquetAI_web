import { describe, expect, it } from "vitest";
import {
  ApiHttpError,
  ApiNetworkError,
  ApiResponseError,
  UserInputError,
  classifyError,
  errorMessage,
  readJson,
} from "../../src/api/errors.js";

describe("shared safe error policy", () => {
  it.each([
    [401, "invalid_token", "authentication"],
    [403, "forbidden", "permission"],
    [400, "invalid_request", "validation"],
    [404, "image_not_found", "not-found"],
    [409, "email_already_exists", "conflict"],
    [413, undefined, "file-too-large"],
    [400, "invalid_archive", "invalid-file"],
    [429, undefined, "rate-limit"],
    [500, "internal_error", "server"],
    [503, undefined, "server"],
  ] as const)("classifies HTTP %s (%s) without exposing its payload", (status, code, kind) => {
    const error = new ApiHttpError(status, code);
    expect(classifyError(error).kind).toBe(kind);
    expect(error.status).toBe(status);
    expect(error.code).toBe(code);
    expect(errorMessage(error)).not.toMatch(/API request|invalid_token|internal_error|undefined/);
  });

  it("distinguishes network, timeout, cancellation, invalid response and unknown errors", () => {
    expect(classifyError(new ApiNetworkError()).kind).toBe("network");
    expect(classifyError(new DOMException("secret URL", "TimeoutError")).kind).toBe("timeout");
    expect(classifyError(new DOMException("secret token", "AbortError")).kind).toBe("cancelled");
    expect(classifyError(new ApiResponseError()).kind).toBe("invalid-response");
    expect(classifyError(new Error("password=secret stack trace")).kind).toBe("unknown");
    expect(errorMessage(new Error("password=secret stack trace"), "No se pudo exportar.")).toBe("No se pudo exportar.");
    expect(errorMessage(new ApiHttpError(500, "password=secret"))).not.toContain("secret");
  });

  it("only displays explicitly trusted local validation messages", () => {
    expect(errorMessage(new UserInputError("Seleccioná una imagen."))).toBe("Seleccioná una imagen.");
    expect(errorMessage(new Error("Seleccioná una imagen."))).not.toBe("Seleccioná una imagen.");
  });

  it("classifies malformed successful JSON as an invalid response, not connectivity", async () => {
    await expect(readJson(new Response("<html>internal details</html>"))).rejects.toBeInstanceOf(ApiResponseError);
    expect(await readJson(new Response('{"ok":true}'))).toEqual({ ok: true });
  });
});
