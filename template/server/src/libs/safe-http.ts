/**
 * The guarded outbound client for URLs that came from a user (an avatar or
 * import "from a link", webhooks, link previews). A URL like that must never
 * reach the database, Redis, Coolify's internal services or a cloud metadata
 * endpoint (SSRF). Trusted, hard-coded URLs use httpClient (libs/http.ts).
 *
 * Every connection is checked, not just the URL as written:
 * - http: and https: only (no file:, data:, ftp:, ...);
 * - an IP literal in the URL (first hop, or any redirect hop) must be a public
 *   address (isForbiddenOutboundIp, libs/url-safety.ts);
 * - a hostname is resolved by our own lookup, which refuses it when ANY answer
 *   is not public, and the socket then connects to exactly the addresses that
 *   were checked: a DNS answer cannot change between the check and the
 *   connection (DNS rebinding);
 * - redirects: at most 3, each hop checked the same way. A different origin
 *   receives no caller-supplied headers and only bodyless GET/HEAD requests;
 * - environment proxies are ignored (with a proxy the lookup would check the
 *   proxy, and the proxy would fetch the internal target for us);
 * - a 10 s total deadline and a 10 MB body cap, which callers may lower.
 *
 * A refused request throws OutboundHttpError with kind 'blocked' (a generic 500
 * unless the caller handles it, e.g. as "this link is not allowed").
 */
import dns, { type LookupAddress } from 'node:dns';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { isIP } from 'node:net';
import type { AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import { createHttpClient, MAX_BODY_BYTES, OutboundHttpError, OUTBOUND_BLOCKED } from '@libs/http.js';
import { isForbiddenOutboundIp } from '@libs/url-safety.js';

const SAFE_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

type Resolve = (hostname: string, options: { all: true; family?: number }) => Promise<LookupAddress[]>;

const systemResolve: Resolve = (hostname, options) => dns.promises.lookup(hostname, options);

/** The error our guards raise inside axios (recognised by libs/http.ts as kind 'blocked'). */
function blocked(): Error {
  return Object.assign(new Error('Outbound request refused: the target is not a public address'), {
    code: OUTBOUND_BLOCKED,
  });
}

/** The hostname as an IP literal (brackets stripped), or null when it is a name. */
function literalIp(hostname: string): string | null {
  const host = hostname.replace(/^\[|\]$/g, '');
  return isIP(host) ? host : null;
}

/** Whether a target (protocol + hostname) may be connected to, before any DNS. */
function isAllowedTarget(target: URL, isForbidden: (ip: string) => boolean): boolean {
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username || target.password) return false;
  const ip = literalIp(target.hostname);
  return ip === null || !isForbidden(ip);
}

function boundedLimit(value: number | undefined, ceiling: number, minimum = 0): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= minimum ? Math.min(value, ceiling) : ceiling;
}

export interface SafeHttpOptions {
  /** DNS resolver (tests inject one). */
  resolve?: Resolve;
  /** Address policy (tests may loosen it for a local server; production never). */
  isForbidden?: (ip: string) => boolean;
}

export function createSafeHttpClient({
  resolve = systemResolve,
  isForbidden = isForbiddenOutboundIp,
}: SafeHttpOptions = {}): AxiosInstance {
  // Every hostname connection resolves here; the socket uses only checked addresses.
  const lookup = async (hostname: string, options: { family?: number } = {}): Promise<LookupAddress[]> => {
    const answers = await resolve(hostname, { all: true, family: options.family || undefined });
    if (answers.length === 0 || answers.some((answer) => isForbidden(answer.address))) throw blocked();
    return answers;
  };

  // Explicit agents also avoid Node's opt-in proxy-aware global agents.
  const httpAgent = new HttpAgent();
  const httpsAgent = new HttpsAgent();
  const client = createHttpClient({ timeout: SAFE_TIMEOUT_MS, maxRedirects: MAX_REDIRECTS });

  // First hop: refuse before anything is sent (an IP literal never reaches the lookup).
  client.interceptors.request.use((config: InternalAxiosRequestConfig): InternalAxiosRequestConfig => {
    let target: URL;
    try {
      target = new URL(client.getUri(config));
    } catch {
      throw new OutboundHttpError('blocked');
    }
    if (!isAllowedTarget(target, isForbidden)) throw new OutboundHttpError('blocked');

    // The URL validated here is the one handed to the adapter. The transport
    // and ceilings are policy, even when a caller changes Axios options.
    config.url = target.href;
    config.baseURL = undefined;
    config.params = undefined;
    config.adapter = 'http';
    config.httpVersion = 1;
    config.transport = undefined;
    config.socketPath = undefined;
    config.proxy = false;
    config.httpAgent = httpAgent;
    config.httpsAgent = httpsAgent;
    config.lookup = lookup;
    config.family = undefined;
    config.headers.delete('Host');
    config.maxRedirects = boundedLimit(config.maxRedirects, MAX_REDIRECTS);
    config.maxBodyLength = boundedLimit(config.maxBodyLength, MAX_BODY_BYTES);
    config.maxContentLength = boundedLimit(config.maxContentLength, MAX_BODY_BYTES);
    config.timeout = boundedLimit(config.timeout, SAFE_TIMEOUT_MS, 1);

    // Apply a wall-clock deadline as well as Axios's transport timeout. The
    // signal starts before lookup and stays active across redirects and reads.
    const deadline = AbortSignal.timeout(config.timeout);
    config.signal = config.signal instanceof AbortSignal ? AbortSignal.any([config.signal, deadline]) : deadline;

    let origin = target.origin;
    const canRedirectAcrossOrigins = ['get', 'head'].includes(config.method?.toLowerCase() ?? 'get') && config.data == null;
    config.beforeRedirect = (options): void => {
      // IP literals bypass DNS, so reapply the destination policy at each hop.
      const next = new URL(String(options.href));
      if (!isAllowedTarget(next, isForbidden)) throw blocked();
      if (next.origin !== origin) {
        if (!canRedirectAcrossOrigins) throw blocked();
        options.headers = {};
        options.auth = undefined;
      }
      origin = next.origin;
    };
    return config;
  });

  return client;
}

/** For URLs a user supplied. Trusted, hard-coded URLs: httpClient (libs/http.ts). */
export const safeHttpClient: AxiosInstance = createSafeHttpClient();
