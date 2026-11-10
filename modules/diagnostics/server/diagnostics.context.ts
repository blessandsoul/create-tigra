import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';
import type { DiagnosticCollector } from './diagnostics.collector.js';
import { diagnosticSample, type DiagnosticContext, type DiagnosticReason } from './diagnostics.sample.js';

interface Scope {
  collector: DiagnosticCollector;
  label: string;
  source: 'request' | 'job';
  captured: WeakSet<object>;
}

const scopes = new AsyncLocalStorage<Scope | undefined>();
const collectorDecorator = Symbol('diagnosticsCollector');

export const DIAGNOSTICS_PATH = '/admin/diagnostics';

export function bindDiagnostics(app: FastifyInstance, collector: DiagnosticCollector): void {
  // Fastify inherits decorators into child plugin scopes, including jobs
  // that are registered by a future feature plugin.
  app.decorate(collectorDecorator, collector);
  app.addHook('onRequest', (request, _reply, done) => {
    const route = request.routeOptions.url;
    // Suppress the whole scope so explicit captures in the read path are also excluded.
    if (route === DIAGNOSTICS_PATH || route === `/api/v1${DIAGNOSTICS_PATH}`) {
      return scopes.run(undefined, done);
    }
    const label = route && route.length <= 170 && !request.is404 ? route : '(unmatched)';
    scopes.run({ collector, label: `${request.method} ${label}`, source: 'request', captured: new WeakSet() }, done);
  });
}

export function withDiagnosticJob<T>(app: FastifyInstance, name: string, run: () => T): T {
  // The scheduler also accepts thin app adapters that only manage onClose.
  if (name === 'diagnostics-flush' || !app.hasDecorator?.(collectorDecorator)) return scopes.run(undefined, run);
  const collector = app.getDecorator<DiagnosticCollector>(collectorDecorator);
  const label = /^[a-z][a-z0-9._-]{0,79}$/.test(name) ? name : '(unnamed job)';
  return scopes.run({ collector, label, source: 'job', captured: new WeakSet() }, run);
}

function capture(scope: Scope, context: DiagnosticContext, error?: unknown, reason?: DiagnosticReason): void {
  const track = context.severity === 'error' && typeof error === 'object' && error !== null;
  if (track && scope.captured.has(error)) return;
  try {
    scope.collector.record(diagnosticSample(context, error, reason));
    // Scope deduplication to one request or run. A reused Error in another
    // request is another occurrence. Weak references let long jobs release errors.
    if (track) scope.captured.add(error);
  } catch {
    // Diagnostics must never alter the request or job, even if an error
    // supplies a throwing accessor in place of ordinary stack properties.
  }
}

export function captureRequestFailure(error: unknown): void {
  const scope = scopes.getStore();
  if (scope?.source === 'request') capture(scope, { severity: 'error', source: 'request', label: scope.label }, error);
}

export function captureJobFailure(error: unknown): void {
  const scope = scopes.getStore();
  if (scope?.source === 'job') capture(scope, { severity: 'error', source: 'job', label: scope.label }, error);
}

/** Use a static operation label and a reason from diagnosticMessages. Pass
 * the same Error if it may be rethrown so automatic capture can deduplicate it. */
export function recordDiagnostic(input: {
  severity: 'error' | 'warning'; operation: string; reason: DiagnosticReason; error?: unknown;
}): void {
  const scope = scopes.getStore();
  if (!scope || !/^[a-z][a-z0-9._-]{0,79}$/.test(input.operation)) return;
  capture(scope, { severity: input.severity, source: 'operation', label: input.operation }, input.error ?? new Error(), input.reason);
}
