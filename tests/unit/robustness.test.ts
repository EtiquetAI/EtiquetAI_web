/**
 * Failures seen on real use, each pinned by a test:
 *  - the status of an uploaded image never left "Esperando OCR" (the watcher gave up after 15-120 s
 *    while the OCR needed minutes), and results trickled in with no word that more were coming;
 *  - Guardar / Confirmar did nothing, because every poll rebuilt the table under the person's hands;
 *  - a second account saw the first one's scanned codes, uploads and results.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiResponseError } from "../../src/api/errors.js";
import { OcrWatcher } from "../../src/ocr/OcrWatcher.js";
import { LocalStorageQRCodeStorage } from "../../src/implementations/LocalStorageQRCodeStorage.js";
import { MetricsPanel } from "../../src/metrics/MetricsPanel.js";
import { imagesApi } from "../../src/api/images.js";
import { clearImageCache } from "../../src/results/ImageCache.js";
import { ResultsTable, expandLabels } from "../../src/results/ResultsTable.js";
import { describeIssue, issueField } from "../../src/results/status.js";
import { UploadPanel } from "../../src/upload/UploadPanel.js";
import { readsApi } from "../../src/api/reads.js";
import { parseImageForTest } from "./parse.js";
import { flush, imagePayload, json, mockFetch, mountApp, readPayload } from "./helpers.js";

const token = () => "tok";

describe("QR association reasons", () => {
  it.each([
    ["qr_unassociated", "No se pudo asociar el QR a una etiqueta; sus datos no se usaron para completar los campos."],
    ["qr_association_ambiguous", "La asociación entre el QR y la etiqueta es ambigua; requiere revisión."],
  ])("explains %s without a technical code", (code, message) => {
    expect(describeIssue(code)).toBe(message);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

/** No raw evidence may reach the text, the markup or any attribute of the rendered UI. */
function expectNoRaw(container: HTMLElement, values: string[]): void {
  for (const element of [container, ...Array.from(container.querySelectorAll<HTMLElement>("*"))]) {
    for (const value of values) {
      expect(element.textContent ?? "").not.toContain(value);
      expect(element.innerHTML).not.toContain(value);
      for (const attribute of Array.from(element.attributes)) {
        expect(attribute.value).not.toContain(value);
      }
    }
  }
}

beforeEach(() => {
  mountApp();
  localStorage.clear();
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearImageCache();
});

describe("following the OCR", () => {
  function handlers() {
    return { onImages: vi.fn(), onReads: vi.fn(), onError: vi.fn(), onTimeout: vi.fn() };
  }

  it("keeps following an image the OCR is still working on, however long it takes", async () => {
    vi.useFakeTimers();
    let status = "queued";
    mockFetch({
      "GET /api/v1/images": () => json([imagePayload({ ocr_status: status })]),
      "GET /api/v1/reads": () => json([]),
    });
    const h = handlers();
    const watch = new OcrWatcher({ getAccessToken: token, handlers: h }).watch(["image-1"]);

    // The watcher used to give up after 15 s for a small batch (120 s at most).
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(h.onTimeout).not.toHaveBeenCalled();

    status = "done";
    await vi.advanceTimersByTimeAsync(10_000);
    await watch;

    expect(h.onTimeout).not.toHaveBeenCalled();
    expect(h.onImages.mock.calls.at(-1)?.[0][0].ocr_status).toBe("done");
  });

  it("gives up only when nothing has finished for a long while, and says how many are left", async () => {
    vi.useFakeTimers();
    mockFetch({
      "GET /api/v1/images": () => json([imagePayload({ ocr_status: "queued" })]),
      "GET /api/v1/reads": () => json([]),
    });
    const h = handlers();
    const watch = new OcrWatcher({ getAccessToken: token, handlers: h }).watch(["image-1"]);

    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await watch;

    expect(h.onTimeout).toHaveBeenCalledWith(1);
  });

  it("counts progress: a batch that keeps finishing images is never abandoned", async () => {
    vi.useFakeTimers();
    let done = 0;
    mockFetch({
      "GET /api/v1/images": (call) => {
        const ids = (call.query.get("ids") ?? "").split(",");
        return json(ids.map((id, index) => imagePayload({ id, ocr_status: index < done ? "done" : "queued" })));
      },
      "GET /api/v1/reads": () => json([]),
    });
    const h = handlers();
    const ids = ["a", "b", "c", "d", "e", "f"];
    const watch = new OcrWatcher({ getAccessToken: token, handlers: h }).watch(ids);

    // One image every four minutes: far longer than the old fixed limit, still progress.
    for (let step = 1; step <= 6; step++) {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      done = step;
    }
    await vi.advanceTimersByTimeAsync(20_000);
    await watch;

    expect(h.onTimeout).not.toHaveBeenCalled();
  });
});

describe("a table that is being used", () => {
  const row = (id: string, overrides: Record<string, unknown> = {}) =>
    parseImageForTest(readPayload({ id, image_id: `image-${id}`, ...overrides }));

  /** A read shaped exactly as the API answers it, which is what the watcher hands to the table. */
  async function apiRow(id: string, overrides: Record<string, unknown> = {}) {
    mockFetch({ "GET /api/v1/reads": () => json([readPayload({ id, image_id: `image-${id}`, ...overrides })]) });
    return (await readsApi.listReads("t"))[0];
  }

  async function tableWith(reads: unknown[]) {
    mockFetch({
      "GET /api/v1/reads": () => json(reads),
      "GET /api/v1/images/image-1/file": () => new Response(new Blob(["i"]), { headers: { "Content-Type": "image/jpeg" } }),
    });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    return table;
  }

  it("is not rebuilt when a poll brings the very same reads", async () => {
    const table = await tableWith([readPayload({ id: "1", image_id: "image-1" })]);
    const before = document.querySelector("#resultsTableBody tr");
    const same = await apiRow("1");

    table.mergeReads([same]);
    table.mergeReads([same]);

    expect(document.querySelector("#resultsTableBody tr")).toBe(before);
  });

  it("does not wipe a correction that is being typed when another result arrives", async () => {
    const table = await tableWith([readPayload({ id: "1", image_id: "image-1" })]);
    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();
    const input = document.querySelector<HTMLInputElement>('.review-form input[name="destinatario"]')!;
    input.value = "MARIA GOMEZ";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    table.mergeReads([row("2", { destinatario: "NUEVA PERSONA", created_at: "2026-11-04T12:00:00Z" })]);

    // The new read waits; what the person typed is still there, in the same field.
    expect(document.querySelector<HTMLInputElement>('.review-form input[name="destinatario"]')).toBe(input);
    expect(input.value).toBe("MARIA GOMEZ");
    expect(document.querySelectorAll("#resultsTableBody > tr.result-row, #resultsTableBody > tr[data-read-id]").length).toBeLessThanOrEqual(2);
  });

  it("shows the read that was held back once the correction is saved", async () => {
    mockFetch({
      "GET /api/v1/reads": () => json([readPayload({ id: "1", image_id: "image-1" })]),
      "GET /api/v1/images/image-1/file": () => new Response(new Blob(["i"]), { headers: { "Content-Type": "image/jpeg" } }),
      "PATCH /api/v1/reads/1": () => json(readPayload({ id: "1", image_id: "image-1", destinatario: "MARIA GOMEZ", review_status: "corrected" })),
    });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();
    const input = document.querySelector<HTMLInputElement>('.review-form input[name="destinatario"]')!;
    input.value = "MARIA GOMEZ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    table.mergeReads([row("2", { destinatario: "NUEVA PERSONA", created_at: "2026-11-04T12:00:00Z" })]);

    document.querySelector<HTMLFormElement>(".review-form")!.requestSubmit();
    await flush();

    const names = [...document.querySelectorAll("#resultsTableBody td")].map((cell) => cell.textContent);
    expect(names).toContain("NUEVA PERSONA");
    expect(names).toContain("MARIA GOMEZ");
  });

  it("does not rebuild under a click that is half done", async () => {
    const table = await tableWith([readPayload({ id: "1", image_id: "image-1" })]);
    const tbody = document.getElementById("resultsTableBody")!;
    const before = tbody.querySelector("tr");

    tbody.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    table.mergeReads([row("2", { destinatario: "OTRA", created_at: "2026-11-04T12:00:00Z" })]);
    expect(tbody.querySelector("tr")).toBe(before);

    document.dispatchEvent(new Event("pointerup"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(tbody.textContent).toContain("OTRA");
  });

  it("says how many images are still being read", async () => {
    const table = await tableWith([]);
    const notice = document.getElementById("resultsPending") as HTMLElement;

    table.setPendingCount(3);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain("3 imágenes todavía se están procesando");

    table.setPendingCount(1);
    expect(notice.textContent).toContain("1 imagen todavía se está procesando");

    table.setPendingCount(0);
    expect(notice.hidden).toBe(true);
  });

  it("takes the person from a reason to the field it is about", async () => {
    await tableWith([readPayload({ id: "1", image_id: "image-1", issues: ["missing_tracking", "multiple_labels_detected"] })]);
    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();

    const reasons = [...document.querySelectorAll<HTMLElement>("[data-issue]")];
    expect(reasons.find((r) => r.dataset.issue === "multiple_labels_detected")?.querySelector("button")).toBeNull();
    reasons.find((r) => r.dataset.issue === "missing_tracking")!.querySelector<HTMLButtonElement>("button.issue-link")!.click();

    expect(document.activeElement).toBe(document.getElementById("review-1-tracking"));
  });

  it("maps each kind of reason to its field", () => {
    expect(issueField("missing_tracking")).toBe("tracking");
    expect(issueField("low_confidence_destinatario")).toBe("destinatario");
    expect(issueField("implausible_direccion")).toBe("direccion");
    expect(issueField("postal_code_mismatch")).toBe("codigo_postal");
    expect(issueField("engines_disagree_tracking")).toBe("tracking");
    expect(issueField("multiple_labels_detected")).toBeNull();
  });
});

describe("another account", () => {
  it("never sees the codes the previous one scanned", async () => {
    let user: string | null = "ana";
    const storage = new LocalStorageQRCodeStorage(() => user);
    await storage.save("CODE-ANA");

    user = "bob";
    expect(await storage.list()).toEqual([]);
    await storage.save("CODE-BOB");

    user = "ana";
    expect(await storage.list()).toEqual(["CODE-ANA"]);
    user = "bob";
    expect(await storage.list()).toEqual(["CODE-BOB"]);
  });

  it("reads and writes nothing without a signed-in account", async () => {
    const storage = new LocalStorageQRCodeStorage(() => null);

    await storage.save("X");

    expect(await storage.list()).toEqual([]);
    expect(localStorage.length).toBe(0);
  });

  it("drops the list the old versions shared between every account", () => {
    localStorage.setItem("qr_scanner_detected_codes", JSON.stringify(["OLD"]));

    new LocalStorageQRCodeStorage(() => "ana").purgeLegacy();

    expect(localStorage.getItem("qr_scanner_detected_codes")).toBeNull();
  });

  it("starts the results table from nothing, and ignores an answer meant for the previous account", async () => {
    let release: () => void = () => undefined;
    mockFetch({
      "GET /api/v1/reads": () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(json([readPayload({ id: "ana-1" })]));
        }),
    });
    const table = new ResultsTable({ getAccessToken: token });
    table.setPendingCount(2);
    const refreshing = table.refresh();

    table.reset();
    release();
    await refreshing;

    expect(document.getElementById("resultsTableBody")!.textContent).not.toContain("MARIA");
    expect((document.getElementById("resultsPending") as HTMLElement).hidden).toBe(true);
  });

  it("empties the upload list, the report and the progress", async () => {
    mockFetch({ "GET /api/v1/images": () => json([imagePayload({ ocr_status: "queued" }), imagePayload({ id: "i2", ocr_status: "not_queued" })]) });
    const panel = new UploadPanel({ getAccessToken: token, onUploaded: vi.fn() });
    await panel.refresh();
    expect(document.querySelectorAll("#uploadedList li").length).toBe(2);

    panel.reset();

    expect(document.querySelectorAll("#uploadedList li").length).toBe(0);
    expect(document.getElementById("uploadProgress")!.hidden).toBe(true);
    expect(document.getElementById("uploadBatchReport")!.textContent).toBe("");
  });

  it("empties the metrics", async () => {
    mockFetch({
      "GET /api/v1/metrics/summary": () =>
        json({
          images: { total: 1, by_ocr_status: { done: 1 } },
          reads: { total: 1, by_validation: { OK: 1 }, by_review: {}, reviewed: 0, corrected: 0, correction_rate: null, needs_attention_rate: 0, corrected_by_field: {} },
          timing: { processed: 1, avg_seconds: 3, images_per_minute: 1 },
        }),
    });
    const panel = new MetricsPanel({ getAccessToken: token });
    await panel.refresh();
    expect(document.getElementById("metricsBody")!.children.length).toBeGreaterThan(0);

    panel.reset();

    expect(document.getElementById("metricsBody")!.children.length).toBe(0);
  });
});

describe("the upload list", () => {
  it("is not redrawn when a poll brings the same state again", async () => {
    mockFetch({ "GET /api/v1/images": () => json([imagePayload({ ocr_status: "queued" })]) });
    const panel = new UploadPanel({ getAccessToken: token, onUploaded: vi.fn() });
    await panel.refresh();
    const before = document.querySelector("#uploadedList li");

    await panel.refresh();

    expect(document.querySelector("#uploadedList li")).toBe(before);
  });

  it("tells how many images are still waiting, and offers to look again", async () => {
    const { calls } = mockFetch({ "GET /api/v1/images": () => json([imagePayload({ ocr_status: "queued" }), imagePayload({ id: "i2", ocr_status: "queued" })]) });
    const onPendingCount = vi.fn();
    const panel = new UploadPanel({ getAccessToken: token, onUploaded: vi.fn(), onPendingCount });
    await panel.refresh();

    expect(onPendingCount).toHaveBeenLastCalledWith(2);
    const button = document.getElementById("refreshUploadsButton") as HTMLButtonElement;
    expect(button.hidden).toBe(false);

    const before = calls.length;
    button.click();
    await flush();

    expect(calls.length).toBeGreaterThan(before);
  });
});

describe("exporting a sheet", () => {
  it("gives every label of a sheet its own row, so none is lost", async () => {
    mockFetch({
      "GET /api/v1/reads": () =>
        json([
          readPayload({
            label_count: 3,
            extra_labels: [
              { destinatario: "ANA DIAZ", codigo_postal: "2000", destino: "ROSARIO", validation_status: "OK", issues: [] },
              { destinatario: "LUIS RUIZ", validation_status: "REVIEW", issues: ["missing_tracking"] },
            ],
          }),
          readPayload({ id: "read-2", image_id: "image-2" }),
        ]),
    });
    const [sheet, single] = await readsApi.listReads("t");

    const rows = expandLabels([sheet, single]);

    expect(rows.map((row) => row.destinatario)).toEqual(["MARIA GOMES", "ANA DIAZ", "LUIS RUIZ", "MARIA GOMES"]);
    expect(rows.map((row) => row.id)).toEqual(["read-1", "read-1#2", "read-1#3", "read-2"]);
    expect(rows[2].validation_status).toBe("REVIEW");
    expect(rows[2].issues).toEqual(["missing_tracking"]);
  });
});

describe("paging the results", () => {
  const all = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      readPayload({ id: `r${i + 1}`, image_id: `image-${i + 1}`, destinatario: `PERSONA ${i + 1}`, created_at: new Date(Date.UTC(2026, 10, 1, 0, count - i)).toISOString() }),
    );

  /** A server holding `count` reads that honours limit and offset and reports the total, as the real one does. */
  function server(count: number) {
    const data = all(count);
    return mockFetch({
      "GET /api/v1/reads": (call) => {
        const limit = Number(call.query.get("limit") ?? data.length);
        const offset = Number(call.query.get("offset") ?? 0);
        const response = json(data.slice(offset, offset + limit));
        response.headers.set("X-Total-Count", String(data.length));
        return response;
      },
    });
  }

  const info = () => document.getElementById("resultsPagerInfo")!.textContent;
  const label = () => document.getElementById("resultsPageLabel")!.textContent;
  const numbers = () => [...document.querySelectorAll("#resultsTableBody .col-index")].map((cell) => cell.textContent);

  it("shows the first page and says how many there are in all", async () => {
    server(45);
    await new ResultsTable({ getAccessToken: token }).refresh();

    expect(numbers()).toHaveLength(20);
    expect(info()).toBe("Mostrando 1–20 de 45");
    expect(label()).toBe("Página 1 de 3");
    expect((document.getElementById("resultsPrev") as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById("resultsNext") as HTMLButtonElement).disabled).toBe(false);
  });

  it("goes to the next page, numbers the rows across pages and stops at the last one", async () => {
    const { calls } = server(45);
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    (document.getElementById("resultsNext") as HTMLButtonElement).click();
    await flush();
    expect(calls.at(-1)!.query.get("offset")).toBe("20");
    expect(numbers()[0]).toBe("21");

    (document.getElementById("resultsNext") as HTMLButtonElement).click();
    await flush();
    expect(numbers()).toHaveLength(5);
    expect(info()).toBe("Mostrando 41–45 de 45");
    expect((document.getElementById("resultsNext") as HTMLButtonElement).disabled).toBe(true);

    (document.getElementById("resultsPrev") as HTMLButtonElement).click();
    await flush();
    expect(label()).toBe("Página 2 de 3");
  });

  it("goes back to the first page when the filters or the page size change", async () => {
    const { calls } = server(45);
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    (document.getElementById("resultsNext") as HTMLButtonElement).click();
    await flush();

    const select = document.getElementById("resultsFilterValidation") as HTMLSelectElement;
    select.value = "OK";
    select.dispatchEvent(new Event("change"));
    await flush();
    expect(calls.at(-1)!.query.get("offset")).toBe("0");

    (document.getElementById("resultsNext") as HTMLButtonElement).click();
    await flush();
    const size = document.getElementById("resultsPageSize") as HTMLSelectElement;
    size.value = "10";
    size.dispatchEvent(new Event("change"));
    await flush();
    expect(calls.at(-1)!.query.get("limit")).toBe("10");
    expect(calls.at(-1)!.query.get("offset")).toBe("0");
    expect(label()).toBe("Página 1 de 5");
  });

  it("treats an API that does not paginate as one page holding everything", async () => {
    mockFetch({ "GET /api/v1/reads": () => json(all(7)) });
    await new ResultsTable({ getAccessToken: token }).refresh();

    expect(numbers()).toHaveLength(7);
    expect(info()).toBe("Mostrando 1–7 de 7");
    expect((document.getElementById("resultsNext") as HTMLButtonElement).disabled).toBe(true);
  });

  it("counts a result that arrives while another page is open without disturbing the rows", async () => {
    server(45);
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    (document.getElementById("resultsNext") as HTMLButtonElement).click();
    await flush();
    const before = document.querySelector("#resultsTableBody tr");

    mockFetch({ "GET /api/v1/reads": () => json([readPayload({ id: "fresh", image_id: "image-fresh" })]) });
    table.mergeReads([await apiOne()]);

    expect(document.querySelector("#resultsTableBody tr")).toBe(before);
    expect(info()).toBe("Mostrando 21–40 de 46");
  });

  it("puts a result that arrives on the first page and pushes the oldest off it", async () => {
    server(20);
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    mockFetch({ "GET /api/v1/reads": () => json([readPayload({ id: "fresh", image_id: "image-fresh", destinatario: "LLEGO AHORA", created_at: "2026-12-01T00:00:00Z" })]) });
    table.mergeReads([await apiOne()]);

    expect(numbers()).toHaveLength(20);
    expect(document.querySelector("#resultsTableBody tr")!.textContent).toContain("LLEGO AHORA");
    expect(info()).toBe("Mostrando 1–20 de 21");
  });

  it("exports everything that matches, not just the page on screen", async () => {
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { calls } = server(250);
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    const before = calls.length;

    (document.getElementById("exportXlsxButton") as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const asked = calls.slice(before).filter((call) => call.path === "/api/v1/reads");
    expect(asked.map((call) => call.query.get("offset"))).toEqual(["0", "200"]);
    expect(document.getElementById("resultsTableStatus")!.textContent).toContain("250 filas");
  });

  async function apiOne() {
    return (await readsApi.listReads("t"))[0];
  }
});

describe("minimized evidence requests", () => {
  it("asks ordinary requests for the minimized projection and only the detail for the full one", async () => {
    const { calls } = mockFetch({
      "GET /api/v1/images": () => json([imagePayload({ qr_content: "LEGACY-QR-1" })]),
      "POST /api/v1/images": () => json(imagePayload(), 201),
      "POST /api/v1/images/batch": () => json({ batch_id: "b-1", total: 0, accepted: [], rejected: [] }, 201),
      "POST /api/v1/images/image-1/retry": () => json(imagePayload({ ocr_status: "queued" })),
      "POST /api/v1/images/retry-failed": () => json({ retried: 0, failed: 0, images: [] }),
      "GET /api/v1/reads": () => json([readPayload({ qr_raw: "LIST-QR-1", ocr_text: "LIST-OCR-1" })]),
      "GET /api/v1/reads/read-1": () => json(readPayload({ qr_raw: "FULL-QR-1", ocr_text: "FULL-OCR-1" })),
      "POST /api/v1/reads": () => json(readPayload({ id: "new-read", source: "camera", content: "CODE-1" })),
      "PATCH /api/v1/reads/read-1": () => json(readPayload()),
    });

    const images = await imagesApi.listImages("t");
    await imagesApi.listImagesByIDs(["image-1"], "t");
    await imagesApi.uploadImage(new File(["x"], "a.jpg", { type: "image/jpeg" }), "t");
    await imagesApi.uploadBatchZip(new File(["z"], "a.zip", { type: "application/zip" }), "t");
    await imagesApi.retryImage("image-1", "t");
    await imagesApi.retryFailedImages("t");
    const page = await readsApi.listReadsPage("t", undefined, { limit: 20, offset: 0 });
    await readsApi.listReadsForImages(["image-1"], "t");
    const camera = await readsApi.createRead("CODE-1", "t");
    await readsApi.updateRead("read-1", { confirm: true }, "t");
    const evidence = await readsApi.fetchReadEvidence("read-1", "t");

    for (const call of calls.filter((item) => !(item.method === "GET" && item.path === "/api/v1/reads/read-1"))) {
      expect(call.query.get("include_evidence"), `${call.method} ${call.path}`).toBe("false");
    }
    const detail = calls.find((call) => call.method === "GET" && call.path === "/api/v1/reads/read-1")!;
    expect(detail.query.get("include_evidence")).toBe("true");

    expect(images[0]).not.toHaveProperty("qr_content");
    expect(images[0].qr_detected).toBe(true);
    expect(page.reads[0]).not.toHaveProperty("qr_raw");
    expect(page.reads[0]).not.toHaveProperty("ocr_text");
    expect(page.reads[0].content).toBe("");
    expect(camera.content).toBe("");
    expect(evidence.qr_raw).toBe("FULL-QR-1");
    expect(evidence.ocr_text).toBe("FULL-OCR-1");
  });

  it("tolerates a minimized read that omits the overloaded content", async () => {
    mockFetch({
      "GET /api/v1/reads": () =>
        json([{ id: "read-1", source: "image", created_at: "2026-11-03T12:00:00Z", destino: "CABA", codigo_postal: "1043" }]),
    });

    const page = await readsApi.listReadsPage("t", undefined, { limit: 20, offset: 0 });

    expect(page.reads[0].content).toBe("");
    expect(page.reads[0].destino).toBe("CABA");
  });

  it("still rejects a read whose content is not text", async () => {
    mockFetch({
      "GET /api/v1/reads": () => json([{ id: "read-1", source: "image", created_at: "2026-11-03T12:00:00Z", content: 42 }]),
    });

    await expect(readsApi.listReadsPage("t", undefined, { limit: 20, offset: 0 })).rejects.toBeInstanceOf(ApiResponseError);
  });
});

describe("raw QR evidence", () => {
  const payload = '{"id":"12345678901","sender_id":123456789,"hash_code":"HASH-SECRET-1","security_digit":"0"}';

  function tableWith(reads: unknown[], extraRoutes: Record<string, () => Response | Promise<Response>> = {}) {
    return mockFetch({
      "GET /api/v1/reads": () => json(reads),
      "GET /api/v1/images/image-1/file": () => new Response(new Blob(["img"]), { headers: { "Content-Type": "image/jpeg" } }),
      ...extraRoutes,
    });
  }

  it("shows a QR indicator and the storage state without the payload or a negative QR claim", async () => {
    mockFetch({
      "GET /api/v1/images": () =>
        json([
          imagePayload({ id: "with-qr", status: "processed", qr_content: payload, ocr_status: undefined }),
          imagePayload({ id: "unknown", status: "processed", ocr_status: undefined }),
        ]),
    });
    const panel = new UploadPanel({ getAccessToken: token });
    await panel.refresh();

    const list = document.getElementById("uploadedList")!;
    expectNoRaw(list, [payload, "HASH-SECRET-1", "security_digit"]);
    expect(list.textContent).toContain("QR detectado");
    expect(list.textContent).toContain("Almacenada");
    expect(list.textContent).not.toContain("Procesada");
    expect(list.textContent).not.toMatch(/sin qr|no (contiene|tiene) qr/i);
  });

  const cameraProbes = [
    {
      kind: "JSON",
      content: '{"id":"12345678901","sender_id":123456789,"hash_code":"hash-probe","security_digit":"probe-only"}',
      probe: "probe-only",
    },
    { kind: "credential URL", content: "https://example.invalid/access?credential=probe-only", probe: "probe-only" },
    { kind: "key=value", content: "credential=probe-only", probe: "probe-only" },
    { kind: "simple code", content: "PKG-28491", probe: "PKG-28491" },
  ];

  it.each(cameraProbes)("never renders an uninterpreted camera reading in the main table ($kind)", async ({ content, probe }) => {
    const { calls } = tableWith([
      readPayload({
        id: "camera-row",
        source: "camera",
        content,
        image_id: undefined,
        filename: undefined,
        validation_status: undefined,
        qr_raw: null,
        ocr_text: undefined,
        tracking: "AR123456789",
        destino: "ROSARIO",
      }),
    ]);
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    const body = document.getElementById("resultsTableBody")!;
    expect(body.innerHTML).not.toContain(probe);
    expect(body.textContent).not.toContain(probe);
    expect(body.textContent).toContain("Código en el detalle");
    expect(body.textContent).toContain("AR123456789");
    expect(body.textContent).toContain("ROSARIO");
    expect(calls.find((call) => call.path === "/api/v1/reads")!.query.get("include_evidence")).toBe("false");
  });

  it("keeps a simple camera code inspectable only after the diagnostic evidence is opened", async () => {
    const cameraRead = readPayload({
      id: "camera-row",
      source: "camera",
      content: "PKG-28491",
      image_id: undefined,
      filename: undefined,
      validation_status: undefined,
      qr_raw: null,
      ocr_text: undefined,
      tracking: "AR123456789",
    });
    const { calls } = tableWith([cameraRead], { "GET /api/v1/reads/camera-row": () => json(cameraRead) });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    const body = document.getElementById("resultsTableBody")!;
    expect(body.textContent).not.toContain("PKG-28491");
    expect(body.textContent).toContain("Código en el detalle");

    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();
    const detail = document.querySelector<HTMLElement>(".result-detail")!;
    expect(detail.textContent).toContain("Lectura de cámara");
    expect(detail.textContent).not.toContain("PKG-28491");
    expect(detail.textContent).toContain("AR123456789");

    const section = detail.querySelector<HTMLDetailsElement>(".result-evidence")!;
    expect(section.open).toBe(false);
    section.open = true;
    section.dispatchEvent(new Event("toggle"));
    await flush();

    expect(section.textContent).toContain("Código escaneado original");
    expect(section.textContent).toContain("PKG-28491");
    expect(body.querySelector("tr")!.textContent).not.toContain("PKG-28491");
    const request = calls.find((call) => call.path === "/api/v1/reads/camera-row")!;
    expect(request.query.get("include_evidence")).toBe("true");
  });

  it("fetches the original evidence only after the diagnostic section is opened", async () => {
    const evidence = deferred<Response>();
    const { calls } = tableWith(
      [readPayload({ qr_raw: "LIST-RAW-1", ocr_text: "LIST-OCR-1", qr_detected: true })],
      { "GET /api/v1/reads/read-1": () => evidence.promise },
    );
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();
    const detail = document.querySelector<HTMLElement>(".result-detail")!;
    expectNoRaw(detail, ["LIST-RAW-1", "LIST-OCR-1"]);
    const section = detail.querySelector<HTMLDetailsElement>(".result-evidence")!;
    expect(section.open).toBe(false);
    expect(calls.filter((call) => call.path === "/api/v1/reads/read-1")).toHaveLength(0);

    section.open = true;
    section.dispatchEvent(new Event("toggle"));
    await flush();
    const request = calls.find((call) => call.path === "/api/v1/reads/read-1")!;
    expect(request.query.get("include_evidence")).toBe("true");
    expect(detail.textContent).toContain("Cargando evidencia original");

    evidence.resolve(json(readPayload({ qr_raw: "EVIDENCE-RAW-1", ocr_text: "EVIDENCE-OCR-1" })));
    await flush();

    expect(detail.textContent).toContain("EVIDENCE-RAW-1");
    expect(detail.textContent).toContain("EVIDENCE-OCR-1");
    expect(document.querySelector("#resultsTableBody tr")!.textContent).not.toContain("EVIDENCE-RAW-1");
  });

  it("never mounts evidence that arrives after the table was reset", async () => {
    const evidence = deferred<Response>();
    tableWith([readPayload({ qr_detected: true })], { "GET /api/v1/reads/read-1": () => evidence.promise });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();
    const section = document.querySelector<HTMLDetailsElement>(".result-evidence")!;
    section.open = true;
    section.dispatchEvent(new Event("toggle"));
    await flush();

    table.reset();
    evidence.resolve(json(readPayload({ qr_raw: "STALE-RAW-1", ocr_text: "STALE-OCR-1" })));
    await flush();

    expectNoRaw(document.getElementById("resultsTableBody")!, ["STALE-RAW-1", "STALE-OCR-1"]);
  });

  it("does not mount evidence that arrives after the diagnostic section was closed", async () => {
    const evidence = deferred<Response>();
    tableWith([readPayload({ qr_detected: true })], { "GET /api/v1/reads/read-1": () => evidence.promise });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();
    const section = document.querySelector<HTMLDetailsElement>(".result-evidence")!;
    section.open = true;
    section.dispatchEvent(new Event("toggle"));
    await flush();

    section.open = false;
    section.dispatchEvent(new Event("toggle"));
    evidence.resolve(json(readPayload({ qr_raw: "CLOSED-RAW-1", ocr_text: "CLOSED-OCR-1" })));
    await flush();

    expectNoRaw(document.getElementById("resultsTableBody")!, ["CLOSED-RAW-1", "CLOSED-OCR-1"]);
  });

  it("explains when this server version cannot provide the original evidence", async () => {
    tableWith(
      [readPayload({ qr_detected: true })],
      { "GET /api/v1/reads/read-1": () => json({ error: "not_found" }, 404) },
    );
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();

    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();
    const section = document.querySelector<HTMLDetailsElement>(".result-evidence")!;
    section.open = true;
    section.dispatchEvent(new Event("toggle"));
    await flush();

    expect(section.textContent).toMatch(/versión del servidor|no expone/i);
    expect(section.textContent).not.toContain("not_found");
  });
});

describe("safe spreadsheet exports", () => {
  async function captureWorkbook(reads: unknown[]): Promise<string> {
    const captured: Blob[] = [];
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: vi.fn((blob: Blob) => {
          captured.push(blob);
          return "blob:xlsx";
        }),
        revokeObjectURL: vi.fn(),
      }),
    );
    mockFetch({ "GET /api/v1/reads": () => json(reads) });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    (document.getElementById("exportXlsxButton") as HTMLButtonElement).click();
    await flush();
    await flush();
    expect(captured).toHaveLength(1);
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(captured[0]);
    });
  }

  it("exports effective fields and never inherits the main label's evidence into extras", async () => {
    const mainRaw = '{"hash_code":"MAIN-HASH","security_digit":"0"}';
    const sheet = readPayload({
      content: mainRaw,
      qr_raw: mainRaw,
      qr_tracking: "MAIN-QR-TRACK",
      qr_codigo_postal: "9999",
      ocr_text: "MAIN-OCR",
      engine: "MAIN-ENGINE",
      confidence: { destinatario: 0.9 },
      corrections: { destinatario: { original: "MARIA GOMES", corrected: "MARIA GOMEZ" } },
      destinatario: "MARIA GOMEZ",
      label_count: 2,
      extra_labels: [
        {
          destinatario: "EXTRA PERSON",
          tracking: "EXTRA-TRACK",
          qr_tracking: "EXTRA-QR-TRACK",
          qr_codigo_postal: "2000",
          validation_status: "OK",
          issues: [],
        },
      ],
    });
    mockFetch({ "GET /api/v1/reads": () => json([sheet]) });
    const [row] = await readsApi.listReads("t");
    const expanded = expandLabels([row]);

    expect(expanded[0].destinatario).toBe("MARIA GOMEZ");
    expect(expanded[1]).toMatchObject({
      destinatario: "EXTRA PERSON",
      tracking: "EXTRA-TRACK",
      qr_tracking: "EXTRA-QR-TRACK",
      qr_codigo_postal: "2000",
    });
    expect(expanded[1].qr_raw).toBeUndefined();
    expect(expanded[1].ocr_text).toBeUndefined();
    expect(expanded[1].engine).toBeUndefined();
    expect(expanded[1].confidence).toBeUndefined();
    expect(expanded[1].content).toBe("");

    clearImageCache();
    const workbook = await captureWorkbook([sheet]);
    for (const secret of [mainRaw, "MAIN-HASH", "security_digit", "MAIN-OCR", "MAIN-ENGINE", "MAIN-QR-TRACK", "9999"]) {
      expect(workbook).not.toContain(secret);
    }
    for (const safe of ["MARIA GOMEZ", "EXTRA PERSON", "EXTRA-TRACK"]) {
      expect(workbook).toContain(safe);
    }
  });

  it("keeps hostile spreadsheet text as inline strings, never formulas", async () => {
    const workbook = await captureWorkbook([
      readPayload({ destinatario: '=HYPERLINK("http://example.test")', direccion: "<script>alert(1)</script>" }),
    ]);

    expect(workbook).toContain('t="inlineStr"');
    expect(workbook).toContain("=HYPERLINK");
    expect(workbook).toContain("&lt;script&gt;");
    expect(workbook).not.toContain("<script>");
    expect(workbook).not.toContain("<f>");
  });
});

describe("extra label QR provenance", () => {
  it("shows each extra label's own interpreted QR fields without inheriting the main ones", async () => {
    mockFetch({
      "GET /api/v1/reads": () =>
        json([
          readPayload({
            label_count: 2,
            qr_tracking: "MAIN-QR-TRACK",
            qr_codigo_postal: "1000",
            extra_labels: [
              { destinatario: "EXTRA PERSON", qr_tracking: "EXTRA-QR-TRACK", qr_codigo_postal: "2000", issues: [] },
            ],
          }),
        ]),
      "GET /api/v1/images/image-1/file": () => new Response(new Blob(["img"]), { headers: { "Content-Type": "image/jpeg" } }),
    });
    const table = new ResultsTable({ getAccessToken: token });
    await table.refresh();
    document.querySelector<HTMLButtonElement>(".result-detail-button")!.click();
    await flush();

    const items = [...document.querySelectorAll(".label-list-item")];
    expect(items).toHaveLength(2);
    expect(items[1].textContent).toContain("EXTRA-QR-TRACK");
    expect(items[1].textContent).toContain("2000");
    expect(items[1].textContent).not.toContain("MAIN-QR-TRACK");
  });
});
