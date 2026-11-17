/**
 * Outbound HTTP.
 *
 * `httpClient` is for TRUSTED, hard-coded URLs (provider APIs, Cloudflare's IP
 * list). A URL that came from a user must go through `safeHttpClient`
 * (libs/safe-http.ts), which refuses internal addresses.
 *
 * Both are built by `createHttpClient`, which adds:
 * - logging of every call (debug) and failure (error), with the URL passed
 *   through redactUrl: credentials, query strings (API keys!) and bot tokens
 *   never reach the logs; bodies and headers are never logged;
 * - a 10 MB cap on request and response bodies;
 * - one error type for every failure, OutboundHttpError: unhandled it is the
 *   same generic 500 as before (code INTERNAL_ERROR, nothing upstream leaks),
 *   while the caller can read `kind` and `status` to handle "not found" or retry
 *   only timeouts. Raw transport errors remain local to the interceptor.
 */
import { Readable } from 'node:stream';
import axios, {
  type AxiosError,
  type AxiosInstance,
  type CreateAxiosDefaults,
  type InternalAxiosRequestConfig,
  type AxiosResponse,
  isAxiosError,
} from 'axios';
import { logger } from '@libs/logger.js';
import { redactUrl } from '@libs/url-safety.js';
import { InternalError } from '@shared/errors/errors.js';

const TIMEOUT_MS = 30_000;
/** Largest request or response body any outbound call may carry. */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

/** Error code our own guards put on a refused request (libs/safe-http.ts). */
export const OUTBOUND_BLOCKED = 'OUTBOUND_BLOCKED';

export type OutboundFailureKind = 'http' | 'timeout' | 'network' | 'blocked' | 'too-large';

/**
 * Every outbound failure. Extends InternalError with the SAME code and message,
 * so an unhandled one answers the same generic 500 as before. `status` is the
 * upstream HTTP status when there was a response. Do not attach the original
 * error: Axios keeps headers and payloads on it, and error serializers can
 * follow even a non-enumerable cause.
 */
export class OutboundHttpError extends InternalError {
  readonly kind: OutboundFailureKind;
  readonly status?: number;

  constructor(kind: OutboundFailureKind, options: { status?: number } = {}) {
    super('Outbound HTTP request failed');
    this.kind = kind;
    this.status = options.status;
  }
}

/** True when this error, or one it wraps, was refused by our own guards. */
function wasBlocked(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if ((current as { code?: unknown }).code === OUTBOUND_BLOCKED) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function failureKind(error: AxiosError): OutboundFailureKind {
  if (wasBlocked(error)) return 'blocked';
  if (error.response) return 'http';
  if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') return 'timeout';
  if (error.code === 'ERR_CANCELED' && error.config?.signal instanceof AbortSignal
      && error.config.signal.reason?.name === 'TimeoutError') return 'timeout';
  if (typeof error.message === 'string' && error.message.includes('maxContentLength')) return 'too-large';
  if (typeof error.message === 'string' && error.message.includes('maxBodyLength')) return 'too-large';
  return 'network';
}

/** Axios can fail a streaming body after the request promise has resolved. */
function safeResponseStream(source: Readable): Readable {
  async function* readBody(): AsyncGenerator<Buffer> {
    try {
      yield* source;
    } catch (error) {
      const kind = isAxiosError(error) ? failureKind(error) : 'network';
      throw new OutboundHttpError(kind);
    }
  }
  const stream = Readable.from(readBody(), { objectMode: false });
  // An aborted stream can fail before its caller starts reading. Preserve
  // that failure for the iterator and release the source on early close.
  source.on('error', () => {});
  stream.once('close', () => source.destroy());
  return stream;
}

/** URLs as they may be logged. */
const safeUrl = (url: string | undefined): string | undefined => (url === undefined ? undefined : redactUrl(url));

/** An axios instance with our logging, size caps and error type. */
export function createHttpClient(config: CreateAxiosDefaults = {}): AxiosInstance {
  const client = axios.create({
    timeout: TIMEOUT_MS,
    maxContentLength: MAX_BODY_BYTES,
    maxBodyLength: MAX_BODY_BYTES,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    ...config,
  });

  // Request interceptor — log every outbound call
  client.interceptors.request.use(
    (requestConfig: InternalAxiosRequestConfig): InternalAxiosRequestConfig => {
      logger.debug(
        {
          method: requestConfig.method?.toUpperCase(),
          url: safeUrl(requestConfig.url),
          baseURL: safeUrl(requestConfig.baseURL),
        },
        '[HTTP] Outbound request',
      );
      return requestConfig;
    },
    (error: unknown): never => {
      // A guard registered after this interceptor (it runs first) refused the
      // request: keep its typed error, do not turn it into a setup failure.
      if (error instanceof OutboundHttpError) throw error;
      logger.error('[HTTP] Request setup failed');
      throw new InternalError('Outbound HTTP request could not be constructed');
    },
  );

  // Response interceptor — log responses and turn every failure into OutboundHttpError
  client.interceptors.response.use(
    (response: AxiosResponse): AxiosResponse => {
      logger.debug(
        {
          method: response.config.method?.toUpperCase(),
          url: safeUrl(response.config.url),
          status: response.status,
        },
        '[HTTP] Outbound response',
      );
      if (response.config.responseType === 'stream' && response.data instanceof Readable) {
        response.data = safeResponseStream(response.data);
      }
      return response;
    },
    (error: unknown): never => {
      // Already ours (a guard refused the request before axios sent it).
      if (error instanceof OutboundHttpError) {
        logger.error({ kind: error.kind }, '[HTTP] Outbound request refused');
        throw error;
      }
      if (isAxiosError(error)) {
        const kind = failureKind(error);
        const status = error.response?.status;
        logger.error(
          {
            method: error.config?.method?.toUpperCase(),
            url: safeUrl(error.config?.url),
            status,
            kind,
          },
          '[HTTP] Outbound request failed',
        );
        throw new OutboundHttpError(kind, { status });
      }
      logger.error('[HTTP] Unexpected outbound error');
      throw new OutboundHttpError('network');
    },
  );

  return client;
}

/** For trusted, hard-coded URLs only. User-supplied URLs: safeHttpClient (libs/safe-http.ts). */
const httpClient: AxiosInstance = createHttpClient();

export { httpClient };
