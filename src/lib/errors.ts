/**
 * Application error model.
 *
 * Every error that reaches the HTTP layer carries a stable machine readable
 * code so the dashboard can react programmatically, plus a safe human message
 * that never leaks internals.
 */
export type ErrorCode =
  | 'bad_request'
  | 'validation_failed'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'payload_too_large'
  | 'provider_error'
  | 'quota_exceeded'
  | 'internal_error';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new AppError('bad_request', message, 400, details);

export const validationFailed = (message: string, details?: unknown) =>
  new AppError('validation_failed', message, 422, details);

export const unauthorized = (message = 'Authentication required.') =>
  new AppError('unauthorized', message, 401);

export const forbidden = (message = 'You do not have access to this resource.') =>
  new AppError('forbidden', message, 403);

export const notFound = (message = 'Resource not found.') =>
  new AppError('not_found', message, 404);

export const conflict = (message: string, details?: unknown) =>
  new AppError('conflict', message, 409, details);

export const rateLimited = (message = 'Too many requests. Please retry later.') =>
  new AppError('rate_limited', message, 429);

export const payloadTooLarge = (message: string) => new AppError('payload_too_large', message, 413);

export const providerError = (message: string, details?: unknown) =>
  new AppError('provider_error', message, 502, details);

export const quotaExceeded = (message: string, details?: unknown) =>
  new AppError('quota_exceeded', message, 429, details);

export const internalError = (message = 'An unexpected error occurred.') =>
  new AppError('internal_error', message, 500);

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}
