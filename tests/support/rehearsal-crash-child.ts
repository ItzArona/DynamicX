import { RehearsalManager, type RehearsalRunner } from '../../apps/server/src/rehearsal/index.js';
import { makeProject } from './rehearsal-fixtures.js';
import { requestFor } from './rehearsal-api.js';

const dataRoot = process.argv[2];
if (!dataRoot) throw new Error('The crash fixture requires its isolated dataRoot.');

const runner: RehearsalRunner = {
  kind: 'mock',
  async run(context) {
    await context.phase('loading');
    await context.phase('running');
    const queued = await manager.start(requestFor(makeProject(), 0));
    process.stdout.write(JSON.stringify({ active: context.runId, queued: queued.runId }) + '\n');
    // Intentional child exit leaves genuine on-disk nonterminal tasks and a stale lock.
    // No existing user process is signalled, and the manager is deliberately not closed.
    process.exit(0);
  },
};
const manager = await RehearsalManager.open({ dataRoot, runner });
await manager.start(requestFor(makeProject(), 0));
