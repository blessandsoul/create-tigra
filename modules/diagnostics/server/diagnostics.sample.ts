import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Add static, application-owned summaries here. Never interpolate inputs. */
export const diagnosticMessages = {
  DEPENDENCY_TIMEOUT: 'A dependency operation timed out',
  DEPENDENCY_UNAVAILABLE: 'A dependency connection failed',
  DEPENDENCY_HTTP_FAILURE: 'A dependency returned an unsuccessful HTTP response',
  DEPENDENCY_RESPONSE_LIMIT: 'A dependency response exceeded its configured size limit',
  DEPENDENCY_TARGET_REJECTED: 'The configured dependency target was rejected',
  DATABASE_UNAVAILABLE: 'The database connection was unavailable',
  DATABASE_POOL_TIMEOUT: 'The database pool did not provide a connection in time',
  SERVICE_UNAVAILABLE: 'A required service was temporarily unavailable',
} as const;

export type DiagnosticReason = keyof typeof diagnosticMessages;
export type DiagnosticSeverity = 'error' | 'warning';
export type DiagnosticSource = 'request' | 'job' | 'operation';
export interface DiagnosticFrame { file: string; line: number | null; function: string | null }
export interface DiagnosticContext { severity: DiagnosticSeverity; source: DiagnosticSource; label: string }
export interface DiagnosticSample extends DiagnosticContext {
  groupId: string;
  code: string | null;
  message: string;
  frames: DiagnosticFrame[];
}

const serverRoot = fileURLToPath(new URL('../../../', import.meta.url));
const dependencyCodes = new Map<string, DiagnosticReason>([
  ['ETIMEDOUT', 'DEPENDENCY_TIMEOUT'], ['ECONNABORTED', 'DEPENDENCY_TIMEOUT'],
  ['ECONNREFUSED', 'DEPENDENCY_UNAVAILABLE'], ['ECONNRESET', 'DEPENDENCY_UNAVAILABLE'],
  ['ENOTFOUND', 'DEPENDENCY_UNAVAILABLE'], ['EAI_AGAIN', 'DEPENDENCY_UNAVAILABLE'],
  ['P1001', 'DATABASE_UNAVAILABLE'], ['P1017', 'DATABASE_UNAVAILABLE'], ['P2024', 'DATABASE_POOL_TIMEOUT'],
  ['SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'],
]);
const outboundKinds = new Map<string, DiagnosticReason>([
  ['timeout', 'DEPENDENCY_TIMEOUT'], ['network', 'DEPENDENCY_UNAVAILABLE'],
  ['http', 'DEPENDENCY_HTTP_FAILURE'], ['too-large', 'DEPENDENCY_RESPONSE_LIMIT'],
  ['blocked', 'DEPENDENCY_TARGET_REJECTED'],
]);
const fallback: Record<DiagnosticSource, string> = {
  request: 'Unexpected request failure', job: 'Unexpected job failure', operation: 'Unexpected operation failure',
};

/** Drop the complete message header, including multiline messages. Accept
 * only structured V8 frames under this app's src or dist directory. */
function applicationFrames(error: Error): DiagnosticFrame[] {
  const stack = error.stack;
  const header = `${Error.prototype.toString.call(error)}\n`;
  if (!stack?.startsWith(header)) return [];
  const frames: DiagnosticFrame[] = [];
  for (const row of stack.slice(header.length, header.length + 4_096).split('\n')) {
    const match = /^\s+at (?:(.*?) \()?(.+):(\d+):\d+\)?$/.exec(row);
    if (!match) continue;
    const [, name, location, line] = match;
    let absolute: string;
    try { absolute = location.startsWith('file:') ? fileURLToPath(location) : location; } catch { continue; }
    if (!path.isAbsolute(absolute)) continue;
    const file = path.relative(serverRoot, absolute).split(path.sep).join('/');
    if (file.length > 180 || !/^(?:src|dist)\/(?:[\w.-]+\/)*[\w.-]+\.(?:ts|js)$/.test(file) ||
        /\/modules\/diagnostics\/diagnostics\.(?:context|sample)\./.test(file)) continue;
    const compiled = file.startsWith('dist/');
    const functionName = name?.replace(/^async /, '');
    frames.push({
      file: compiled ? file.replace(/^dist\//, 'src/').replace(/\.js$/, '.ts') : file,
      // Compiled line numbers do not refer to the source file without source maps.
      line: compiled ? null : Number(line),
      function: functionName && /^[\w.$<>]{1,100}$/.test(functionName) ? functionName : null,
    });
    if (frames.length === 4) break;
  }
  return frames;
}

/** Raw exception messages and arbitrary error codes never enter a stored row. */
export function diagnosticSample(context: DiagnosticContext, error?: unknown, reason?: DiagnosticReason): DiagnosticSample {
  let code = reason && Object.hasOwn(diagnosticMessages, reason) ? reason : undefined;
  let frames: DiagnosticFrame[] = [];
  if (error instanceof Error) {
    const { code: rawCode, kind } = error as Error & { code?: string; kind?: string };
    code ??= (error.name === 'OutboundHttpError' && kind ? outboundKinds.get(kind) : undefined) ??
      (rawCode ? dependencyCodes.get(rawCode) : undefined);
    frames = applicationFrames(error);
  }
  const location = frames[0];
  const groupId = createHash('sha256').update(JSON.stringify([
    context.severity, context.source, context.label,
    code ?? null, location?.file ?? null, location?.function ?? null,
  ])).digest('hex');
  return { ...context, groupId, code: code ?? null, message: code ? diagnosticMessages[code] : fallback[context.source], frames };
}
