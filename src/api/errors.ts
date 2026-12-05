export type ErrorKind =
  | "authentication" | "session-expired" | "permission" | "validation"
  | "not-found" | "conflict" | "file-too-large" | "invalid-file"
  | "rate-limit" | "server" | "network" | "timeout" | "invalid-response"
  | "configuration" | "cancelled" | "unknown";

/** Classification is separate from presentation: backend codes are never UI copy. */
export class AppError extends Error {
  constructor(readonly kind: ErrorKind, message: string = kind) {
    super(message);
    this.name = "AppError";
  }
}

export class ApiHttpError extends AppError {
  constructor(readonly status: number, readonly code?: string) {
    super(httpKind(status, code), `API request failed with status ${status}`);
    this.name = "ApiHttpError";
  }
}

export class ApiNetworkError extends AppError {
  constructor() {
    super("network");
    this.name = "ApiNetworkError";
  }
}

export class ApiConfigurationError extends AppError {
  constructor(message: string) {
    super("configuration", message);
    this.name = "ApiConfigurationError";
  }
}

export class ApiResponseError extends AppError {
  constructor() {
    super("invalid-response");
    this.name = "ApiResponseError";
  }
}

/** Only use with application-authored copy, never a backend or browser message. */
export class UserInputError extends AppError {
  constructor(message: string) {
    super("validation", message);
    this.name = "UserInputError";
  }
}

export class SessionExpiredError extends AppError {
  constructor() {
    super("session-expired");
    this.name = "SessionExpiredError";
  }
}

export class SessionChangedError extends AppError {
  constructor() {
    super("cancelled");
    this.name = "SessionChangedError";
  }
}

function httpKind(status: number, code?: string): ErrorKind {
  if (status === 401) return "authentication";
  if (status === 403) return "permission";
  if (status === 404) return "not-found";
  if (status === 413) return "file-too-large";
  if (status === 415) return "invalid-file";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate-limit";
  if (status >= 500) return "server";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) {
    if (code === "invalid_archive" || code === "empty_archive") return "invalid-file";
    return "validation";
  }
  return "unknown";
}

export function classifyError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  // Browser errors can cross realms; only their standard names influence policy.
  if (error instanceof Error || error instanceof DOMException) {
    if (error.name === "AbortError") return new SessionChangedError();
    if (error.name === "TimeoutError") return new AppError("timeout");
    if (error instanceof TypeError) return new ApiNetworkError();
  }
  return new AppError("unknown");
}

const messages: Record<ErrorKind, string> = {
  authentication: "No se pudo autenticar la solicitud. Volvé a iniciar sesión.",
  "session-expired": "Tu sesión expiró. Volvé a iniciar sesión para continuar.",
  permission: "No tenés permisos para realizar esta acción.",
  validation: "Revisá los datos ingresados e intentá nuevamente.",
  "not-found": "El recurso solicitado ya no está disponible.",
  conflict: "La operación no se pudo completar porque el estado cambió. Actualizá e intentá nuevamente.",
  "file-too-large": "El archivo supera el tamaño permitido. Elegí uno más pequeño.",
  "invalid-file": "El archivo no es válido o su formato no está permitido.",
  "rate-limit": "Se realizaron demasiadas solicitudes. Esperá un momento e intentá nuevamente.",
  server: "El servicio no está disponible temporalmente. Intentá nuevamente en unos momentos.",
  network: "No se pudo conectar con el servicio. Revisá tu conexión e intentá nuevamente.",
  timeout: "La solicitud tardó demasiado. Intentá nuevamente.",
  "invalid-response": "No se pudo interpretar la respuesta del servicio. Intentá nuevamente.",
  configuration: "El servicio no está configurado correctamente. Contactá al administrador.",
  cancelled: "",
  unknown: "No se pudo completar la operación. Intentá nuevamente.",
};

const codeMessages: Record<string, string> = {
  invalid_credentials: "El correo o la contraseña no son correctos.",
  email_already_exists: "Ya existe una cuenta con ese correo.",
  image_file_missing: "El archivo de la imagen ya no está disponible.",
  too_many_files: "El archivo contiene demasiadas imágenes. Dividilo en archivos más pequeños.",
  not_retryable: "Esta imagen no se puede reprocesar en su estado actual.",
  queue_disabled: "El procesamiento de imágenes no está disponible en este momento.",
  queue_unavailable: "No se pudo iniciar el procesamiento. Actualizá el estado antes de volver a enviar.",
  not_implemented: "Esta función todavía no está disponible.",
};

/** Fallbacks must be static, context-specific application copy. */
export function errorMessage(error: unknown, fallback?: string): string {
  const classified = classifyError(error);
  if (error instanceof UserInputError) return error.message;
  if (error instanceof ApiHttpError && error.code && Object.prototype.hasOwnProperty.call(codeMessages, error.code)) {
    return codeMessages[error.code]!;
  }
  return classified.kind === "unknown" && fallback ? fallback : messages[classified.kind];
}

/** Cancellation is silent; session expiry is announced once by the app shell. */
export function isSilentError(error: unknown): boolean {
  const kind = classifyError(error).kind;
  return kind === "cancelled" || kind === "session-expired";
}

export async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw classifyError(error);
    }
    throw new ApiResponseError();
  }
}
