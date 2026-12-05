import jsQR from "jsqr";
import { Scanner } from "../abstracts/Scanner.js";

export class BrowserCameraScanner extends Scanner {
  private video: HTMLVideoElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null = null;
  private stream: MediaStream | null = null;
  private running = false;
  private starting = false;
  /** Bumped on stop so a camera that finishes opening later is closed instead of kept. */
  private generation = 0;

  constructor(videoEl: HTMLVideoElement, canvasEl: HTMLCanvasElement) {
    super();
    this.video = videoEl;
    this.canvas = canvasEl;
    this.ctx = this.canvas.getContext("2d");
  }

  async start(): Promise<void> {
    if (this.running || this.starting) return;
    this.starting = true;
    const generation = ++this.generation;
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
      if (generation !== this.generation) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;
      this.video.srcObject = stream;
      await this.video.play();
      if (generation !== this.generation) {
        stream.getTracks().forEach((track) => track.stop());
        if (this.stream === stream) {
          this.stream = null;
          this.video.srcObject = null;
        }
        return;
      }
      this.running = true;
      this.tick(generation);
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      if (this.stream === stream) {
        this.stream = null;
        this.video.srcObject = null;
      }
      throw error;
    } finally {
      if (generation === this.generation) this.starting = false;
    }
  }

  stop(): void {
    this.generation++;
    this.running = false;
    this.starting = false;
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    this.video.pause();
    this.video.srcObject = null;
  }

  private tick(generation: number): void {
    if (!this.running || generation !== this.generation || !this.ctx) return;

    const w = this.video.videoWidth;
    const h = this.video.videoHeight;
    if (w && h) {
      try {
        this.canvas.width = w;
        this.canvas.height = h;
        this.ctx.drawImage(this.video, 0, 0, w, h);
        const imageData = this.ctx.getImageData(0, 0, w, h);
        const code = jsQR(imageData.data, imageData.width, imageData.height);
        if (code && code.data && this.onDetected) {
          const detected = this.onDetected(code.data);
          if (detected instanceof Promise) detected.catch(() => undefined);
        }
      } catch {
        // A frame that cannot be decoded is simply skipped; the camera keeps looking.
      }
    }
    requestAnimationFrame(() => this.tick(generation));
  }
}
