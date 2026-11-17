/**
 * The global error handler: every thrown error becomes the standard envelope
 * ({ success: false, error: { code, message, ... } }). Register it before the
 * routes (src/app.ts). Kept in its own module so tests can mount it on a small
 * Fastify instance (src/libs/__tests__/error-handler.test.ts).
 *
 * Order matters:
 * 1. AppError: our typed errors keep their status and code (plus
 *    retryAfterSeconds and fields when they carry them).
 * 2. Wrong input (route schema or ZodError): 422 VALIDATION_FAILED with the
 *    field list, never the values (libs/validation-errors.ts).
 * 3. Other 4xx from Fastify or a plugin (malformed JSON, body too large,
 *    rate limit, multipart limits): their status and an application-owned message.
 * 4. Anything else: logged by route and request ID, captured by Sentry when
 *    configured, and answered with a generic 500.
 */
import type { FastifyError, FastifyInstance } from 'fastify';
import { logger } from '@libs/logger.js';
import { Sentry } from '@libs/observability/sentry.js';
import { fieldsFromSchemaValidation, fieldsFromZodIssues, validationError } from '@libs/validation-errors.js';
import { isAppError } from '@shared/errors/AppError.js';
import { errorResponse } from '@shared/responses/successResponse.js';

/** @fastify/multipart's limit errors other than a too-large file (all 413). */
const MULTIPART_LIMIT_CODES = new Set(['FST_PARTS_LIMIT', 'FST_FIELDS_LIMIT', 'FST_FILES_LIMIT']);

/** A ZodError thrown by `schema.parse()` in a handler (duck-typed: no instanceof across zod copies). */
function zodIssues(error: unknown): ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> | null {
  if (!(error instanceof Error) || error.name !== 'ZodError') return null;
  const issues = (error as { issues?: unknown }).issues;
  return Array.isArray(issues) ? issues : null;
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    // A multipart limit hit while a FILE part is already being read: the plugin
    // destroys that file stream, so the handler's toBuffer() rejects with a bare
    // "Premature close" (no status) instead of FST_FIELDS_LIMIT and the like.
    // Typical case: many fields, then the file. On a multipart request that is
    // a limit hit; a client that hung up mid-upload lands here too, but nobody
    // is left to read the answer. Without this it would be a logged 500.
    if (error.code === 'ERR_STREAM_PREMATURE_CLOSE' && request.isMultipart?.()) {
      return reply.status(413).send(errorResponse('MULTIPART_LIMIT', 'Too many form fields or files in this upload'));
    }

    // AppError — our typed errors (use duck-type check to avoid instanceof issues)
    if (isAppError(error)) {
      if (error.statusCode >= 500) {
        Sentry.captureException(error, { tags: { reqId: request.id, route: request.routeOptions.url ?? '(unmatched)' } });
      }
      return reply
        .status(error.statusCode)
        .send(errorResponse(error.code, error.message, error.retryAfterSeconds, error.fields));
    }

    // Wrong input caught by a route schema: `validation` holds the items and
    // `validationContext` the request part (body, querystring, params, headers).
    if (error.validation) {
      const fail = validationError(fieldsFromSchemaValidation(error.validation, error.validationContext));
      return reply.status(fail.statusCode).send(errorResponse(fail.code, fail.message, undefined, fail.fields));
    }

    // Wrong input caught by `schema.parse()` inside a handler.
    const issues = zodIssues(error);
    if (issues) {
      const fail = validationError(fieldsFromZodIssues(issues));
      return reply.status(fail.statusCode).send(errorResponse(fail.code, fail.message, undefined, fail.fields));
    }

    // Fastify plugin errors (malformed JSON, file size, rate limiting, etc.)
    // These have statusCode properties but aren't AppError instances
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      // Too many parts, fields or files in one multipart upload (MULTIPART_LIMITS
      // in libs/storage/file-validator.ts). 413 like a too-large file, but with
      // its own code so the client does not tell the user their file is too big.
      if (MULTIPART_LIMIT_CODES.has(error.code)) {
        return reply
          .status(413)
          .send(errorResponse('MULTIPART_LIMIT', 'Too many form fields or files in this upload'));
      }

      // Parser messages can quote input. Return a fixed message for each known
      // category and a fixed fallback for other client errors from plugins.
      const errorCodeMap: Record<number, { code: string; message: string }> = {
        413: { code: 'FILE_TOO_LARGE', message: 'File size exceeds the maximum allowed limit' },
        415: { code: 'BAD_REQUEST', message: 'Unsupported media type' },
        429: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests. Please try again later' },
      };

      const errorInfo = errorCodeMap[error.statusCode] ?? {
        code: 'BAD_REQUEST',
        message: 'Bad request',
      };

      return reply.status(error.statusCode).send(errorResponse(errorInfo.code, errorInfo.message));
    }

    // Unexpected error — capture in Sentry (safe no-op when SDK uninitialized),
    // then log and return a generic 500. reqId ties the event to the log line.
    const requestId = request.id || 'unknown';
    const route = request.routeOptions.url ?? '(unmatched)';
    Sentry.captureException(error, { tags: { reqId: requestId, route } });
    logger.error(
      {
        err: error,
        reqId: requestId,
        route,
        method: request.method,
      },
      'Unhandled request error',
    );

    return reply.status(500).send(errorResponse('INTERNAL_ERROR', 'Internal server error'));
  });
}
