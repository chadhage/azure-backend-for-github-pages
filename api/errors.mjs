import { randomUUID } from 'node:crypto';

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function fail(status, code, message, details) {
  throw new ApiError(status, code, message, details);
}

export function jsonResponse(body, status = 200) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export function errorResponse(error, requestId = randomUUID()) {
  const known = error instanceof ApiError;
  const body = {
    error: {
      code: known ? error.code : 'internal_error',
      message: known ? error.message : 'The request could not be completed.',
    },
    requestId,
  };
  if (known && error.details !== undefined) body.error.details = error.details;
  const response = jsonResponse(body, known ? error.status : 500);
  if (known && error.status === 401) response.headers.set('WWW-Authenticate', 'Bearer');
  if (known && error.status === 429 && error.details?.retryAfterSeconds) {
    response.headers.set('Retry-After', String(error.details.retryAfterSeconds));
  }
  return secureResponse(response, requestId);
}

export function secureResponse(response, requestId) {
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Request-Id', requestId);
  response.headers.set('Vary', 'Origin, X-Workspace-Project');
  return response;
}
