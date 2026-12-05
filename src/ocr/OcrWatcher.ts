import { classifyError, errorMessage, isSilentError } from "../api/errors.js";
import { imagesApi, type UploadedImage } from "../api/images.js";
import { readsApi, type LabelRead } from "../api/reads.js";
import { isOcrSettled } from "../api/vision.js";

const POLL_INTERVAL_MS = 2500;
/** After a minute without news the OCR is clearly busy with something big: ask less often. */
const SLOW_POLL_AFTER_MS = 60_000;
const SLOW_POLL_INTERVAL_MS = 8000;
/**
 * How long the watcher keeps going without a single image finishing. The OCR reads one image at a
 * time and a heavy one can take a minute, so the time a batch needs cannot be guessed from its size:
 * what matters is whether it is still making progress.
 */
const INACTIVITY_LIMIT_MS = 5 * 60_000;
/** A batch is never followed for longer than this, progress or not. */
const MAX_WAIT_MS = 60 * 60_000;
const BATCH_SIZE = 100;

export interface OcrWatcherHandlers {
  onImages(images: UploadedImage[]): void;
  onReads(reads: LabelRead[]): void;
  onError(message: string): void;
  onTimeout(pending: number): void;
}

export interface OcrWatcherOptions {
  getAccessToken: () => string | null;
  handlers: OcrWatcherHandlers;
}

/**
 * Follows a batch of uploaded images until the OCR has finished with each one.
 *
 * An image is finished when the API says so (`ocr_status`). Against an API that
 * predates that field, it is finished once a read with label data shows up, so
 * the watcher keeps working across a staggered deployment.
 */
export class OcrWatcher {
  private readonly getAccessToken: () => string | null;
  private readonly handlers: OcrWatcherHandlers;
  private generation = 0;
  private sleepTimer: number | undefined;
  private sleepResolve: (() => void) | undefined;
  /** The last error announced, so repeated polls of the same failure do not pile up. */
  private lastError: string | null = null;

  constructor(options: OcrWatcherOptions) {
    this.getAccessToken = options.getAccessToken;
    this.handlers = options.handlers;
  }

  /** Stops whatever is being followed, for example when the results are cleared. */
  cancel(): void {
    this.generation++;
    this.wake();
  }

  async watch(imageIDs: string[]): Promise<void> {
    const pending = new Set(imageIDs);
    if (pending.size === 0) return;

    // A new watch replaces the previous one: even a poll already on its way is no longer wanted.
    this.wake();
    const generation = ++this.generation;
    this.lastError = null;
    const startedAt = Date.now();
    let lastProgressAt = startedAt;

    while (generation === this.generation) {
      const now = Date.now();
      if (now - lastProgressAt > INACTIVITY_LIMIT_MS || now - startedAt > MAX_WAIT_MS) break;

      let token: string | null;
      try {
        token = this.getAccessToken();
      } catch {
        return;
      }
      if (!token) return;

      const before = pending.size;
      const ids = Array.from(pending);
      for (let start = 0; start < ids.length; start += BATCH_SIZE) {
        if (!(await this.poll(ids.slice(start, start + BATCH_SIZE), token, pending, generation))) return;
        if (generation !== this.generation) return;
      }
      if (pending.size === 0) return;
      if (pending.size < before) lastProgressAt = Date.now();

      const quiet = Date.now() - lastProgressAt > SLOW_POLL_AFTER_MS;
      await this.sleep(quiet ? SLOW_POLL_INTERVAL_MS : POLL_INTERVAL_MS);
    }

    if (generation !== this.generation) return;
    this.dispatch(() => this.handlers.onTimeout(pending.size));
  }

  /**
   * Images are fetched before reads on purpose: the backend stores a result's
   * fields before it marks the image done, so reads fetched afterwards can never
   * be older than the state that just settled the image.
   *
   * Returns false when the watch cannot continue, for example because the session is gone.
   */
  private async poll(ids: string[], token: string, pending: Set<string>, generation: number): Promise<boolean> {
    let images: UploadedImage[] = [];
    let failed = false;
    try {
      images = await imagesApi.listImagesByIDs(ids, token);
      if (generation !== this.generation) return false;
      this.dispatch(() => this.handlers.onImages(images));
    } catch (error) {
      if (generation !== this.generation || this.endsSession(error)) return false;
      failed = true;
      this.reportError(errorMessage(error, "No se pudo consultar el estado de las imágenes."));
    }

    let reads: LabelRead[] = [];
    try {
      reads = await readsApi.listReadsForImages(ids, token);
      if (generation !== this.generation) return false;
      this.dispatch(() => this.handlers.onReads(reads));
    } catch (error) {
      if (generation !== this.generation || this.endsSession(error)) return false;
      failed = true;
      this.reportError(errorMessage(error, "No se pudo actualizar el lote OCR."));
    }

    if (!failed) this.lastError = null;

    const imagesByID = new Map(images.map((image) => [image.id, image]));
    const readImageIDs = new Set(reads.filter(hasLabelFields).map((read) => read.image_id));

    for (const id of ids) {
      const status = imagesByID.get(id)?.ocr_status;
      const finished = status !== undefined ? isOcrSettled(status) : readImageIDs.has(id);
      if (finished) pending.delete(id);
    }
    return true;
  }

  private reportError(message: string): void {
    if (message === this.lastError) return;
    this.lastError = message;
    this.dispatch(() => this.handlers.onError(message));
  }

  private endsSession(error: unknown): boolean {
    return isSilentError(error) || classifyError(error).kind === "authentication";
  }

  /** A UI callback failure must not reject the watch or leave it half asleep. */
  private dispatch(action: () => void): void {
    try {
      action();
    } catch {
      // Polling continues; the next poll reports fresh state through the same handlers.
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.sleepResolve = resolve;
      this.sleepTimer = window.setTimeout(() => {
        this.sleepTimer = undefined;
        this.sleepResolve = undefined;
        resolve();
      }, ms);
    });
  }

  private wake(): void {
    if (this.sleepTimer !== undefined) {
      window.clearTimeout(this.sleepTimer);
      this.sleepTimer = undefined;
    }
    const resolve = this.sleepResolve;
    this.sleepResolve = undefined;
    resolve?.();
  }
}

export function hasLabelFields(read: LabelRead): boolean {
  return Boolean(read.destino || read.codigo_postal || read.destinatario || read.tracking || read.direccion);
}
