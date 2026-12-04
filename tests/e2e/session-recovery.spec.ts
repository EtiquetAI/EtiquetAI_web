import { test, expect, API_ORIGIN, openLogin, restoreSession, tokens, user } from "./fixtures";

test("clears the local session at once and orders the next login after the slow logout", async ({ page, api }) => {
  await restoreSession(page);

  let releaseLogout: (() => void) | null = null;
  await page.route("**/api/v1/auth/logout", async (route) => {
    await new Promise<void>((resolve) => {
      releaseLogout = resolve;
    });
    await route.fulfill({ status: 204 });
  });

  await page.getByRole("button", { name: "Cerrar sesión", exact: true }).click();

  await expect(page.locator("#landingLoginButton")).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0);

  await page.locator("#landingLoginButton").click();
  await expect(page.locator("#email")).toBeFocused();
  await page.locator("#email").fill(user.email);
  await page.locator("#password").fill("test-password-123");
  await page.locator("#loginButton").click();

  await expect.poll(() => Boolean(releaseLogout)).toBe(true);
  await expect(page.locator("#loginButton")).toBeDisabled();
  expect(api.matching("POST", "/api/v1/auth/login")).toHaveLength(0);

  releaseLogout!();
  await expect(page.getByRole("heading", { name: "Escanear QR", exact: true })).toBeVisible();
  expect(api.matching("POST", "/api/v1/auth/login")).toHaveLength(1);
});

test("returns to login once when a protected request confirms the session expired", async ({ page, api }) => {
  await restoreSession(page);

  let refreshRequests = 0;
  await page.route("**/api/v1/reads*", async (route) => {
    api.expectResourceError(route.request().url(), "401");
    await route.fulfill({ status: 401, json: { error: "unauthorized" } });
  });
  await page.route("**/api/v1/auth/refresh", async (route) => {
    refreshRequests += 1;
    api.expectResourceError(route.request().url(), "401");
    await route.fulfill({ status: 401, json: { error: "invalid_refresh_token" } });
  });

  await page.getByRole("button", { name: "Resultados", exact: true }).click();

  await expect(page.locator("#loginError")).toHaveText(
    "Tu sesión expiró. Volvé a iniciar sesión para continuar.",
  );
  expect(refreshRequests).toBe(1);
  expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
});

test("keeps the tokens and explains a transient failure while restoring", async ({ page, api }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("access_token", "expired-access");
    sessionStorage.setItem("refresh_token", "test-refresh");
  });
  await page.route("**/api/v1/users/me", async (route) => {
    api.expectResourceError(route.request().url(), "401");
    await route.fulfill({ status: 401, json: { error: "unauthorized" } });
  });
  await page.route("**/api/v1/auth/refresh", async (route) => {
    api.expectResourceError(route.request().url(), "500");
    await route.fulfill({ status: 500, json: { error: "internal_error" } });
  });

  await page.goto("/");

  await expect(page.locator("#loginError")).toHaveText(
    "El servicio no está disponible temporalmente. Intentá nuevamente en unos momentos.",
  );
  await expect(page.locator("#email")).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("refresh_token"))).toBe("test-refresh");
});

test("recovers a protected401 immediately after login without blaming credentials", async ({ page, context, api }) => {
  await context.route(`${API_ORIGIN}/api/v1/users/me`, async (route) => {
    if (route.request().headers().authorization === `Bearer ${tokens.access_token}`) {
      api.expectResourceError(route.request().url(), "401");
      return route.fulfill({ status: 401, json: { error: "unauthorized" } });
    }
    return route.fallback();
  });
  await context.route(`${API_ORIGIN}/api/v1/auth/refresh`, (route) => route.fulfill({
    json: { ...tokens, access_token: "recovered-access", refresh_token: "rotated-refresh" },
  }));
  await openLogin(page);
  await page.locator("#loginButton").click();
  await expect(page.locator("#loginError")).toBeHidden();
  await expect(page.getByRole("button", { name: "Cerrar sesión", exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("access_token"))).toBe("recovered-access");
});

test("logout during camera permission cannot reactivate scanner controls", async ({ page }) => {
  await page.addInitScript(() => {
    const state = window as unknown as { resolveCamera: () => void; cameraRequested: boolean; cameraStopped: boolean };
    Object.defineProperty(navigator, "mediaDevices", { value: {
      getUserMedia: () => new Promise((resolve) => {
        state.cameraRequested = true;
        state.resolveCamera = () => resolve({
          getTracks: () => [{ stop: () => { state.cameraStopped = true; } }],
        });
      }),
    } });
  });
  await restoreSession(page);
  await page.locator("#startBtn").click();
  await page.waitForFunction(() => (window as unknown as { cameraRequested: boolean }).cameraRequested);
  await page.getByRole("button", { name: "Cerrar sesión", exact: true }).click();
  await page.evaluate(() => (window as unknown as { resolveCamera: () => void }).resolveCamera());
  await page.waitForFunction(() => (window as unknown as { cameraStopped: boolean }).cameraStopped);
  await expect(page.locator("#stopBtn")).toBeDisabled();
  await expect(page.locator("#scannerStatus")).toHaveText("Cámara detenida. Iniciá para leer un código.");
});
