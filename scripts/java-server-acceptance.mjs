#!/usr/bin/env node
// Explicit opt-in only. No server is ever launched in the supplied source directory.
// DYNAMICX_JAVA_ACCEPTANCE=1; SOURCE and CLIENT are required; ENGINE for Service,
// BINARY for SEA MCP. Prefix these names with DYNAMICX_JAVA_ACCEPTANCE_.
// MODE=service|mcp|both (default both); OUTPUT is an optional evidence parent.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const prefix = 'DYNAMICX_JAVA_ACCEPTANCE_';
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const marker = '.dynamicx-java-acceptance-owned.json';
const ignoredCopy = new Set(['world', 'worlds', 'logs', 'crash-reports', 'crashdumps', 'backups', '.git']);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';

function contained(parent, path) {
  const rel = relative(parent, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Reject links instead of silently hashing one object and executing a different one.
async function snapshot(directory) {
  const files = [];
  let total = 0;
  async function visit(path, depth = 0) {
    assert(depth < 48, 'source directory nesting exceeds acceptance budget');
    const info = await lstat(path);
    assert(!info.isSymbolicLink(), `source contains a symbolic link: ${relative(directory, path)}`);
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(join(path, name), depth + 1);
    } else {
      assert(info.isFile(), 'source must contain only regular files and directories');
      total += info.size;
      assert(files.length < 150000 && total < 8 * 1024 ** 3, 'source exceeds isolated-copy budget');
      files.push({ path: relative(directory, path).split(sep).join('/'), bytes: info.size, sha256: await digest(path) });
    }
  }
  await visit(directory);
  return { files, bytes: total, sha256: sha(JSON.stringify(files)) };
}

async function required(name) {
  assert(process.env[prefix + name], `Required opt-in environment: ${prefix + name}`);
  return realpath(resolve(process.env[prefix + name]));
}

async function save(directory, name, value) {
  await writeFile(join(directory, name), json(value), { flag: 'wx' });
}

async function freePort() {
  const server = createServer();
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });
  const port = server.address().port;
  await new Promise((ok, bad) => server.close(error => error ? bad(error) : ok()));
  return port;
}

async function bounded(action, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([action(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${milliseconds}ms`)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function openService(paths) {
  const { tsImport } = await import('tsx/esm/api');
  const { Service } = await tsImport('../apps/server/src/service.ts', import.meta.url);
  const service = new Service(root, paths.data, 0, {
    sources: [paths.source], temporaryRoot: paths.runtime, startupTimeoutMs: 120000,
  });
  try {
    await service.init();
    assert(service.engineReady, 'actual editor engine must initialize');
  } catch (error) { await service.close(); throw error; }
  return {
    ownerPid: process.pid,
    async call(name, args) {
      const response = await service.call(name, args);
      return name === 'project_create' ? { projectId: response.project.id, version: response.project.version } : response.result;
    },
    close: () => service.close(),
  };
}

async function openMcp(paths) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) =>
    value !== undefined && !key.startsWith('DYNAMICX_') && key !== 'NODE_OPTIONS'));
  Object.assign(env, {
    DYNAMICX_RUNTIME_SOURCES: JSON.stringify([paths.source]), DYNAMICX_RES_ROOT: paths.resources,
    TMP: paths.runtime, TEMP: paths.runtime, TMPDIR: paths.runtime,
  });
  const client = new Client({ name: 'dynamicx-real-java-acceptance', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: paths.executable, args: ['--stdio', '--port', String(await freePort()), '--data-dir', paths.data, '--resources', paths.resources],
    cwd: paths.cwd, env, stderr: 'pipe',
  });
  // Diagnostics may contain host configuration. Keep them out of persisted evidence.
  transport.stderr?.resume();
  try { await bounded(() => client.connect(transport), 30000, 'SEA MCP connect'); }
  catch (error) { await transport.close(); throw error; }
  const tools = new Set((await client.listTools()).tools.map(tool => tool.name));
  for (const name of ['project_create', 'project_open', 'command_set', 'export_world', 'dry_run', 'dry_run_inspect', 'dry_run_cancel'])
    assert(tools.has(name), `SEA public MCP tool missing: ${name}`);
  return {
    async call(name, args) {
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
      assert(!response.isError, `MCP ${name}: ${JSON.stringify(response)}`);
      assert(response.structuredContent, `${name} must provide structured output`);
      return response.structuredContent.result;
    },
    async close() { await client.close(); await transport.close(); },
  };
}

async function inspectAll(api, projectId, runId) {
  let result = await api.call('dry_run_inspect', { projectId, runId, limit: 100 });
  const events = [...result.events], logs = [...result.logs.entries];
  let sequence = result.nextAfterSequence, offset = result.logs.nextOffset;
  for (let pages = 0; result.hasMore; pages++) {
    assert(pages < 100 && Number.isSafeInteger(sequence), 'event pagination must make bounded progress');
    const page = await api.call('dry_run_inspect', { projectId, runId, limit: 100, afterSequence: sequence });
    events.push(...page.events);
    assert(!page.hasMore || page.nextAfterSequence > sequence, 'event cursor must advance');
    sequence = page.nextAfterSequence;
    result = { ...page, logs: result.logs };
  }
  for (let pages = 0; offset !== null && offset !== undefined; pages++) {
    assert(pages < 100, 'log pagination exceeded bounded evidence budget');
    const page = await api.call('dry_run_inspect', { projectId, runId, limit: 100, logOffset: offset });
    logs.push(...page.logs.entries);
    assert(!page.logs.hasMore || page.logs.nextOffset > offset, 'log cursor must advance');
    offset = page.logs.nextOffset;
  }
  return { ...result, events, logs: { ...result.logs, entries: logs, nextOffset: null, hasMore: false } };
}

async function poll(api, projectId, runId, predicate, timeoutMs = 210000) {
  const deadline = Date.now() + timeoutMs;
  let previous;
  while (Date.now() < deadline) {
    const run = await api.call('dry_run_inspect', { projectId, runId, limit: 100 });
    if (run.executionStatus !== previous) {
      console.log(`Java acceptance ${runId}: ${run.executionStatus}`);
      previous = run.executionStatus;
    }
    if (predicate(run)) return run;
    if (terminal.has(run.executionStatus)) throw new Error(`Unexpected terminal state: ${run.executionStatus} ${JSON.stringify(run.error)}`);
    await delay(200);
  }
  throw new Error(`Java acceptance deadline reached for ${runId}`);
}

async function ownership(runtime, run) {
  const roots = [];
  for (const name of await readdir(runtime)) {
    const directory = join(runtime, name);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    let owner;
    try { owner = JSON.parse(await readFile(join(directory, '.dynamicx-rehearsal-owned.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const log = run.logs.entries.map(entry => entry.text).join('\n');
    if (log.includes(`run=${run.runId}; instance=${owner.sessionId};`)) roots.push({ directory, ownerPid: owner.ownerPid });
  }
  const text = run.logs.entries.map(entry => entry.text).join('\n');
  const match = /Owned server ready; pid=(\d+); version=1\.21\.1; transport=rcon/.exec(text);
  const pid = match ? Number(match[1]) : undefined;
  assert.equal(roots.length, 1, 'one marked direct-owned clone must exist while the actual run is active');
  assert(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid), 'actual owned Java child must be alive');
  return { ...roots[0], pid };
}

async function runtimeTemporaryEntries(directory) {
  const pending = [], jvmTemporaryArtifacts = [];
  for (const name of await readdir(directory)) {
    const path = join(directory, name), info = await lstat(path);
    // A JVM using this dedicated TMP also creates perf-data and JNA cache directories.
    // Never confuse these narrowly checked auxiliary files with an owned runtime instance.
    if (!info.isSymbolicLink() && info.isDirectory() && /^(?:hsperfdata_[\w.-]+|jna-\d+)$/.test(name)) {
      const files = [];
      let auxiliary = true;
      for (const child of await readdir(path)) {
        const entry = await lstat(join(path, child));
        const expectedName = name.startsWith('jna-') ? /^jna\d+\.dll(?:\.x)?$/.test(child) : /^\d+$/.test(child);
        if (entry.isSymbolicLink() || !entry.isFile() || !expectedName) { auxiliary = false; break; }
        files.push({ name: child, bytes: entry.size });
      }
      if (auxiliary) { jvmTemporaryArtifacts.push({ name, files }); continue; }
    }
    pending.push(name);
  }
  return { pending, jvmTemporaryArtifacts };
}

async function cleaned(paths, owner) {
  if (owner) assert(Number.isSafeInteger(owner.pid) && owner.pid > 0, 'cleanup requires an actually observed child PID');
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const { pending, jvmTemporaryArtifacts } = await runtimeTemporaryEntries(paths.runtime);
    const childExited = owner ? !alive(owner.pid) : true;
    let observedDirectoryRemoved = true;
    if (owner?.directory) {
      try { await lstat(owner.directory); observedDirectoryRemoved = false; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!pending.length && childExited && observedDirectoryRemoved)
      return { pid: owner?.pid ?? null, childExited, ownedDirectoriesRemoved: true, jvmTemporaryArtifacts };
    await delay(100);
  }
  throw new Error('Owned child exit and temporary-directory removal exceeded 20000ms');
}

export async function seedJavaAcceptanceProject(api, client, output) {
  await api.call('resource_import', { version: '1.21.1', path: client });
  const created = await api.call('project_create', { name: 'Real Java world import acceptance', version: '1.21.1' });
  const projectId = created.projectId;
  assert.equal(created.version, '1.21.1', 'never substitute another edition or version');
  await api.call('block_batch', { projectId, blocks: [0, 1, 2, 9].map(x => ({ pos: [x, 4, 0], name: 'minecraft:stone', states: {} })) });
  // Keep the repeating block away from both the impulse redstone and any powered solid block.
  // It must start naturally from its exported initial scheduled tick, without RCON activation.
  await api.call('command_set', { projectId, pos: [3, 4, 0], mode: 'impulse', facing: 1,
    alwaysActive: false, tickDelay: 0, command: 'setblock 2 4 0 minecraft:gold_block' });
  const nbt = (await api.call('nbt_get', { projectId, pos: [3, 4, 0] })).nbt;
  assert.equal(nbt.id.value, 'minecraft:command_block');
  assert.equal(nbt.auto.value, 0);
  await api.call('command_set', { projectId, pos: [10, 4, 0], mode: 'repeat', facing: 1,
    alwaysActive: true, tickDelay: 0, command: 'setblock 9 4 0 minecraft:emerald_block' });
  const repeat = (await api.call('nbt_get', { projectId, pos: [10, 4, 0] })).nbt;
  assert.equal(repeat.auto.value, 1);
  assert.equal(repeat.powered.value, 0);
  const structure = await api.call('export_structure', { projectId, includeAir: false });
  // An actual public import roundtrip exercises typed command-block NBT before world export.
  const imported = await api.call('project_create', { name: 'Real Java imported structure', version: '1.21.1' });
  await api.call('import_structure', { projectId: imported.projectId, base64: (await readFile(structure.path)).toString('base64'), origin: [0, 4, 0] });
  const restored = (await api.call('nbt_get', { projectId: imported.projectId, pos: [3, 4, 0] })).nbt;
  assert.equal(restored.Command.value, nbt.Command.value);
  assert.equal(restored.auto.value, 0);
  const restoredRepeat = (await api.call('nbt_get', { projectId: imported.projectId, pos: [10, 4, 0] })).nbt;
  assert.equal(restoredRepeat.Command.value, repeat.Command.value);
  assert.equal(restoredRepeat.auto.value, 1);
  assert.equal(restoredRepeat.powered.value, 0);
  assert.equal((await api.call('project_validate', { projectId: imported.projectId })).valid, true);
  const world = await api.call('export_world', { projectId: imported.projectId, spawn: [0, 6, 0] });
  const { unzipSync } = await import('fflate');
  const archive = unzipSync(await readFile(world.path));
  assert(archive['level.dat'] && archive['region/r.0.0.mca'], 'real Java Anvil world must be exported');
  const target = JSON.parse(Buffer.from(archive['dynamicx/target.json']).toString('utf8'));
  assert.equal(target.version, '1.21.1'); assert.equal(target.loader, 'neoforge'); assert.equal(target.dataVersion, 3955);
  await copyFile(world.path, join(output, 'project-world.zip'));
  await copyFile(structure.path, join(output, 'project-structure.nbt'));
  const snapshot = await api.call('project_open', { projectId: imported.projectId });
  await save(output, 'project-before.json', snapshot);
  return snapshot;
}

function commandOutput(run, command) {
  const event = run.events.find(event => event.payload.command === command);
  assert(event, `actual Java command evidence missing: ${command}`);
  assert.equal(event.payload.source, 'java-rcon');
  return String(event.payload.output);
}

function verifySuccess(run, snapshot) {
  assert.equal(run.executionStatus, 'completed', JSON.stringify(run.error));
  assert.equal(run.fidelity, 'runtime'); assert.equal(run.authoritative, false); assert.equal(run.simulatedTicks, 0);
  assert.equal(run.sourceRevision, snapshot.updatedAt); assert.equal(run.verdict, 'inconclusive');
  assert.equal(run.observationCompleteness.scope, 'runtime-command-and-block-observations');
  const profile = run.engineProvenance;
  assert.equal(profile.kind, 'java'); assert.equal(profile.gameVersion, '1.21.1');
  assert.equal(profile.loader.name.toLowerCase(), 'neoforge');
  assert.match(profile.loader.version, /^21\.1\./);
  const initial = run.events.find(event => event.phase === 'initial' && event.payload.runtimeTick !== undefined);
  const final = run.events.find(event => event.phase === 'final' && event.payload.endTick !== undefined);
  assert(initial && final, 'initial and terminal game-time evidence must both exist');
  assert.equal(initial.payload.source, 'java-plugin');
  assert.equal(final.payload.source, 'java-plugin');
  const hello = initial.payload.handshake;
  assert.equal(hello.pluginName, 'DynamicXJavaRehearsal');
  assert.equal(hello.pluginName, profile.observer.name);
  assert.equal(hello.pluginVersion, profile.observer.version);
  assert.equal(hello.processId, final.payload.cleanup.pid);
  assert.equal(hello.loaderVersion, profile.loader.version);
  assert.equal(hello.capabilities.blockObservation, true);
  assert.deepEqual(initial.payload.tickEvidence, { op: 'tick', tick: initial.payload.runtimeTick });
  assert(final.payload.endTick > initial.payload.runtimeTick && final.payload.observedTicks >= 40, 'actual game time must increase by requested natural ticks');
  assert.equal(final.payload.startTick, initial.payload.runtimeTick);
  const commands = [
    'setblock 1 4 0 minecraft:diamond_block',
    'execute if block 1 4 0 minecraft:diamond_block run time query gametime',
    'execute if block 2 4 0 minecraft:gold_block run time query gametime',
    'execute if block 9 4 0 minecraft:emerald_block run time query gametime',
  ];
  assert.match(commandOutput(run, commands[0]), /Changed the block/i);
  for (const command of commands.slice(1)) assert.match(commandOutput(run, command), /time is \d+/i);
  assert.match(commandOutput(run, 'dynamicx_acceptance_invalid_command'), /Unknown or incomplete command|Incorrect argument/i);
  assert.match(commandOutput(run, 'data get block 3 4 0 Command'), /setblock 2 4 0 minecraft:gold_block/);
  assert.match(commandOutput(run, 'data get block 3 4 0 LastExecution'), /\d+L/);
  assert.match(commandOutput(run, 'data get block 10 4 0 Command'), /setblock 9 4 0 minecraft:emerald_block/);
  assert.match(commandOutput(run, 'data get block 10 4 0 LastExecution'), /\d+L/);
  const blocks = run.events.flatMap(event => event.payload.observations ?? []).flatMap(sample => sample.blocks ?? [sample]);
  const observedNbt = blocks.find(block => block.x === 3 && block.y === 4 && block.z === 0 && block.blockEntity?.nbtPresent);
  assert(observedNbt, 'actual command-block NBT observation must be present');
  assert.match(observedNbt.blockEntity.output, /Command:.*setblock 2 4 0 minecraft:gold_block/);
  const observedRepeat = blocks.findLast(block => block.x === 10 && block.y === 4 && block.z === 0 && block.blockEntity?.nbtPresent);
  assert.equal(observedRepeat?.typeName, 'minecraft:repeating_command_block');
  assert.equal(observedRepeat.status, 'observed');
  assert.ok(observedRepeat.states.facing);
  for (const [x, name] of [[1, 'diamond_block'], [2, 'gold_block'], [9, 'emerald_block']]) {
    const sample = blocks.findLast(block => block.x === x && block.y === 4 && block.z === 0);
    assert.equal(sample?.typeName, 'minecraft:' + name);
    assert.ok(sample.tick >= final.payload.startTick + 40);
  }
  assert.match(observedRepeat.blockEntity.output, /Command:.*setblock 9 4 0 minecraft:emerald_block/);
  assert.match(observedRepeat.blockEntity.output, /auto:\s*1b/);
  assert.match(observedRepeat.blockEntity.output, /powered:\s*0b/);
  assert.match(observedRepeat.blockEntity.output, /LastExecution:\s*\d+L/);
  assert.equal(final.payload.cleanup.cleaned, true); assert.equal(final.payload.cleanup.exitCode, 0); assert.equal(final.payload.cleanup.forced, false);
  assert.equal(final.payload.isolation.networkSandbox, false); assert.equal(final.payload.isolation.hostSecuritySandbox, false);
  return { startTick: initial.payload.runtimeTick, endTick: final.payload.endTick, observedTicks: final.payload.observedTicks,
    commandBlockNaturalExecution: true, autoRepeatNaturalExecution: true, failedCommandOutputRetained: true, cleanup: final.payload.cleanup, profile };
}

async function exercise(mode, settings, output, scratch) {
  const paths = { source: join(scratch, 'source'), runtime: join(scratch, 'runtime'), resources: join(scratch, 'resources'),
    data: join(output, 'data'), cwd: join(scratch, 'unrelated-cwd') };
  for (const directory of [paths.runtime, paths.resources, paths.cwd]) await mkdir(directory);
  await cp(settings.source, paths.source, { recursive: true, filter: path =>
    path === settings.source || !ignoredCopy.has(relative(settings.source, path).split(sep)[0].toLowerCase()) });
  const cloneBefore = await snapshot(paths.source);
  if (mode === 'mcp') {
    paths.executable = join(scratch, process.platform === 'win32' ? 'dynamicx.exe' : 'dynamicx');
    await copyFile(settings.binary, paths.executable); await chmod(paths.executable, 0o755);
    await save(output, 'sea-identity.json', { original: settings.binary, copied: paths.executable, sha256: await digest(paths.executable) });
  }
  if (mode === 'mcp') {
    const info = spawnSync(paths.executable, ['--print-paths'], { cwd: paths.cwd, encoding: 'utf8', timeout: 20000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !key.startsWith('DYNAMICX_') && key !== 'NODE_OPTIONS')) });
    assert.ifError(info.error); assert.equal(info.status, 0, 'SEA information command must exit cleanly');
    const published = JSON.parse(info.stdout);
    assert.equal(published.embedded, true, 'MCP acceptance must use the actual SEA, not a source launcher');
    assert.equal(await realpath(published.root), await realpath(scratch));
  }
  const open = () => mode === 'service' ? openService(paths) : openMcp(paths);
  let api;
  const runs = [], evidence = {};
  try {
    api = await open();
    const snapshot = await seedJavaAcceptanceProject(api, settings.client, output), projectId = snapshot.id;
    const editor = await api.call('project_create', { name: 'Independent concurrent editor', version: '1.21.1' });
    const start = Date.now();
    const job = await api.call('dry_run', { projectId, expectedUpdatedAt: snapshot.updatedAt, wait: false, requirePlugin: true, ticks: 40, observe: [[3, 4, 0], [10, 4, 0], [1, 4, 0], [2, 4, 0], [9, 4, 0]], commands: [
      { tick: 1, command: 'setblock 1 4 0 minecraft:diamond_block' },
      { tick: 2, command: 'setblock 4 4 0 minecraft:redstone_block' },
      { tick: 10, command: 'execute if block 1 4 0 minecraft:diamond_block run time query gametime' },
      { tick: 20, command: 'execute if block 2 4 0 minecraft:gold_block run time query gametime' },
      { tick: 21, command: 'execute if block 9 4 0 minecraft:emerald_block run time query gametime' },
      { tick: 25, command: 'data get block 3 4 0 Command' },
      { tick: 26, command: 'data get block 10 4 0 Command' },
      { tick: 30, command: 'data get block 3 4 0 LastExecution' },
      { tick: 31, command: 'data get block 10 4 0 LastExecution' },
      { tick: 35, command: 'dynamicx_acceptance_invalid_command' },
    ] });
    runs.push({ projectId, runId: job.runId });
    const promptReturnMs = Date.now() - start;
    assert(promptReturnMs < 10000, 'wait=false must return before real Java execution completes');
    const editStart = Date.now();
    await bounded(() => api.call('block_set', { projectId: editor.projectId, pos: [0, 0, 0], block: { name: 'minecraft:stone' } }), 10000, 'independent editor tool');
    assert.equal((await api.call('project_stats', { projectId: editor.projectId })).blockCount, 1);
    const concurrentEditorMs = Date.now() - editStart;
    await poll(api, projectId, job.runId, run => terminal.has(run.executionStatus));
    const success = await inspectAll(api, projectId, job.runId);
    await save(output, 'success.json', success);
    const accepted = verifySuccess(success, snapshot);
    evidence.success = { ...accepted, runId: job.runId, promptReturnMs, concurrentEditorMs,
      externalCleanup: await cleaned(paths, { pid: accepted.cleanup.pid }) };
    assert.deepEqual(await api.call('project_open', { projectId }), snapshot, 'dry_run must not commit its exported or executed project');

    // A real server-side stop creates a failed execution, not just an invalid-input rejection.
    const failed = await api.call('dry_run', { projectId, expectedUpdatedAt: snapshot.updatedAt, wait: false, requirePlugin: true, ticks: 1200,
      observe: [], commands: [{ tick: 1, command: 'stop' }] });
    runs.push({ projectId, runId: failed.runId });
    await poll(api, projectId, failed.runId, run => terminal.has(run.executionStatus));
    const failure = await inspectAll(api, projectId, failed.runId);
    await save(output, 'failure.json', failure);
    assert.equal(failure.executionStatus, 'failed');
    assert(failure.error, 'a failed actual execution must retain its error');
    assert(failure.logs.entries.some(entry => /Owned server ready; pid=\d+; version=1\.21\.1; transport=rcon/.test(entry.text)), 'failure must follow actual game readiness');
    const failedPid = Number(/Owned server ready; pid=(\d+);/.exec(failure.logs.entries.map(entry => entry.text).join('\n'))[1]);
    evidence.failure = { runId: failed.runId, error: failure.error, cleanup: await cleaned(paths, { pid: failedPid }) };

    const cancelled = await api.call('dry_run', { projectId, expectedUpdatedAt: snapshot.updatedAt, wait: false, requirePlugin: true, ticks: 1200, observe: [], commands: [] });
    runs.push({ projectId, runId: cancelled.runId });
    await poll(api, projectId, cancelled.runId, run => run.executionStatus === 'running' && run.events.some(event => event.phase === 'initial'));
    const active = await inspectAll(api, projectId, cancelled.runId), owner = await ownership(paths.runtime, active);
    await save(output, 'cancellation-active.json', { runId: cancelled.runId, ...owner });
    await api.call('dry_run_cancel', { projectId, runId: cancelled.runId });
    await poll(api, projectId, cancelled.runId, run => terminal.has(run.executionStatus), 30000);
    const cancellation = await inspectAll(api, projectId, cancelled.runId);
    await save(output, 'cancelled.json', cancellation);
    assert.equal(cancellation.executionStatus, 'cancelled');
    evidence.cancellation = { runId: cancelled.runId, cleanup: await cleaned(paths, owner) };
    assert.deepEqual(await api.call('project_open', { projectId }), snapshot, 'failure and cancellation must preserve the project revision');
    await save(output, 'project-after.json', await api.call('project_open', { projectId }));

    await api.close(); api = undefined;
    api = await open();
    for (const [name, original] of [['success', success], ['failure', failure], ['cancelled', cancellation]]) {
      const reopened = await inspectAll(api, projectId, original.runId);
      assert.equal(reopened.executionStatus, original.executionStatus);
      assert.deepEqual(reopened.events, original.events, `${name} actual evidence must survive restart`);
      assert.deepEqual(reopened.logs.entries, original.logs.entries, `${name} actual logs must survive restart`);
      assert.deepEqual(reopened.error, original.error);
      await save(output, `${name}-reopened.json`, reopened);
    }
    assert.deepEqual(await api.call('project_open', { projectId }), snapshot);
    evidence.projectUnchanged = true; evidence.reopenedEvidenceRetained = true;
  } finally {
    if (api) {
      for (const run of runs) {
        try { await api.call('dry_run_cancel', run); } catch { /* Already-terminal runs require no action. */ }
      }
      await api.close();
    }
    assert.deepEqual(await snapshot(paths.source), cloneBefore, 'staged source must never be run or mutated');
    await cleaned(paths);
  }
  evidence.mode = mode;
  await save(output, 'acceptance.json', evidence);
  return evidence;
}

export async function runJavaAcceptance() {
  assert.equal(process.env.DYNAMICX_JAVA_ACCEPTANCE, '1', 'Real Java execution requires explicit DYNAMICX_JAVA_ACCEPTANCE=1');
  const mode = process.env[prefix + 'MODE'] ?? 'both';
  assert(['service', 'mcp', 'both'].includes(mode), 'MODE must be service, mcp or both');
  const settings = { source: await required('SOURCE'), client: await required('CLIENT') };
  if (mode !== 'mcp') settings.engine = await required('ENGINE');
  if (mode !== 'service') settings.binary = await required('BINARY');
  let outputParent = resolve(process.env[prefix + 'OUTPUT'] ?? join(root, 'target/java-acceptance-20261213'));
  assert(outputParent !== settings.source && !contained(settings.source, outputParent), 'evidence must never be written inside the original installation');
  const sourceBefore = await snapshot(settings.source);
  await mkdir(outputParent, { recursive: true });
  outputParent = await realpath(outputParent);
  assert(outputParent !== settings.source && !contained(settings.source, outputParent), 'evidence path must not alias the original installation');
  const output = await mkdtemp(join(outputParent, 'run-'));
  const token = randomUUID();
  await save(output, marker, { schemaVersion: 1, token, ownerPid: process.pid, purpose: 'real-java-opt-in-acceptance' });
  await save(output, 'source-before.json', sourceBefore);
  await save(output, 'inputs.json', { source: settings.source, client: settings.client, clientSha256: await digest(settings.client),
    engineSha256: settings.engine ? await digest(settings.engine) : null, binarySha256: settings.binary ? await digest(settings.binary) : null });
  const savedEnv = new Map(['DYNAMICX_ENGINE', 'DYNAMICX_RES_ROOT'].map(name => [name, process.env[name]]));
  let passed = false;
  const results = [];
  console.log(`Real Java acceptance evidence: ${output}`);
  try {
    if (settings.engine) process.env.DYNAMICX_ENGINE = settings.engine;
    for (const current of mode === 'both' ? ['service', 'mcp'] : [mode]) {
      const directory = join(output, current); await mkdir(directory);
      const scratch = await mkdtemp(join(tmpdir(), 'dynamicx-java-acceptance-'));
      process.env.DYNAMICX_RES_ROOT = join(scratch, 'res');
      try { results.push(await exercise(current, settings, directory, scratch)); }
      finally {
        // Preserve any surviving runtime instance; only checked JVM auxiliary files may remain.
        const { pending } = await runtimeTemporaryEntries(join(scratch, 'runtime')).catch(error => {
          if (error.code === 'ENOENT') return { pending: [] };
          throw error;
        });
        if (!pending.length) await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      }
    }
    passed = true;
  } catch (error) {
    await save(output, 'failure-diagnostic.json', { message: String(error.message), code: error.code ?? null });
    throw error;
  } finally {
    for (const [name, value] of savedEnv) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    const sourceAfter = await snapshot(settings.source);
    await save(output, 'source-after.json', sourceAfter);
    assert.deepEqual(sourceAfter, sourceBefore, 'original installation must remain byte-identical');
    await save(output, 'result.json', { passed, sourceUnchanged: true, sourceSha256: sourceBefore.sha256,
      modes: results, evidence: output, limitations: ['Natural tick sampling is not deterministic replay.',
        'Java RCON observations are partial, not a complete game-event stream.',
        'Process and copied-world isolation is not an OS security or outbound-network sandbox.'] });
  }
  console.log(JSON.stringify({ passed, evidence: output, modes: results.map(result => result.mode), sourceSha256: sourceBefore.sha256 }));
  return { passed, output };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.DYNAMICX_JAVA_ACCEPTANCE !== '1') console.log('SKIP real Java server acceptance; set DYNAMICX_JAVA_ACCEPTANCE=1 and explicit SOURCE/CLIENT/ENGINE/BINARY paths.');
  else await runJavaAcceptance();
}
