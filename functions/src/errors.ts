/* Every failure the API can produce, in one shape.
   { error: { code, message, fields?, request_id } } */

export type ErrorCode =
  | "invalid_request"       // 400 — malformed body/query
  | "unauthenticated"       // 401 — no key, unknown key, revoked key
  | "forbidden_scope"       // 403 — key lacks the scope
  | "not_found"             // 404
  | "conflict"              // 409 — duplicate, or idempotency key reused with a different body
  | "unprocessable"         // 422 — business rule said no
  | "needs_approval"        // 422 — specifically: Rohan has to say yes
  | "rate_limited"          // 429
  | "internal";             // 500

const STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  unauthenticated: 401,
  forbidden_scope: 403,
  not_found: 404,
  conflict: 409,
  unprocessable: 422,
  needs_approval: 422,
  rate_limited: 429,
  internal: 500,
};

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly fields?: Record<string, string>;
  /** Extra machine-readable context, merged into the error body. */
  readonly meta?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, opts: {
    fields?: Record<string, string>;
    meta?: Record<string, unknown>;
    status?: number;
  } = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = opts.status ?? STATUS[code];
    this.fields = opts.fields;
    this.meta = opts.meta;
  }

  toBody(requestId: string) {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.fields ? { fields: this.fields } : {}),
        ...(this.meta ?? {}),
        request_id: requestId,
      },
    };
  }
}

export const badRequest = (m: string, fields?: Record<string, string>) =>
  new ApiError("invalid_request", m, { fields });
export const notFound = (what: string) =>
  new ApiError("not_found", `${what} not found`);
export const conflict = (m: string, meta?: Record<string, unknown>) =>
  new ApiError("conflict", m, { meta });
export const unprocessable = (m: string, meta?: Record<string, unknown>) =>
  new ApiError("unprocessable", m, { meta });
export const needsApproval = (m: string, reasons: string[]) =>
  new ApiError("needs_approval", m, { meta: { needs_approval_reasons: reasons } });
