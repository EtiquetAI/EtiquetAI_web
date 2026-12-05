/**
 * Consumer-facing failure behaviour, pinned before the fixes:
 *  - a failed first query was drawn as a successful empty table with zero labels;
 *  - a failed refresh replaced the real error with an English technical message;
 *  - cancelled or account-changed work still wrote into the new account's UI;
 *  - OCR polling kept timers and late callbacks alive after a cancel;
 *  - QR persistence failures were reported as if the code had been saved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiHttpError,
  ApiResponseError,
  SessionExpiredError,
  errorMessage,
  UserInputError,
} from "../../src/api/errors.js";
import { imagesApi, type UploadedImage } from "../../src/api/images.js";
import { metricsApi, type MetricsSummary } from "../../src/api/metrics.js";
import { readsApi, type LabelRead, type ReadPage } from "../../src/api/reads.js";
import { App } from "../../src/App.js";
import { Scanner } from "../../src/abstracts/Scanner.js";
import { QRCodeStorage } from "../../src/abstracts/QRCodeStorage.js";
import { APICodeReporter } from "../../src/implementations/APICodeReporter.js";
import { BrowserCameraScanner } from "../../src/implementations/BrowserCameraScanner.js";
import { LocalStorageQRCodeStorage } from "../../src/implementations/LocalStorageQRCodeStorage.js";
import { MetricsPanel } from "../../src/metrics/MetricsPanel.js";
import { OcrWatcher } from "../../src/ocr/OcrWatcher.js";
import { describeIssue } from "../../src/results/status.js";
import { createReviewForm } from "../../src/results/ReviewForm.js";
import { ResultsTable } from "../../src/results/ResultsTable.js";
import { UploadPanel } from "../../src/upload/UploadPanel.js";
import { parseImageForTest } from "./parse.js";
import { flush, imagePayload, json, mockFetch, mountApp, readPayload } from "./helpers.js";

const token = () => "tok";

beforeEach(() => {
  mountApp();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function readOf(overrides: Record<string, unknown> = {}): LabelRead {
  return parseImageForTest(readPayload(overrides));
}

function imageOf(overrides: Record<string, unknown> = {}): UploadedImage {
  return imagePayload(overrides) as unknown as UploadedImage;
}

const summary: MetricsSummary = {
  images: { total: 2, byOcrStatus: { done: 2 } },
  reads: {
    total: 2,
    byValidation: { OK: 1, REVIEW: 1 },
    byReview: { pending: 1, corrected: 1 },
    reviewed: 1,
    corrected: 1,
    correctionRate: 1,
    needsAttentionRate: 0.5,
    correctedByField: { destinatario: 1 },
  },
  timing: { processed: 2, avgSeconds: 4.5, imagesPerMinute: 10 },
};

const resultsStatus = () => document.getElementById("resultsTableStatus")!;
const resultsCount = () => document.getElementById("resultsCount")!;
const resultsBody = () => document.getElementById("resultsTableBody")!;

describe("API consumers", () => {
  it("turns a malformed successful answer into the shared invalid-response error", async () => {
    mockFetch({ "GET /api/v1/images": () => new Response("<html>stack trace</html>") });
    const error = await imagesApi.listImages("t").catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ApiResponseError);
    expect(errorMessage(error)).toMatch(/No se pudo interpretar/);
    expect(errorMessage(error)).not.toMatch(/stack trace|JSON|Unexpected/i);
  });

  it("refuses a successful answer with the wrong shape through the shared error type", async () => {
    mockFetch({ "GET /api/v1/reads": () => json({ reads: [] }) });
    await expect(readsApi.listReads("t")).rejects.toBeInstanceOf(ApiResponseError);
  });

  it("classifies a malformed metrics answer through the shared error type", async () => {
    mockFetch({ "GET /api/v1/metrics/summary": () => json({ images: {} }) });
    await expect(metricsApi.getMetricsSummary("t")).rejects.toBeInstanceOf(ApiResponseError);
  });
});

describe("initial results", () => {
  it("shows an initial error with a retry instead of a successful empty table", async () => {
    vi.spyOn(readsApi, "listReadsPage").mockRejectedValueOnce(new ApiHttpError(500));
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    expect(resultsStatus().classList.contains("is-error")).toBe(true);
    expect(resultsStatus().textContent).toMatch(/No se pudieron cargar|servicio no está disponible/);
    expect(resultsStatus().textContent).not.toMatch(/API request|status 500|failed/);
    expect(resultsCount().textContent).toBe("—");
    expect(resultsBody().textContent).toContain("No se pudieron cargar los resultados.");
    expect(resultsBody().textContent).not.toContain("La tabla está vacía.");
    expect(resultsBody().querySelector("button")?.textContent).toContain("Reintentar");
    expect((document.getElementById("refreshResultsButton") as HTMLButtonElement).disabled).toBe(false);
  });

  it("recovers through the visible retry", async () => {
    const list = vi.spyOn(readsApi, "listReadsPage").mockRejectedValueOnce(new ApiHttpError(500));
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    list.mockResolvedValueOnce({ reads: [readOf()], total: 1 });
    resultsBody().querySelector<HTMLButtonElement>("button")!.click();
    await flush();

    expect(resultsCount().textContent).toBe("1 etiqueta");
    expect(resultsBody().textContent).toContain("MARIA GOMES");
    expect(resultsStatus().textContent).toBe("");
  });

  it("only presents zero labels once a query succeeded", async () => {
    vi.spyOn(readsApi, "listReadsPage").mockResolvedValueOnce({ reads: [], total: 0 });
    const table = new ResultsTable({ getAccessToken: token });

    expect(resultsCount().textContent).toBe("—");
    await table.refresh();

    expect(resultsCount().textContent).toBe("0 etiquetas");
    expect(resultsStatus().textContent).toContain("Todavía no hay etiquetas guardadas.");
  });
});

describe("a failed refresh", () => {
  it("keeps the loaded rows and totals and says they could not be updated", async () => {
    const list = vi.spyOn(readsApi, "listReadsPage").mockResolvedValueOnce({ reads: [readOf()], total: 41 });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    const before = resultsBody().querySelector("tr");

    list.mockRejectedValueOnce(new ApiHttpError(500));
    await table.refresh();

    expect(resultsBody().querySelector("tr")).toBe(before);
    expect(resultsCount().textContent).toBe("1 etiqueta");
    expect(resultsStatus().classList.contains("is-error")).toBe(true);
    expect(resultsStatus().textContent).toMatch(/No se pudieron actualizar/);
    expect(resultsStatus().textContent).not.toMatch(/API request|status 500/);
    expect((document.getElementById("refreshResultsButton") as HTMLButtonElement).disabled).toBe(false);
  });

  it("says nothing for a cancelled or expired session", async () => {
    vi.spyOn(readsApi, "listReadsPage").mockRejectedValueOnce(new SessionExpiredError());
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    expect(resultsStatus().textContent).toBe("");
    expect(resultsStatus().classList.contains("is-error")).toBe(false);
    expect(resultsCount().textContent).toBe("—");
    expect((document.getElementById("refreshResultsButton") as HTMLButtonElement).disabled).toBe(false);
  });

  it("drops an error that belongs to the account that was signed out", async () => {
    const pending = deferred<ReadPage>();
    vi.spyOn(readsApi, "listReadsPage").mockReturnValueOnce(pending.promise);
    const table = new ResultsTable({ getAccessToken: token });
    const refreshing = table.refresh();

    table.reset();
    pending.reject(new ApiHttpError(500));
    await refreshing;

    expect(resultsStatus().textContent).toBe("");
    expect(resultsCount().textContent).toBe("—");
  });
});

describe("deleting and exporting", () => {
  it("cancels the OCR only after the server confirmed the deletion", async () => {
    vi.spyOn(readsApi, "listReadsPage").mockResolvedValueOnce({ reads: [readOf()], total: 1 });
    const onCleared = vi.fn();
    const table = new ResultsTable({ getAccessToken: token, onCleared });
    await table.refresh();

    const deletion = deferred<void>();
    vi.spyOn(readsApi, "deleteAllReads").mockReturnValueOnce(deletion.promise);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    (document.getElementById("clearResultsButton") as HTMLButtonElement).click();
    await flush();

    expect(onCleared).not.toHaveBeenCalled();
    expect(resultsCount().textContent).toBe("1 etiqueta");

    deletion.resolve();
    await flush();

    expect(onCleared).toHaveBeenCalledTimes(1);
    expect(resultsCount().textContent).toBe("0 etiquetas");
  });

  it("does not download a file that arrived after the account was reset", async () => {
    vi.spyOn(readsApi, "listReadsPage").mockResolvedValueOnce({ reads: [readOf()], total: 1 });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const exportRequest = deferred<LabelRead[]>();
    vi.spyOn(readsApi, "listAllReads").mockReturnValueOnce(exportRequest.promise);

    (document.getElementById("exportXlsxButton") as HTMLButtonElement).click();
    await flush();
    table.reset();
    exportRequest.resolve([readOf()]);
    await flush();
    await flush();

    expect(download).not.toHaveBeenCalled();
    expect(resultsStatus().textContent).toBe("");
  });
});

describe("metrics failures", () => {
  it("keeps the figures it already had and explains a failed refresh", async () => {
    const request = vi.spyOn(metricsApi, "getMetricsSummary").mockResolvedValueOnce(summary);
    const panel = new MetricsPanel({ getAccessToken: token });
    await panel.refresh();
    const body = document.getElementById("metricsBody")!;
    const before = body.children.length;

    request.mockRejectedValueOnce(new ApiHttpError(500));
    await panel.refresh();

    expect(body.children.length).toBe(before);
    const status = document.getElementById("metricsStatus")!;
    expect(status.classList.contains("is-error")).toBe(true);
    expect(status.textContent).toMatch(/No se pudieron actualizar las métricas/);
    expect(status.textContent).not.toMatch(/API request|status 500/);
    expect((document.getElementById("refreshMetricsButton") as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not draw the figures of the previous account after a reset", async () => {
    const pending = deferred<MetricsSummary>();
    vi.spyOn(metricsApi, "getMetricsSummary").mockReturnValueOnce(pending.promise);
    const panel = new MetricsPanel({ getAccessToken: token });
    const refreshing = panel.refresh();
    const period = document.getElementById("metricsPeriod") as HTMLSelectElement;
    expect(period.disabled).toBe(true);

    panel.reset();
    expect(period.disabled).toBe(false);
    pending.resolve(summary);
    await refreshing;

    expect(document.getElementById("metricsBody")!.children.length).toBe(0);
    expect(document.getElementById("metricsStatus")!.textContent).toBe("");
  });
});

describe("review save errors", () => {
  function formFor(overrides: Record<string, unknown> = {}) {
    const read = readOf(overrides);
    const onSaved = vi.fn();
    const form = createReviewForm(read, { getAccessToken: token, onSaved });
    document.body.appendChild(form);
    const name = form.querySelector<HTMLInputElement>('input[name="destinatario"]')!;
    name.value = "MARIA GOMEZ";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    return { form, onSaved };
  }

  it("shows a safe Spanish message for a server failure and leaves the form usable", async () => {
    vi.spyOn(readsApi, "updateRead").mockRejectedValueOnce(new ApiHttpError(500));
    const { form, onSaved } = formFor();

    form.requestSubmit();
    await flush();

    const state = form.querySelector(".review-state")!;
    expect(onSaved).not.toHaveBeenCalled();
    expect(state.textContent).toMatch(/servicio no está disponible/);
    expect(state.textContent).not.toMatch(/API request|HTTP 500|status/);
    expect(form.querySelector<HTMLButtonElement>(".review-save")!.disabled).toBe(false);
  });

  it("never displays an unknown message, even a trusted-looking one", async () => {
    vi.spyOn(readsApi, "updateRead").mockRejectedValueOnce(new Error("password=secret"));
    const { form } = formFor();

    form.requestSubmit();
    await flush();

    const state = form.querySelector(".review-state")!;
    expect(state.textContent).not.toContain("password=secret");
    expect(state.textContent).toBe("No se pudo guardar el cambio.");
  });

  it("stays silent when the session expired", async () => {
    vi.spyOn(readsApi, "updateRead").mockRejectedValueOnce(new SessionExpiredError());
    const notify = vi.fn();
    const read = readOf();
    const form = createReviewForm(read, { getAccessToken: token, onSaved: vi.fn(), notify });
    document.body.appendChild(form);
    const name = form.querySelector<HTMLInputElement>('input[name="destinatario"]')!;
    name.value = "MARIA GOMEZ";
    name.dispatchEvent(new Event("input", { bubbles: true }));

    form.requestSubmit();
    await flush();

    expect(form.querySelector(".review-state")!.textContent).toBe("");
    expect(notify).not.toHaveBeenCalled();
    expect(form.querySelector<HTMLButtonElement>(".review-save")!.disabled).toBe(false);
  });
});

describe("following the OCR after cancellation", () => {
  function handlers() {
    return { onImages: vi.fn(), onReads: vi.fn(), onError: vi.fn(), onTimeout: vi.fn() };
  }

  it("clears the sleep timer when it is cancelled", async () => {
    vi.useFakeTimers();
    vi.spyOn(imagesApi, "listImagesByIDs").mockResolvedValue([imageOf({ ocr_status: "queued" })]);
    vi.spyOn(readsApi, "listReadsForImages").mockResolvedValue([]);
    const watcher = new OcrWatcher({ getAccessToken: token, handlers: handlers() });
    const watching = watcher.watch(["image-1"]);
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBeGreaterThan(0);
    watcher.cancel();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(10_000);
    await watching;
  });

  it("does not deliver an answer that arrived after the cancel", async () => {
    const pending = deferred<UploadedImage[]>();
    vi.spyOn(imagesApi, "listImagesByIDs").mockReturnValueOnce(pending.promise);
    vi.spyOn(readsApi, "listReadsForImages").mockResolvedValue([]);
    const h = handlers();
    const watcher = new OcrWatcher({ getAccessToken: token, handlers: h });
    const watching = watcher.watch(["image-1"]);
    await flush();

    watcher.cancel();
    pending.resolve([imageOf({ ocr_status: "done" })]);
    await watching;

    expect(h.onImages).not.toHaveBeenCalled();
    expect(h.onReads).not.toHaveBeenCalled();
    expect(h.onTimeout).not.toHaveBeenCalled();
  });

  it("ignores the callbacks of a watch replaced by a new one", async () => {
    const first = deferred<UploadedImage[]>();
    const list = vi.spyOn(imagesApi, "listImagesByIDs").mockReturnValueOnce(first.promise);
    vi.spyOn(readsApi, "listReadsForImages").mockResolvedValue([]);
    const h = handlers();
    const watcher = new OcrWatcher({ getAccessToken: token, handlers: h });
    const watchingFirst = watcher.watch(["old"]);
    await flush();

    list.mockResolvedValueOnce([imageOf({ id: "new", ocr_status: "done" })]);
    const watchingSecond = watcher.watch(["new"]);
    first.resolve([imageOf({ id: "old", ocr_status: "done" })]);
    await Promise.all([watchingFirst, watchingSecond]);

    expect(h.onImages.mock.calls.flatMap((call) => call[0] as Array<{ id: string }>).map((image) => image.id)).toEqual(["new"]);
  });

  it("never shows a raw polling error", async () => {
    vi.useFakeTimers();
    vi.spyOn(imagesApi, "listImagesByIDs").mockRejectedValue(new Error("token=secret at poll.ts:42"));
    vi.spyOn(readsApi, "listReadsForImages").mockResolvedValue([]);
    const h = handlers();
    const watching = new OcrWatcher({ getAccessToken: token, handlers: h }).watch(["image-1"]);

    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await watching;

    expect(h.onError).toHaveBeenCalled();
    const message = String(h.onError.mock.calls[0]?.[0]);
    expect(message).not.toContain("secret");
    expect(message).toMatch(/No se pudo consultar el estado de las imágenes/);
  });

  it("stops silently when the session is no longer valid", async () => {
    vi.spyOn(imagesApi, "listImagesByIDs").mockRejectedValue(new SessionExpiredError());
    vi.spyOn(readsApi, "listReadsForImages").mockResolvedValue([]);
    const h = handlers();
    const watching = new OcrWatcher({ getAccessToken: token, handlers: h }).watch(["image-1"]);

    await watching;

    expect(h.onError).not.toHaveBeenCalled();
    expect(h.onTimeout).not.toHaveBeenCalled();
  });
});

describe("raw backend diagnostics", () => {
  function expectNoRaw(container: HTMLElement, values: string[]): void {
    const text = container.textContent ?? "";
    const html = container.innerHTML;
    for (const value of values) {
      expect(text).not.toContain(value);
      expect(html).not.toContain(value);
    }
    for (const element of Array.from(container.querySelectorAll<HTMLElement>("[title], [aria-label]"))) {
      const attributes = `${element.title} ${element.getAttribute("aria-label") ?? ""}`;
      for (const value of values) expect(attributes).not.toContain(value);
    }
  }

  it("never shows image error diagnostics, even hostile ones", async () => {
    mockFetch({
      "GET /api/v1/images": () =>
        json([
          imagePayload({
            status: "failed",
            ocr_status: "failed",
            ocr_error: "RAW-OCR-SECRET <script>alert(1)</script>",
            error_message: "RAW-ERROR-SECRET <img src=x onerror=alert(1)>",
          }),
        ]),
    });
    const panel = new UploadPanel({ getAccessToken: token });
    await panel.refresh();

    const list = document.getElementById("uploadedList")!;
    expectNoRaw(list, ["RAW-OCR-SECRET", "RAW-ERROR-SECRET"]);
    expect(list.textContent).toContain("El OCR falló");
    expect(list.textContent).toContain("Fallida");
    expect(list.textContent).toContain("No se pudo procesar esta imagen.");
  });

  it("never shows unknown issue codes as copy", async () => {
    mockFetch({
      "GET /api/v1/reads": () =>
        json([readPayload({ issues: ["postal_code_mismatch", "RAW-ISSUE-SECRET", "missing_internal_field"] })]),
      "GET /api/v1/images/image-1/file": () => new Response(new Blob(["img"]), { headers: { "Content-Type": "image/jpeg" } }),
    });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();

    const body = document.getElementById("resultsTableBody")!;
    expectNoRaw(body, ["RAW-ISSUE-SECRET", "internal_field"]);
    expect(body.textContent).toContain("Motivo no reconocido.");
    expect(body.textContent).toContain("El código postal leído no coincide con el del QR.");
    expect(describeIssue("RAW-ISSUE-SECRET")).toBe("Motivo no reconocido.");
    expect(describeIssue("missing_internal_field")).toBe("Motivo no reconocido.");
  });

  it("never shows an unknown batch rejection code", async () => {
    mockFetch({
      "POST /api/v1/images/batch": () =>
        json(
          {
            batch_id: "b-1",
            total: 1,
            accepted: [],
            rejected: [{ filename: "notas.txt", reason: "RAW-REJECT-SECRET <svg onload=alert(1)>" }],
          },
          201,
        ),
      "GET /api/v1/images": () => json([]),
    });
    new UploadPanel({ getAccessToken: token });
    const input = document.getElementById("imageInput") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [new File(["z"], "lote.zip", { type: "application/zip" })], configurable: true });
    input.dispatchEvent(new Event("change"));
    await flush();
    await flush();

    const report = document.getElementById("uploadBatchReport")!;
    expectNoRaw(report, ["RAW-REJECT-SECRET"]);
    expect(report.textContent).toContain("no se pudo procesar el archivo");
  });
});

describe("the QR scanner", () => {
  class FakeScanner extends Scanner {
    async start(): Promise<void> {}
    stop(): void {}
    emit(code: string): void {
      void this.onDetected?.(code);
    }
  }

  class FakeStorage extends QRCodeStorage {
    save = vi.fn(async (_code: string): Promise<void> => undefined);
    list = vi.fn(async (): Promise<string[]> => []);
  }

  it("keeps distinct codes while a previous server submission is pending", async () => {
    const scanner = new FakeScanner();
    const storage = new LocalStorageQRCodeStorage(() => "scan-test");
    const pending = deferred<void>();
    const onScan = vi.fn((code: string) => code === "CODE-A" ? pending.promise : Promise.resolve());
    new App(scanner, storage, onScan);
    scanner.emit("CODE-A");
    scanner.emit("CODE-B");
    scanner.emit("CODE-A");
    await flush();
    expect(await storage.list()).toEqual(["CODE-B", "CODE-A"]);
    expect(onScan.mock.calls.map(([code]) => code)).toEqual(["CODE-A", "CODE-B"]);
    pending.resolve();
    await flush();
    localStorage.removeItem("qr_scanner_detected_codes:scan-test");
  });

  it("still sends to the independent adapter when primary persistence fails", async () => {
    (document.getElementById("backendUrl") as HTMLInputElement).value = "https://adapter.example.test/qr";
    (document.getElementById("enableReport") as HTMLInputElement).checked = true;
    const scanner = new FakeScanner();
    const { calls } = mockFetch({ "POST /qr": () => new Response(null, { status: 204 }) });
    new App(scanner, new FakeStorage(), async () => { throw new ApiHttpError(500); });
    scanner.emit("CODE-A");
    await flush();
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.has("Authorization")).toBe(false);
    expect(document.getElementById("scannerStatus")!.textContent).toContain("no se pudo guardar en el servidor");
  });

  it("can restart before a cancelled camera permission request settles", async () => {
    const first = deferred<MediaStream>();
    const second = deferred<MediaStream>();
    const getUserMedia = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const video = document.getElementById("video") as HTMLVideoElement;
    vi.spyOn(video, "play").mockResolvedValue();
    vi.spyOn(video, "pause").mockImplementation(() => undefined);
    const stopped = vi.fn();
    const oldStream = { getTracks: () => [{ stop: stopped }] } as unknown as MediaStream;
    const newStream = { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
    const scanner = new BrowserCameraScanner(video, document.createElement("canvas"));
    const oldStart = scanner.start();
    scanner.stop();
    const newStart = scanner.start();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    second.resolve(newStream);
    await newStart;
    first.resolve(oldStream);
    await oldStart;
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBe(newStream);
    scanner.stop();
  });

  it("ignores camera startup completion after stop", async () => {
    const starting = deferred<void>();
    const scanner = new FakeScanner();
    vi.spyOn(scanner, "start").mockReturnValue(starting.promise);
    const app = new App(scanner, new FakeStorage());
    const start = document.getElementById("startBtn") as HTMLButtonElement;
    const stop = document.getElementById("stopBtn") as HTMLButtonElement;
    start.click();
    app.stop();
    starting.resolve();
    await flush();

    expect(start.disabled).toBe(false);
    expect(stop.disabled).toBe(true);
    expect(document.getElementById("scannerStatus")!.textContent)
      .toBe("Cámara detenida. Iniciá para leer un código.");
  });

  it("does not add a code locally when persistence was rejected", async () => {
    const scanner = new FakeScanner();
    const storage = new FakeStorage();
    storage.save.mockRejectedValueOnce(new Error("quota=secret"));
    new App(scanner, storage);
    await flush();
    storage.list.mockClear();

    scanner.emit("CODE-1");
    await flush();

    const status = document.getElementById("scannerStatus")!;
    expect(document.getElementById("codesList")!.textContent).not.toContain("CODE-1");
    expect(status.textContent).not.toContain("secret");
    expect(status.textContent).toMatch(/no se pudo guardar/i);
    expect(storage.list).not.toHaveBeenCalled();
  });

  it("never presents an opaque camera payload in the list or the scanner status", async () => {
    const scanner = new FakeScanner();
    const storage = new FakeStorage();
    storage.list.mockResolvedValue(['{"id":"12345678901","sender_id":123456789,"hash_code":"example"}']);
    new App(scanner, storage);
    await flush();

    scanner.emit("https://example.test/?token=secret");
    await flush();

    const page = document.body.textContent ?? "";
    expect(page).not.toContain("12345678901");
    expect(page).not.toContain("sender_id");
    expect(page).not.toContain("example.test");
    expect(page).not.toContain("token=secret");
    expect(document.getElementById("codesList")!.textContent).toContain("Código guardado en el detalle");
    expect(document.getElementById("scannerStatus")!.textContent).toBe("Código detectado y guardado en el detalle.");
  });

  it("only reports and lists a code once it was persisted", async () => {
    const scanner = new FakeScanner();
    const storage = new FakeStorage();
    const saved = deferred<void>();
    storage.save.mockReturnValueOnce(saved.promise);
    storage.list.mockResolvedValueOnce([]).mockResolvedValue(["CODE-1"]);
    new App(scanner, storage);
    await flush();

    scanner.emit("CODE-1");
    await flush();
    expect(document.getElementById("codesList")!.textContent).not.toContain("Código guardado en el detalle");
    expect(document.getElementById("scannerStatus")!.textContent).not.toContain("Código detectado");

    saved.resolve();
    await flush();
    expect(document.getElementById("codesList")!.textContent).toContain("Código guardado en el detalle");
    expect(document.getElementById("scannerStatus")!.textContent).toBe("Código detectado y guardado en el detalle.");
  });

  it("sends one mutation for a code the camera keeps seeing", async () => {
    const scanner = new FakeScanner();
    const storage = new FakeStorage();
    const onScan = vi.fn(() => new Promise<void>(() => undefined));
    new App(scanner, storage, onScan);
    await flush();

    scanner.emit("CODE-1");
    scanner.emit("CODE-1");
    await flush();

    expect(onScan).toHaveBeenCalledTimes(1);
  });
});

describe("reporting a scanned code", () => {
  it("posts through the shared transport without session credentials", async () => {
    const { calls } = mockFetch({ "POST /api/v1/qr": () => new Response(null, { status: 204 }) });

    await new APICodeReporter("http://api.test/api/v1/qr").report("CODE-1");

    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get("Accept")).toBe("application/json");
    expect(calls[0].body).toMatchObject({ code: "CODE-1" });
  });

  it("preserves external QR adapters without bearer credentials", async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init: RequestInit = {}) =>
      new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);

    await new APICodeReporter("https://adapter.example.test/qr").report("QR-123");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://adapter.example.test/qr");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
  });

  it("does not log the failing payload", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockFetch({ "POST /api/v1/qr": () => json({ error: "internal_error" }, 500) });

    await expect(new APICodeReporter("/api/v1/qr").report("CODE-1")).rejects.toBeInstanceOf(ApiHttpError);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("leaves the trusted local validation copy untouched", () => {
    expect(errorMessage(new UserInputError("Seleccioná una imagen."))).toBe("Seleccioná una imagen.");
  });
});
