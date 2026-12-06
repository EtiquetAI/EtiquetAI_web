import type { LabelRead } from "../../src/api/reads.js";
import { test, expect, ocrRead, pngFile, restoreSession } from "./fixtures";

const reviewRead: LabelRead = {
  ...ocrRead,
  direccion: "Av. Rivadavia 4521",
  qr_raw: "AR123456789|1424",
  qr_tracking: "AR123456789",
  qr_codigo_postal: "1424",
  validation_status: "REVIEW",
  issues: ["postal_code_mismatch", "low_confidence_destinatario", "some_future_code"],
  confidence: { destinatario: 0.42, tracking: 0.93, codigo_postal: 0.71 },
  engine: "tesseract",
  ocr_text: "DESTINATARIO: ANA TEST\nCP: 2000",
};

function idsPolls(api: { matching: (method: string, path: string) => import("@playwright/test").Request[] }) {
  return api.matching("GET", "/api/v1/images").filter((request) => new URL(request.url()).searchParams.has("ids"));
}

test("follows an image from the queue until the OCR has read it", async ({ page, api }) => {
  api.ocrStates = [
    { ocr_status: "queued" },
    { ocr_status: "done", validation_status: "REVIEW", ocr_engine: "tesseract" },
  ];
  api.ocrResult = { ...reviewRead };
  await restoreSession(page);
  await page.getByRole("button", { name: "Ingresar imagen", exact: true }).click();
  await page.locator("#imageInput").setInputFiles(pngFile);

  await expect(page.locator("#uploadedList")).toContainText("Esperando OCR…");
  await expect(page.locator("#uploadedList")).toContainText("Leída · revisar", { timeout: 15000 });
  await expect(page.locator("#uploadedList .uploaded-item-ocr")).toHaveAttribute("data-ocr-status", "done");

  const polls = idsPolls(api);
  expect(polls.length).toBe(2);
  expect(new URL(polls[0].url()).searchParams.get("ids")).toBe("image-test");
});

test("stops following an image as soon as the OCR gives up on it", async ({ page, api }) => {
  api.ocrStates = [{ ocr_status: "failed", validation_status: "REJECTED", ocr_error: "tesseract exploded" }];
  await restoreSession(page);
  await page.getByRole("button", { name: "Ingresar imagen", exact: true }).click();
  await page.locator("#imageInput").setInputFiles(pngFile);

  await expect(page.locator("#uploadedList")).toContainText("El OCR falló");
  await expect(page.locator("#uploadedList .uploaded-item-ocr")).toHaveAttribute(
    "title",
    "El OCR no pudo completar el procesamiento de esta imagen.",
  );
  await expect(page.locator("#uploadedList")).not.toContainText("tesseract exploded");
  await page.waitForTimeout(3500);
  expect(idsPolls(api)).toHaveLength(1);
});

test("tells apart an image the queue never received", async ({ page, api }) => {
  api.ocrStates = [{ ocr_status: "not_queued", ocr_error: "the image could not be queued for OCR" }];
  await restoreSession(page);
  await page.getByRole("button", { name: "Ingresar imagen", exact: true }).click();
  await page.locator("#imageInput").setInputFiles(pngFile);

  await expect(page.locator("#uploadedList")).toContainText("No se pudo encolar");
  expect(idsPolls(api)).toHaveLength(1);
});

test("reports an image that was read but is not a shipping label", async ({ page, api }) => {
  api.ocrStates = [{ ocr_status: "done", validation_status: "REJECTED" }];
  await restoreSession(page);
  await page.getByRole("button", { name: "Ingresar imagen", exact: true }).click();
  await page.locator("#imageInput").setInputFiles(pngFile);

  await expect(page.locator("#uploadedList")).toContainText("Sin etiqueta legible");
  expect(idsPolls(api)).toHaveLength(1);
});

test("resumes following images that were still waiting when the session started", async ({ page, api }) => {
  api.images = [
    {
      id: "image-test", filename: "label.png", mime_type: "image/png", size_bytes: 68,
      status: "processed", created_at: ocrRead.created_at, ocr_status: "queued",
    },
  ];
  api.ocrStates = [
    { ocr_status: "queued" },
    { ocr_status: "done", validation_status: "OK" },
  ];
  await restoreSession(page);
  await page.getByRole("button", { name: "Ingresar imagen", exact: true }).click();

  await expect(page.locator("#uploadedList")).toContainText("Leída", { timeout: 15000 });
  expect(idsPolls(api).length).toBeGreaterThanOrEqual(2);
});

test("shows the verdict, the address and a collapsed explanation for each reading", async ({ page, api }) => {
  api.reads = [{ ...reviewRead }];
  let evidenceQuery: string | null = null;
  await page.route(/\/api\/v1\/reads\/read-test\?include_evidence=true$/, (route) => {
    evidenceQuery = new URL(route.request().url()).searchParams.get("include_evidence");
    return route.fulfill({ status: 200, json: reviewRead });
  });
  await restoreSession(page);
  await page.getByRole("button", { name: "Resultados", exact: true }).click();

  const row = page.locator("#resultsTableBody").getByRole("row");
  await expect(row).toHaveCount(1);
  await expect(row.locator(".status-badge")).toHaveText("Revisar");
  await expect(row.locator(".status-badge")).toHaveAttribute("data-status", "REVIEW");
  await expect(page.getByRole("cell", { name: "Av. Rivadavia 4521", exact: true })).toBeVisible();

  const toggle = page.getByRole("button", { name: "Ver detalle del resultado 1", exact: true });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();

  await expect(page.locator("#resultsTableBody").getByRole("row")).toHaveCount(2);
  const detail = page.locator(".result-detail");
  await expect(detail).toContainText("El código postal leído no coincide con el del QR.");
  await expect(detail).toContainText("La lectura de «Destinatario» tiene poca confianza.");
  await expect(detail).toContainText("Motivo no reconocido.");
  await expect(detail).not.toContainText("some_future_code");
  await expect(detail.locator(".confidence-item.is-low")).toContainText("42%");
  await expect(detail.locator(".confidence-item.is-high")).toContainText("93%");
  await expect(detail).toContainText("Datos logísticos");
  await expect(detail).toContainText("QR interpretado");
  await expect(detail).not.toContainText("AR123456789|1424");
  await expect(detail).not.toContainText("DESTINATARIO: ANA TEST");

  const evidence = detail.locator("details.result-evidence");
  await expect(evidence).toHaveJSProperty("open", false);
  await evidence.locator("summary").click();
  await expect(evidence).toContainText("AR123456789|1424");
  await expect(evidence).toContainText("DESTINATARIO: ANA TEST");
  expect(evidenceQuery).toBe("true");

  await page.getByRole("button", { name: "Ocultar detalle del resultado 1", exact: true }).click();
  await expect(page.locator("#resultsTableBody").getByRole("row")).toHaveCount(1);
});

test("never exposes an anonymized unknown JSON payload in the list, the table or hidden attributes", async ({ page, api }) => {
  const payload = '{"id":"12345678901","sender_id":123456789,"hash_code":"hash-example","security_digit":"0"}';
  api.images = [{
    id: "image-test", filename: "label.png", mime_type: "image/png", size_bytes: 68,
    status: "processed", created_at: ocrRead.created_at, ocr_status: "done", validation_status: "REVIEW",
    qr_content: payload,
  } as unknown as (typeof api.images)[number]];
  const unknownRead = {
    ...ocrRead,
    content: payload,
    qr_raw: payload,
    ocr_text: "OCR-ORIGINAL-SECRET",
    destino: null,
    codigo_postal: null,
    destinatario: null,
    tracking: null,
    direccion: null,
    validation_status: "REVIEW",
    issues: ["qr_only"],
    qr_detected: true,
  } as unknown as LabelRead;
  api.reads = [unknownRead];
  await page.route(/\/api\/v1\/reads\/read-test\?include_evidence=true$/, (route) =>
    route.fulfill({ status: 200, json: unknownRead }));
  await restoreSession(page);

  await page.getByRole("button", { name: "Ingresar imagen", exact: true }).click();
  const list = page.locator("#uploadedList");
  await expect(list).toContainText("QR detectado");
  await expect(list).toContainText("Almacenada");
  await expect(list).not.toContainText(payload);
  await expect(list).not.toContainText("hash-example");
  await expect(page.locator('[title*="hash-example"], [aria-label*="hash-example"]')).toHaveCount(0);

  await page.getByRole("button", { name: "Resultados", exact: true }).click();
  const body = page.locator("#resultsTableBody");
  await expect(body.getByRole("row")).toHaveCount(1);
  await expect(body).not.toContainText(payload);
  await expect(body).not.toContainText("OCR-ORIGINAL-SECRET");
  await expect(page.locator("#resultsTableBody .col-content")).toHaveText("—");
  await expect(page.locator('[title*="hash-example"], [aria-label*="hash-example"]')).toHaveCount(0);

  await page.getByRole("button", { name: "Ver detalle del resultado 1", exact: true }).click();
  const detail = page.locator(".result-detail");
  await expect(detail).toContainText("Datos logísticos");
  await expect(detail).toContainText("QR interpretado");
  await expect(detail).not.toContainText(payload);
  await expect(detail).not.toContainText("OCR-ORIGINAL-SECRET");
  const evidence = detail.locator("details.result-evidence");
  await expect(evidence).toHaveJSProperty("open", false);
  await evidence.locator("summary").click();
  await expect(evidence).toContainText(payload);
  await expect(evidence).toContainText("OCR-ORIGINAL-SECRET");
  await expect(body.locator("tr").first()).not.toContainText(payload);
});

test("shows no verdict for a reading nobody has judged, yet lets a person open it to review", async ({ page, api }) => {
  api.reads = [{ ...ocrRead }];
  await restoreSession(page);
  await page.getByRole("button", { name: "Resultados", exact: true }).click();

  await expect(page.locator("#resultsTableBody .status-badge")).toHaveText("—");
  // An image reading can always be checked and corrected, whatever the OCR said about it.
  await expect(page.getByRole("button", { name: /detalle del resultado/ })).toHaveCount(1);
});

test("keeps the detail panel closed after a row is removed", async ({ page, api }) => {
  api.reads = [{ ...reviewRead }];
  await restoreSession(page);
  await page.getByRole("button", { name: "Resultados", exact: true }).click();
  await page.getByRole("button", { name: "Ver detalle del resultado 1", exact: true }).click();
  await expect(page.locator(".result-detail")).toBeVisible();

  await page.getByRole("button", { name: "Borrar resultado 1", exact: true }).click();

  await expect(page.locator("#resultsCount")).toHaveText("0 etiquetas");
  await expect(page.locator(".result-detail")).toHaveCount(0);
});

test("puts the verdict, the address and the reasons in the Excel export", async ({ page, api }) => {
  api.reads = [{ ...reviewRead }];
  await restoreSession(page);
  await page.getByRole("button", { name: "Resultados", exact: true }).click();

  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "Descargar Excel" }).click();
  const download = await downloadEvent;
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const workbook = Buffer.concat(chunks).toString("utf8");

  for (const expected of [
    "Estado",
    "Motivos",
    "Dirección",
    "Revisar",
    "Av. Rivadavia 4521",
    "El código postal leído no coincide con el del QR.",
  ]) {
    expect(workbook, expected).toContain(expected);
  }
  expect(workbook).not.toContain("AR123456789|1424");
  expect(workbook).not.toContain("DESTINATARIO: ANA TEST");
  expect(workbook).not.toContain(">QR<");
});
