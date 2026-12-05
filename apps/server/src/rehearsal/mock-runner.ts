import type { ProtocolEvent, RehearsalRunner, RunnerContext } from './types.js';

export interface MockRunnerOptions { yieldEveryTicks?: number }

export function createMockRunner(options: MockRunnerOptions = {}): RehearsalRunner {
  const yieldEveryTicks = options.yieldEveryTicks ?? 1;
  if (!Number.isSafeInteger(yieldEveryTicks) || yieldEveryTicks < 1) throw new Error('yieldEveryTicks must be a positive integer');
  return Object.freeze({
    kind: 'mock' as const,
    async run(context: RunnerContext) {
      const checkCancelled = () => { if (context.signal.aborted) throw new DOMException('Rehearsal cancelled', 'AbortError'); };
      const emit = (sequence: number, tick: number, phase: ProtocolEvent['phase'], type: ProtocolEvent['type'], payload: ProtocolEvent['payload']) => context.emit({
        protocolVersion: 1, runId: context.runId, requestId: `mock-${sequence}`, sequence, tick, phase, type, payload,
      });
      await context.phase('loading');
      checkCancelled();
      await context.phase('running');
      checkCancelled();
      const input = context.input;
      const metadata = {
        kind: 'mock-metadata-only', projectId: input.projectId, projectVersion: input.projectSnapshot.version as string,
        sourceRevision: input.expectedUpdatedAt, inputHash: input.inputHash, candidateOperationCount: input.candidateOperations.length,
      };
      await emit(1, 0, 'initial', 'keyframe', { metadata, mockTick: 0 });
      let sequence = 2;
      const ticks = Number((input.scenario.ticks as number | undefined) ?? 1);
      for (let tick = 1; tick <= ticks; tick++) {
        checkCancelled();
        await emit(sequence++, tick, 'tick-boundary', 'delta', { changes: [{ key: 'mockTick', before: tick - 1, after: tick }] });
        if (tick % yieldEveryTicks === 0) await new Promise<void>(resolve => setImmediate(resolve));
      }
      checkCancelled();
      await context.phase('collecting');
      await emit(sequence, ticks, 'final', 'keyframe', { metadata, mockTick: ticks });
      await context.log(`Mock runner recorded ${ticks} synthetic tick marker(s); no Minecraft engine or candidate operation was executed.`);
    },
  });
}
