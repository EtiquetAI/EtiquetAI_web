import { isSilentError } from "./api/errors.js";
import { Scanner } from "./abstracts/Scanner.js";
import { QRCodeStorage } from "./abstracts/QRCodeStorage.js";
import { QRCodeReporter } from "./abstracts/QRCodeReporter.js";
import { APICodeReporter } from "./implementations/APICodeReporter.js";

/** The camera keeps the same code in view for many frames; one scan is enough. */
const SAME_CODE_COOLDOWN_MS = 1500;

export class App {
  private scanner: Scanner;
  private storage: QRCodeStorage;
  private readonly onScan: ((code: string) => Promise<void>) | null;
  private codesListEl: HTMLUListElement;
  private startBtn: HTMLButtonElement;
  private stopBtn: HTMLButtonElement;
  private backendUrlEl: HTMLInputElement | null = null;
  private enableReportEl: HTMLInputElement | null = null;
  private reportStatusEl: HTMLDivElement | null = null;
  private scannerStatusEl: HTMLDivElement | null = null;
  private reporter: QRCodeReporter | null = null;
  /** Bumped when the scanner stops, so a detection from a previous session cannot surface later. */
  private generation = 0;
  private pendingCodes = new Set<string>();
  private saveQueue: Promise<void> = Promise.resolve();
  private lastDetection: { code: string; at: number } | null = null;

  constructor(scanner: Scanner, storage: QRCodeStorage, onScan?: (code: string) => Promise<void>) {
    this.scanner = scanner;
    this.storage = storage;
    this.onScan = onScan ?? null;
    this.codesListEl = document.getElementById("codesList") as HTMLUListElement;
    this.startBtn = document.getElementById("startBtn") as HTMLButtonElement;
    this.stopBtn = document.getElementById("stopBtn") as HTMLButtonElement;

    this.scanner.setDetectedCallback((code) => {
      void this.handleDetection(code);
    });

    this.startBtn.addEventListener("click", async () => {
      const generation = this.generation;
      this.startBtn.disabled = true;
      try {
        await this.scanner.start();
        if (generation !== this.generation) return;
        this.stopBtn.disabled = false;
        this.setScannerStatus("Cámara activa. Alineá un código dentro del marco.");
      } catch {
        if (generation !== this.generation) return;
        this.startBtn.disabled = false;
        this.setScannerStatus("No se pudo iniciar la cámara. Revisá el permiso del navegador.");
      }
    });

    this.stopBtn.addEventListener("click", () => {
      this.stop();
    });

    this.backendUrlEl = document.getElementById("backendUrl") as HTMLInputElement | null;
    this.enableReportEl = document.getElementById("enableReport") as HTMLInputElement | null;
    this.reportStatusEl = document.getElementById("reportStatus") as HTMLDivElement | null;
    this.scannerStatusEl = document.getElementById("scannerStatus") as HTMLDivElement | null;

    void this.refreshList();
  }

  stop(): void {
    this.generation++;
    this.pendingCodes.clear();
    this.saveQueue = Promise.resolve();
    this.lastDetection = null;
    try {
      this.scanner.stop();
      this.setScannerStatus("Cámara detenida. Iniciá para leer un código.");
    } catch {
      this.setScannerStatus("No se pudo detener la cámara. Recargá la página.");
    } finally {
      this.startBtn.disabled = false;
      this.stopBtn.disabled = true;
    }
  }

  async refreshList(): Promise<void> {
    const generation = this.generation;
    let codes: string[];
    try {
      codes = await this.storage.list();
    } catch {
      if (generation !== this.generation) return;
      const errorState = document.createElement("li");
      errorState.className = "empty-state";
      errorState.textContent = "No se pudieron cargar las lecturas guardadas.";
      this.codesListEl.replaceChildren(errorState);
      this.setScannerStatus("No se pudieron cargar las lecturas guardadas.");
      return;
    }
    if (generation !== this.generation) return;

    if (codes.length === 0) {
      const emptyState = document.createElement("li");
      emptyState.className = "empty-state";
      emptyState.textContent = "Todavía no hay lecturas. Iniciá la cámara para sumar el primer código.";
      this.codesListEl.replaceChildren(emptyState);
      return;
    }

    this.codesListEl.replaceChildren(
      ...codes.map(() => {
        const li = document.createElement("li");
        li.textContent = "Código guardado en el detalle";
        return li;
      }),
    );
  }

  private async handleDetection(code: string): Promise<void> {
    const now = Date.now();
    if (this.pendingCodes.has(code)) return;
    if (this.lastDetection?.code === code && now - this.lastDetection.at < SAME_CODE_COOLDOWN_MS) return;

    this.pendingCodes.add(code);
    const generation = this.generation;
    try {
      try {
        const saved = this.saveQueue.then(() => {
          if (generation === this.generation) return this.storage.save(code);
        });
        this.saveQueue = saved.catch(() => undefined);
        await saved;
      } catch {
        if (generation === this.generation) {
          this.setScannerStatus("No se pudo guardar la lectura en el dispositivo.");
        }
        return;
      }
      if (generation !== this.generation) return;

      await this.refreshList();
      if (generation !== this.generation) return;
      this.setScannerStatus("Código detectado y guardado en el detalle.");

      if (this.onScan) {
        try {
          await this.onScan(code);
        } catch (error) {
          if (generation !== this.generation || isSilentError(error)) return;
          this.setScannerStatus("Código detectado y guardado en el detalle — no se pudo guardar en el servidor.");
        }
        if (generation !== this.generation) return;
      }

      if (this.enableReportEl?.checked) {
        const url = this.backendUrlEl?.value || "";
        if (url) {
          if (!(this.reporter instanceof APICodeReporter) || this.reporter.url !== url) {
            this.reporter = new APICodeReporter(url);
          }
          try {
            await this.reporter.report(code);
            if (generation !== this.generation) return;
            if (this.reportStatusEl) this.reportStatusEl.textContent = "Enviado.";
          } catch (error) {
            if (generation === this.generation && this.reportStatusEl && !isSilentError(error)) {
              this.reportStatusEl.textContent = "No se pudo enviar la lectura. Revisá la URL.";
            }
          }
        }
      }
    } finally {
      if (generation === this.generation) {
        this.lastDetection = { code, at: Date.now() };
        this.pendingCodes.delete(code);
      }
    }
  }

  private setScannerStatus(message: string): void {
    if (this.scannerStatusEl) {
      this.scannerStatusEl.textContent = message;
    }
  }
}
