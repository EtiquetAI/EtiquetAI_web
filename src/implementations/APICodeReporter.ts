import { ApiConfigurationError } from "../api/errors.js";
import { unauthenticatedRequest } from "../api/http.js";
import { QRCodeReporter } from "../abstracts/QRCodeReporter.js";

/**
 * Optional QR adapters keep their existing unauthenticated contract while sharing
 * the application's timeout and error policy. Session credentials are never sent.
 */
export class APICodeReporter extends QRCodeReporter {
  constructor(readonly url: string) {
    super();
  }

  async report(code: string): Promise<void> {
    if (!this.url) return;
    const target = this.target();

    await unauthenticatedRequest(target.href, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, timestamp: new Date().toISOString() }),
    });
  }

  private target(): URL {
    let target: URL;
    try {
      target = new URL(this.url, import.meta.env.VITE_API_BASE_URL || window.location.href);
      if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("Unsupported protocol");
    } catch {
      throw new ApiConfigurationError("La URL de envío no es válida.");
    }
    return target;
  }
}
