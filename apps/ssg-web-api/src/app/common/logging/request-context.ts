import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestStage {
  name: string;
  durationMs: number;
}

export interface RequestContext {
  requestId: string;
  stages?: RequestStage[];
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

/**
 * Times one stage of the current request. Durations are reported in the
 * completion log line (with the request ID) and in the Server-Timing header.
 * Repeated stage names are summed.
 */
export async function timeStage<T>(
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  const context = requestContext.getStore();
  if (!context) return work();
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    recordStage(context, name, performance.now() - startedAt);
  }
}

export function timeStageSync<T>(name: string, work: () => T): T {
  const context = requestContext.getStore();
  if (!context) return work();
  const startedAt = performance.now();
  try {
    return work();
  } finally {
    recordStage(context, name, performance.now() - startedAt);
  }
}

function recordStage(
  context: RequestContext,
  name: string,
  durationMs: number,
): void {
  context.stages ??= [];
  const existing = context.stages.find((stage) => stage.name === name);
  if (existing) existing.durationMs += durationMs;
  else context.stages.push({ name, durationMs });
}

export function serverTimingHeader(stages: RequestStage[]): string {
  return stages
    .map(
      (stage) =>
        `${stage.name.replace(/[^A-Za-z0-9_-]/g, '_')};dur=${stage.durationMs.toFixed(1)}`,
    )
    .join(', ');
}
