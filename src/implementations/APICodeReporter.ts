import { ApiConfigurationError } from "../api/errors.js";
import { apiBaseUrl, authorizedRequest } from "../api/http.js";
import { QRCodeReporter } from "../abstracts/QRCodeReporter.js";

/**
 * Sends every scanned code to the configured API. The destination must belong
 * to the backend the application is configured against; the request then shares
 * the same error classification and connectivity policy as the rest of the API.
 */
export class APICodeReporter extends QRCodeReporter {
  constructor(readonly url: string) {
    super();
  }

  async report(code: string): Promise<void> {
    if (!this.url) return;
    const target = this.target();

    await authorizedRequest(`${target.pathname}${target.search}`, "", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, timestamp: new Date().toISOString() }),
    });
  }

  private target(): URL {
    let base: URL;
    let target: URL;
    try {
      base = new URL(apiBaseUrl());
      target = new URL(this.url, base);
    } catch {
      throw new ApiConfigurationError("La URL de envío no es válida.");
    }
    if (target.origin !== base.origin) {
      throw new ApiConfigurationError("La URL de envío debe pertenecer al backend configurado.");
    }
    return target;
  }
}
