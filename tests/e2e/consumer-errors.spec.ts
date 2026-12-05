import type { LabelRead } from "../../src/api/reads.js";
import { test, expect, ocrRead, restoreSession } from "./fixtures";

const reviewRead: LabelRead = {
  ...ocrRead,
  direccion: "Av. Rivadavia 4521",
  validation_status: "REVIEW",
  review_status: "pending",
};

test("a failed first results query shows an error and a retry, never an empty success", async ({ page, api }) => {
  api.readsStatus = 500;
  await restoreSession(page);
  await page.getByRole("button", { name: "Resultados", exact: true }).click();

  const status = page.locator("#resultsTableStatus");
  await expect(status).toHaveClass(/is-error/);
  await expect(status).toContainText(/No se pudieron cargar|servicio no está disponible/);
  await expect(status).not.toContainText(/API request|status 500/);
  await expect(page.locator("#resultsCount")).not.toHaveText("0 etiquetas");
  await expect(page.locator("#resultsTableBody")).not.toContainText("La tabla está vacía.");

  const retry = page.locator("#resultsTableBody").getByRole("button", { name: "Reintentar", exact: true });
  await expect(retry).toBeVisible();

  api.readsStatus = 200;
  api.reads = [{ ...ocrRead }];
  await retry.click();

  await expect(page.locator("#resultsTableBody").getByRole("row")).toHaveCount(1);
  await expect(page.locator("#resultsCount")).toHaveText("1 etiqueta");
  await expect(status).toHaveText("");
});

test("a failed review save explains itself in Spanish and leaves the form usable", async ({ page, api }) => {
  api.reads = [{ ...reviewRead }];
  api.patchStatus = 500;
  await restoreSession(page);
  await page.getByRole("button", { name: "Resultados", exact: true }).click();
  await page.getByRole("button", { name: "Ver detalle del resultado 1", exact: true }).click();

  await page.locator("#review-read-test-destinatario").fill("ANA TESTA");
  await page.getByRole("button", { name: "Guardar correcciones", exact: true }).click();

  const state = page.locator(".review-state");
  await expect(state).not.toHaveText("");
  await expect(state).not.toContainText(/API request|HTTP 500|invalid_value|status 500/);
  await expect(page.getByRole("button", { name: "Guardar correcciones", exact: true })).toBeEnabled();
});
