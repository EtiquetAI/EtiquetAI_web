import { ApiHttpError, classifyError, errorMessage, isSilentError } from "../api/errors.js";
import { readsApi, type EditableField, type ExtraLabel, type LabelRead } from "../api/reads.js";
import { loadImageUrl } from "./ImageCache.js";
import { createReviewForm } from "./ReviewForm.js";
import { createStatusBadge } from "./StatusBadge.js";
import {
  REVIEW_PRESENTATION,
  confidenceLevel,
  describeIssue,
  fieldLabel,
  formatConfidence,
  issueField,
  orderedConfidence,
} from "./status.js";

export interface DetailOptions {
  getAccessToken: () => string | null;
  onSaved: (read: LabelRead) => void;
  notify?: (message: string, tone: "neutral" | "error") => void;
}

const UNKNOWN_ISSUE_LABEL = "Motivo no reconocido.";

/**
 * Without `options` the detail is read-only. With them, an image read also
 * shows the original picture next to an editable form, so a person can compare
 * the label with what was read and fix it in place.
 */
export function createResultDetail(row: LabelRead, options?: DetailOptions): HTMLElement {
  const detail = document.createElement("div");
  detail.className = "result-detail";

  if (options !== undefined && row.source === "image") {
    detail.appendChild(reviewSection(row, options));
  }

  const logistics = logisticsSummary(row);
  detail.appendChild(
    section(
      "Datos logísticos efectivos",
      logistics.length > 0 ? definitionList(logistics) : paragraph("No se reconocieron campos logísticos."),
    ),
  );

  if (row.source === "camera") {
    detail.appendChild(section("Lectura de cámara", cameraReading()));
  }

  const extras = row.extra_labels ?? [];
  if ((row.label_count ?? 1) > 1) {
    detail.appendChild(section(`Etiquetas en la imagen (${row.label_count})`, extraLabelList(row, extras), true));
  }

  const corrections = Object.entries(row.corrections ?? {});
  if (corrections.length > 0) {
    detail.appendChild(
      section("Correcciones", correctionList(corrections as Array<[EditableField, { original: string | null; corrected: string | null }]>), true),
    );
  }

  const issues = row.issues ?? [];
  if (issues.length > 0) {
    detail.appendChild(section("Motivos", issueList(issues, row.id, options !== undefined && row.source === "image")));
  } else if (row.validation_status === "OK") {
    detail.appendChild(section("Motivos", paragraph("Sin observaciones.")));
  }

  const confidence = orderedConfidence(row.confidence ?? {});
  if (confidence.length > 0) {
    detail.appendChild(section("Confianza de lectura", confidenceList(confidence)));
  }

  const qr = qrInterpreted(row);
  if (qr.length > 0) {
    detail.appendChild(section("QR interpretado", definitionList(qr)));
  } else if (row.qr_detected === true) {
    detail.appendChild(section("QR interpretado", paragraph("Se leyó un QR sin campos logísticos interpretables.")));
  }

  const origin: Array<[string, string]> = [];
  if (row.engine) origin.push(["Motor OCR", row.engine]);
  if (row.filename) origin.push(["Archivo", row.filename]);
  if (origin.length > 0) {
    detail.appendChild(section("Origen", definitionList(origin)));
  }

  if (hasEvidence(row)) {
    detail.appendChild(evidenceSection(row, options));
  }

  return detail;
}

/** Every kind of read has at least the effective fields, the camera reading or the evidence section. */
export function hasDetail(row: LabelRead): boolean {
  return row.source === "image" || row.source === "camera";
}

function logisticsSummary(row: LabelRead): Array<[string, string]> {
  const entries: Array<[string, string | null | undefined]> = [
    [fieldLabel("destino"), row.destino],
    [fieldLabel("codigo_postal"), row.codigo_postal],
    [fieldLabel("destinatario"), row.destinatario],
    [fieldLabel("direccion"), row.direccion],
    [fieldLabel("tracking"), row.tracking],
  ];
  return entries.flatMap(([label, value]) => (value ? [[label, value] as [string, string]] : []));
}

function qrInterpreted(row: LabelRead): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  if (row.qr_tracking) entries.push(["Tracking leído del QR", row.qr_tracking]);
  if (row.qr_codigo_postal) entries.push(["Código postal leído del QR", row.qr_codigo_postal]);
  return entries;
}

function cameraReading(): HTMLElement {
  return paragraph("Se escaneó un código con la cámara. El contenido original está disponible en la evidencia diagnóstica.");
}

function hasEvidence(row: LabelRead): boolean {
  return row.source === "image" || row.source === "camera";
}

function evidenceSection(row: LabelRead, options?: DetailOptions): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "result-detail-section is-wide result-evidence";

  const summary = document.createElement("summary");
  summary.className = "result-evidence-summary";
  summary.textContent = "Evidencia original (diagnóstico)";

  const body = document.createElement("div");
  body.className = "result-evidence-body";
  body.appendChild(
    paragraph("Se carga solo al abrir esta sección. Puede contener información sensible y no se incluye en la tabla ni en la exportación."),
  );
  details.append(summary, body);

  let loading = false;
  let loaded = false;
  let generation = 0;
  let controller: AbortController | null = null;

  async function load(): Promise<void> {
    if (loading || loaded) return;
    if (options === undefined) {
      body.replaceChildren(paragraph("La evidencia original no está disponible en esta vista."));
      loaded = true;
      return;
    }
    const token = options.getAccessToken();
    if (token === null) return;

    const current = ++generation;
    controller = new AbortController();
    loading = true;
    body.replaceChildren(paragraph("Cargando evidencia original…"));
    try {
      const evidence = await readsApi.fetchReadEvidence(row.id, token, controller.signal);
      if (current !== generation || !details.isConnected || !details.open) return;
      renderEvidence(body, evidence);
      loaded = true;
    } catch (error) {
      if (current !== generation || !details.isConnected || !details.open) return;
      if (isSilentError(error)) {
        body.replaceChildren();
        return;
      }
      body.replaceChildren(paragraph(evidenceError(error)));
    } finally {
      if (current === generation) {
        loading = false;
        controller = null;
      }
    }
  }

  details.addEventListener("toggle", () => {
    if (details.open) {
      void load();
      return;
    }
    generation++;
    loading = false;
    controller?.abort();
    controller = null;
  });
  return details;
}

function evidenceError(error: unknown): string {
  if (error instanceof ApiHttpError && (error.status === 404 || error.status === 405)) {
    return "Esta versión del servidor no expone la evidencia original.";
  }
  if (classifyError(error).kind === "not-found") {
    return "Esta versión del servidor no expone la evidencia original.";
  }
  return errorMessage(error, "No se pudo cargar la evidencia original.");
}

function renderEvidence(body: HTMLElement, evidence: LabelRead): void {
  const blocks: Array<[string, string]> = [];
  if (evidence.qr_raw) blocks.push(["Payload QR original", evidence.qr_raw]);
  if (evidence.ocr_text) blocks.push(["Texto OCR original", evidence.ocr_text]);
  if (evidence.content && evidence.content !== evidence.qr_raw && evidence.content !== evidence.ocr_text) {
    blocks.push([evidence.source === "camera" ? "Código escaneado original" : "Contenido original de la lectura", evidence.content]);
  }
  if (blocks.length === 0) {
    body.replaceChildren(paragraph("No hay evidencia original para esta lectura."));
    return;
  }

  const note = paragraph("Contenido original, solo para diagnóstico.");
  const elements = blocks.map(([title, text]) => {
    const wrapper = document.createElement("div");
    wrapper.className = "result-evidence-block";
    const heading = document.createElement("h5");
    heading.className = "result-detail-title";
    heading.textContent = title;
    wrapper.append(heading, rawText(text));
    return wrapper;
  });
  body.replaceChildren(note, ...elements);
}

/** `wide` sections take the whole width of the detail instead of one narrow column of its grid. */
function section(title: string, body: HTMLElement, wide = false): HTMLElement {
  const wrapper = document.createElement("section");
  wrapper.className = wide ? "result-detail-section is-wide" : "result-detail-section";
  const heading = document.createElement("h4");
  heading.className = "result-detail-title";
  heading.textContent = title;
  wrapper.append(heading, body);
  return wrapper;
}

function paragraph(text: string): HTMLElement {
  const element = document.createElement("p");
  element.className = "result-detail-text";
  element.textContent = text;
  return element;
}

/**
 * Each reason that is about one field takes the person to it: the reasons are what they
 * have to act on, so a click on "Falta el tracking" puts the cursor in the tracking field.
 */
function issueList(issues: string[], rowId: string, linkToFields: boolean): HTMLElement {
  const list = document.createElement("ul");
  list.className = "result-detail-list";
  for (const code of issues) {
    const item = document.createElement("li");
    const label = describeIssue(code);
    if (label !== UNKNOWN_ISSUE_LABEL) item.dataset.issue = code;
    const knownField = issueField(code);
    if (linkToFields && knownField !== null) {
      const link = document.createElement("button");
      link.type = "button";
      link.className = "issue-link";
      link.textContent = label;
      link.title = `Ir al campo ${fieldLabel(knownField)}`;
      link.addEventListener("click", () => focusReviewField(rowId, knownField));
      item.appendChild(link);
    } else {
      item.textContent = label;
    }
    list.appendChild(item);
  }
  return list;
}

function focusReviewField(rowId: string, field: string): void {
  const input = document.getElementById(`review-${rowId}-${field}`);
  if (!(input instanceof HTMLInputElement)) return;
  input.focus();
  input.select();
  input.scrollIntoView?.({ block: "center", behavior: "smooth" });
  const wrapper = input.closest(".review-field");
  wrapper?.classList.add("is-flash");
  window.setTimeout(() => wrapper?.classList.remove("is-flash"), 1500);
}

function confidenceList(entries: Array<[string, number]>): HTMLElement {
  const list = document.createElement("ul");
  list.className = "result-detail-list is-confidence";
  for (const [field, score] of entries) {
    const item = document.createElement("li");
    item.className = `confidence-item is-${confidenceLevel(score)}`;

    const name = document.createElement("span");
    name.textContent = fieldLabel(field);

    const value = document.createElement("span");
    value.className = "confidence-value";
    value.textContent = formatConfidence(score);

    item.append(name, value);
    list.appendChild(item);
  }
  return list;
}

function definitionList(entries: Array<[string, string]>): HTMLElement {
  const list = document.createElement("dl");
  list.className = "result-detail-definitions";
  for (const [term, description] of entries) {
    const dt = document.createElement("dt");
    dt.textContent = term;
    const dd = document.createElement("dd");
    dd.textContent = description;
    list.append(dt, dd);
  }
  return list;
}

function rawText(text: string): HTMLElement {
  const pre = document.createElement("pre");
  pre.className = "result-detail-raw";
  pre.textContent = text;
  return pre;
}

function reviewSection(row: LabelRead, options: DetailOptions): HTMLElement {
  const wrapper = document.createElement("section");
  wrapper.className = "result-detail-section review-section is-wide";

  const heading = document.createElement("h4");
  heading.className = "result-detail-title";
  heading.textContent = "Revisión";
  const review = REVIEW_PRESENTATION[row.review_status ?? "pending"];
  const badge = document.createElement("span");
  badge.className = `review-badge is-${review.tone}`;
  badge.dataset.review = row.review_status ?? "pending";
  badge.textContent = review.label;
  badge.title = review.description;
  heading.append(" ", badge);

  const layout = document.createElement("div");
  layout.className = "review-layout";
  layout.append(imagePreview(row, options), createReviewForm(row, options));

  wrapper.append(heading, layout);
  return wrapper;
}

function imagePreview(row: LabelRead, options: DetailOptions): HTMLElement {
  const figure = document.createElement("figure");
  figure.className = "review-image";
  const caption = document.createElement("figcaption");
  caption.textContent = row.filename ?? "Imagen original";

  const token = options.getAccessToken();
  if (!row.image_id || token === null) {
    caption.textContent = "No hay imagen original para mostrar.";
    figure.appendChild(caption);
    return figure;
  }

  const status = document.createElement("p");
  status.className = "review-image-status";
  status.textContent = "Cargando imagen…";
  figure.append(status, caption);

  loadImageUrl(row.image_id, token).then(
    (url) => {
      if (!figure.isConnected) return;
      const image = document.createElement("img");
      image.src = url;
      image.alt = `Imagen original de ${row.filename ?? "la etiqueta"}`;
      image.loading = "lazy";
      status.replaceWith(image);
    },
    (error) => {
      if (!figure.isConnected || isSilentError(error)) return;
      status.textContent = errorMessage(error, "No se pudo cargar la imagen original.");
      status.classList.add("is-error");
    },
  );
  return figure;
}

function extraLabelList(row: LabelRead, extras: ExtraLabel[]): HTMLElement {
  const list = document.createElement("ol");
  list.className = "label-list";

  const first = document.createElement("li");
  first.className = "label-list-item is-main";
  first.append(
    labelSummary(
      "Etiqueta 1 (la de la tabla)",
      row.destinatario,
      row.direccion,
      row.codigo_postal,
      row.destino,
      row.tracking,
      row.qr_tracking,
      row.qr_codigo_postal,
    ),
    createStatusBadge(row.validation_status),
  );
  list.appendChild(first);

  extras.forEach((extra, index) => {
    const item = document.createElement("li");
    item.className = "label-list-item";
    item.append(
      labelSummary(
        `Etiqueta ${index + 2}`,
        extra.destinatario,
        extra.direccion,
        extra.codigo_postal,
        extra.destino,
        extra.tracking,
        extra.qr_tracking,
        extra.qr_codigo_postal,
      ),
      createStatusBadge(extra.validation_status),
    );
    list.appendChild(item);
  });
  return list;
}

function labelSummary(
  title: string,
  destinatario: string | null | undefined,
  direccion: string | null | undefined,
  codigoPostal: string | null | undefined,
  destino: string | null | undefined,
  tracking: string | null | undefined,
  qrTracking?: string | null,
  qrCodigoPostal?: string | null,
): HTMLElement {
  const block = document.createElement("div");
  block.className = "label-summary";
  const name = document.createElement("strong");
  name.textContent = title;
  const text = document.createElement("span");
  const place = [codigoPostal, destino].filter(Boolean).join(" ");
  text.textContent = [destinatario, direccion, place, tracking].filter(Boolean).join(" · ") || "Sin datos legibles";
  block.append(name, text);

  const qrFields = [qrTracking ? `tracking ${qrTracking}` : "", qrCodigoPostal ? `código postal ${qrCodigoPostal}` : ""]
    .filter(Boolean)
    .join(" · ");
  if (qrFields) {
    const qr = document.createElement("span");
    qr.className = "label-summary-qr";
    qr.textContent = `QR: ${qrFields}`;
    block.appendChild(qr);
  }
  return block;
}

function correctionList(entries: Array<[EditableField, { original: string | null; corrected: string | null }]>): HTMLElement {
  const list = document.createElement("ul");
  list.className = "result-detail-list is-corrections";
  for (const [field, correction] of entries) {
    const item = document.createElement("li");
    item.dataset.field = field;
    item.textContent = `${fieldLabel(field)}: «${correction.original ?? "(vacío)"}» → «${correction.corrected ?? "(vacío)"}»`;
    list.appendChild(item);
  }
  return list;
}
