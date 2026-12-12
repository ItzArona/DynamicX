import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLevelMetadata } from './level-metadata.mjs';

const args = process.argv.slice(2);
function usage() {
  console.log(`Windows x64 / Node.js 24+ opt-in real BDS test; no downloads.
Usage: node isolated-smoke.mjs --run --runtime <template> (--dll <DLL> | --sdk <SDK>)
  --run                 Required, even when all paths are in the environment.
  --runtime <directory> Read-only fixed BDS/LL template; only a fresh copy is started.
  --dll <file>          Already-built plugin, copied into the owned runtime.
  --sdk <directory>     Instead build from these sources with xmake and this existing SDK.
  --xmake <executable>   Build tool (default: xmake on PATH).
  --pause-helper <exe>  Previously built matching pause-owned-thread helper.
  --compiler <exe>      Otherwise compile the helper (default: clang-cl.exe on PATH).
  --vcvars <batch>      Optional Visual Studio vcvars64.bat; otherwise use a developer shell.
  --keep-runtime        Keep only this run's disposable copy for investigation.
  --help                Print this text without creating files or starting a process.
Paths also use DYNAMICX_REHEARSAL_TEST_{RUNTIME,DLL,SDK,XMAKE,PAUSE_HELPER,COMPILER,VCVARS}.
Choose either DLL or SDK, not both. Each run creates unique OS-temp evidence/build/runtime
roots. It never starts the source template, installs software, or edits its contents.
The bind guard is NOT an OS sandbox: outbound connections are not prohibited.`);
}
if (args.includes('--help')) { usage(); process.exit(0); }
if (!args.includes('--run')) { usage(); process.exit(2); }
const flags = new Set(['--run', '--keep-runtime']);
const values = new Set(['--runtime', '--dll', '--sdk', '--xmake', '--pause-helper', '--compiler', '--vcvars']);
const options = new Map();
for (let i = 0; i < args.length; ++i) {
  const key = args[i];
  assert(!options.has(key) && (flags.has(key) || values.has(key)), `Unknown or repeated option: ${key}`);
  if (flags.has(key)) options.set(key, true);
  else {
    assert(args[i + 1] && !args[i + 1].startsWith('--'), `Missing ${key} value`);
    options.set(key, args[++i]);
  }
}
const option = name => options.get(name) ?? process.env[`DYNAMICX_REHEARSAL_TEST_${name.slice(2).replaceAll('-', '_').toUpperCase()}`];
assert.equal(process.platform, 'win32', 'This smoke test requires Windows');
assert.equal(process.arch, 'x64', 'This smoke test requires x64');
assert(option('--runtime') && !!option('--dll') !== !!option('--sdk'), 'Supply --runtime and exactly one of --dll / --sdk (or their TEST environment variables)');
const nativeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const template = realpathSync(resolve(option('--runtime')));
const metadata = JSON.parse(readFileSync(join(template, 'dynamicx-bedrock-runtime.json'), 'utf8'));
assert.equal(metadata.entry, 'bedrock_server_mod.exe');
assert.equal(metadata.bdsVersion ?? metadata.gameVersion, '1.26.60.6', 'Fixed runtime version');
const sourceHash = hash(join(template, metadata.entry));
assert.equal(sourceHash, metadata.provenance.artifactSha256.bedrockServerModExe, 'Template executable identity');
const evidence = realpathSync(mkdtempSync(join(tmpdir(), 'dynamicx-rehearsal-evidence-')));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'dynamicx-rehearsal-native-')));
let dll, helper;
const report = {
  startedAt: new Date().toISOString(), template, ownedRoot: root, evidence,
  ownerPid: process.pid, templateExecutableSha256: sourceHash, tests: {}, limitations: [
    'Natural server-level pre-subtick observation, not deterministic stepping.',
    'Winsock bind guard plus sampled endpoints, not an OS sandbox or outbound-network isolation.',
    'Logical unload pins callback code until process exit.',
  ],
};
writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
console.log(`EVIDENCE=${evidence}\nOWNED_ROOT=${root}`);
const delay = ms => new Promise(r => setTimeout(r, ms));
function hash(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function passed(name, value = true) { report.tests[name] = value; console.log(`PASS ${name}`); }
function runTool(executable, argv, cwd, logName, extra = {}) {
  const result = spawnSync(executable, argv, { cwd, encoding: 'utf8', windowsHide: true, timeout: 180000, ...extra });
  writeFileSync(join(evidence, logName), `${result.stdout ?? ''}\n${result.stderr ?? ''}\n${result.error ?? ''}`);
  assert.equal(result.status, 0, `Tool failed: ${executable}; see ${join(evidence, logName)}`);
}
function prepareTools() {
  if (option('--sdk')) {
    const sdk = realpathSync(resolve(option('--sdk')));
    assert(existsSync(join(sdk, 'dynamicx-bedrock-sdk.json')), 'SDK provenance metadata is required');
    const project = join(evidence, 'build-project');
    mkdirSync(project);
    copyFileSync(join(nativeRoot, 'xmake.lua'), join(project, 'xmake.lua'));
    copyFileSync(join(nativeRoot, 'manifest.json'), join(project, 'manifest.json'));
    cpSync(join(nativeRoot, 'src'), join(project, 'src'), { recursive: true });
    const output = join(project, 'output');
    const xmake = option('--xmake') ?? 'xmake';
    runTool(xmake, ['f', '-a', 'x64', '-p', 'windows', '-m', 'release', '-y', `--sdk_root=${sdk}`, '-o', output], project, 'xmake-configure.log');
    runTool(xmake, ['-v'], project, 'xmake-build.log');
    dll = realpathSync(join(output, 'windows/x64/release/DynamicXBedrockRehearsal.dll'));
  } else dll = realpathSync(resolve(option('--dll')));
  report.pluginSha256 = hash(dll);
  report.manifestSha256 = hash(join(nativeRoot, 'manifest.json'));
  report.sourceSha256 = hash(join(nativeRoot, 'src/IpcServer.cpp'));
  if (option('--pause-helper')) helper = realpathSync(resolve(option('--pause-helper')));
  else {
    const tools = join(evidence, 'tools'); mkdirSync(tools);
    const source = join(nativeRoot, 'tests/pause-owned-thread.cpp');
    const compiler = option('--compiler') ?? 'clang-cl.exe';
    helper = join(tools, 'pause-owned-thread.exe');
    const argv = ['/std:c++20', '/EHsc', '/MD', source, `/Fe${helper}`, `/Fo${join(tools, 'pause-owned-thread.obj')}`, '/link', '/nologo'];
    if (option('--vcvars')) {
      const vcvars = realpathSync(resolve(option('--vcvars')));
      const quote = value => {
        assert(!/["%!^\r\n]/.test(value), 'Unsupported shell metacharacter in compiler/batch path; use a developer shell instead');
        return `"${value}"`;
      };
      const script = join(tools, 'compile-helper.cmd');
      writeFileSync(script, `@echo off\r\ncall ${quote(vcvars)} >nul\r\nif errorlevel 1 exit /b %errorlevel%\r\n${[compiler, ...argv].map(quote).join(' ')}\r\nexit /b %errorlevel%\r\n`);
      runTool(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${script}""`], tools, 'helper-build.log', { windowsVerbatimArguments: true });
    } else runTool(compiler, argv, tools, 'helper-build.log');
    helper = realpathSync(helper);
  }
  report.helperSha256 = hash(helper);
}
let child, exited, closed = false, stdout = '', stderr = '', text = '', exitCode = null;
const clients = new Set();
let clientId = 0;
const sessionId = randomBytes(24).toString('hex');
const token = randomBytes(32).toString('hex');
async function waitForExit(ms) {
  if (closed) return;
  await new Promise(resolveExit => {
    const timer = setTimeout(resolveExit, ms);
    exited.then(() => { clearTimeout(timer); resolveExit(); });
  });
}
async function waitFor(pattern, start = 0, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const match = text.slice(start).match(pattern);
    if (match) return match;
    assert(!closed, `Server exited ${exitCode} before ${pattern}\n${text.slice(-3000)}`);
    await delay(30);
  }
  throw new Error(`Timeout waiting for ${pattern}\n${text.slice(-3000)}`);
}
async function consoleCommand(command, pattern) {
  const start = text.length;
  child.stdin.write(`${command}\n`);
  if (pattern) return waitFor(pattern, start);
}
async function udpPort(type, host) {
  const sock = dgram.createSocket(type);
  try {
    await new Promise((res, rej) => { sock.once('error', rej); sock.bind(0, host, res); });
    return sock.address().port;
  } finally { sock.close(); }
}
async function connect(port) {
  const sock = net.createConnection({ host: '127.0.0.1', port });
  clients.add(sock);
  let buffer = '', ended = false;
  const lines = [], waiting = [];
  const finish = error => {
    ended = true;
    while (waiting.length) { const w = waiting.shift(); clearTimeout(w.timer); w.reject(error); }
  };
  sock.setEncoding('utf8');
  sock.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      const w = waiting.shift();
      if (w) { clearTimeout(w.timer); w.resolve(JSON.parse(line)); }
      else lines.push(JSON.parse(line));
    }
  });
  sock.on('error', error => finish(error));
  sock.on('close', () => { clients.delete(sock); finish(new Error('IPC closed')); });
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  return {
    sock,
    async next() {
      if (lines.length) return lines.shift();
      assert(!ended, 'IPC already closed');
      return new Promise((resolveLine, reject) => {
        const entry = { resolve: resolveLine, reject };
        entry.timer = setTimeout(() => {
          const at = waiting.indexOf(entry);
          if (at >= 0) waiting.splice(at, 1);
          reject(new Error('IPC response deadline'));
        }, 15000);
        waiting.push(entry);
      });
    },
    async send(value) { sock.write(JSON.stringify({ id: ++clientId, ...value }) + '\n'); return this.next(); },
    async auth() { return this.send({ op: 'handshake', token }); },
    close() { sock.destroy(); },
    async isClosed(ms = 3000) {
      if (ended) return true;
      return new Promise(res => {
        const timer = setTimeout(() => res(false), ms);
        sock.once('close', () => { clearTimeout(timer); res(true); });
      });
    },
  };
}
function endpoints() {
  const result = spawnSync('netstat.exe', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, `netstat failed: ${result.stderr}`);
  const rows = result.stdout.split(/\r?\n/).filter(line => new RegExp(`\\s${child.pid}\\s*$`).test(line));
  const bad = rows.filter(line => {
    const fields = line.trim().split(/\s+/);
    if (fields[0] === 'TCP' && fields[3] !== 'LISTENING') return false;
    return !/^(127\.|\[::1\]:)/.test(fields[1]);
  });
  report.netstat = [...(report.netstat ?? []), { at: new Date().toISOString(), rows, bad }];
  assert.deepEqual(bad, [], 'Owned server has non-loopback UDP or TCP listener');
  return rows;
}
function ok(response) { assert.equal(response.ok, true, JSON.stringify(response)); return response.result; }
function error(response, code) { assert.equal(response.ok, false, JSON.stringify(response)); assert.equal(response.error?.code, code); return response; }
async function poll(client, runId) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = ok(await client.send({ op: 'poll_run', runId }));
    if (result.status !== 'running') return result;
    await delay(40);
  }
  throw new Error(`Run did not finish: ${runId}`);
}

try {
  prepareTools();
  assert.notEqual(template, root);
  cpSync(template, root, { recursive: true, dereference: false, filter(source) {
    const rel = relative(template, source);
    if (['worlds', 'logs'].includes(rel.split(sep)[0]) || rel === 'bedrock_server.exe.bak'
      || rel === join('mods', 'DynamicXBedrockRehearsal')) return false;
    assert(!lstatSync(source).isSymbolicLink(), `Refuse template symlink: ${source}`);
    return true;
  } });
  const pluginRoot = join(root, 'mods', 'DynamicXBedrockRehearsal');
  mkdirSync(pluginRoot, { recursive: true });
  copyFileSync(dll, join(pluginRoot, 'DynamicXBedrockRehearsal.dll'));
  copyFileSync(join(nativeRoot, 'manifest.json'), join(pluginRoot, 'manifest.json'));
  const port4 = await udpPort('udp4', '127.0.0.1');
  const port6 = await udpPort('udp6', '::1');
  let properties = readFileSync(join(root, 'server.properties'), 'utf8');
  const config = {
    'server-name': 'DynamicX isolated native smoke', 'level-name': 'DynamicX-native-smoke',
    'level-seed': '123456789', 'allow-cheats': 'true', 'online-mode': 'true',
    'allow-list': 'true', 'enable-lan-visibility': 'false', 'transport': 'nethernet',
    'server-ip': '127.0.0.1', 'server-udp-ports': `127.0.0.1:${port4}:${port4}`,
    'server-port': String(port4), 'server-portv6': String(port6),
    'allow-outbound-script-debugging': 'false', 'allow-inbound-script-debugging': 'false',
  };
  for (const [key, value] of Object.entries(config)) {
    const re = new RegExp(`^${key}=.*$`, 'm');
    properties = re.test(properties) ? properties.replace(re, `${key}=${value}`) : `${properties}\n${key}=${value}\n`;
  }
  writeFileSync(join(root, 'server.properties'), properties);
  writeFileSync(join(root, 'allowlist.json'), '[]\n');
  writeFileSync(join(root, '.dynamicx-rehearsal-owned.json'), JSON.stringify({ schemaVersion: 1, sessionId, ownerPid: process.pid }));
  copyFileSync(join(root, 'server.properties'), join(evidence, 'server.properties'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('DYNAMICX_REHEARSAL_')) delete env[key];
  Object.assign(env, {
    DYNAMICX_REHEARSAL_LOOPBACK_ONLY: '1', DYNAMICX_REHEARSAL_IPC_PORT: '0',
    DYNAMICX_REHEARSAL_IPC_TOKEN: token, DYNAMICX_REHEARSAL_ENABLE_EXECUTION: '1',
    DYNAMICX_REHEARSAL_OWNED_ROOT: root, DYNAMICX_REHEARSAL_SESSION_ID: sessionId,
  });
  report.config = config;
  report.environment = { ...Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('DYNAMICX_REHEARSAL_'))), DYNAMICX_REHEARSAL_IPC_TOKEN: '[redacted]' };
  const executable = realpathSync(join(root, metadata.entry));
  assert.equal(dirname(executable).toLowerCase(), root.toLowerCase(), 'Refuse source or symlink executable');
  assert.equal(hash(executable), report.templateExecutableSha256, 'Owned copy executable identity');
  child = spawn(executable, [], { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  report.pid = child.pid;
  child.stdout.on('data', chunk => { stdout += chunk; text += chunk.toString('utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''); });
  child.stderr.on('data', chunk => { stderr += chunk; text += chunk.toString('utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''); });
  child.stdin.on('error', () => {});
  exited = new Promise(resolveExit => {
    child.once('error', err => { report.spawnError = String(err); });
    child.once('close', code => { closed = true; exitCode = code; resolveExit(); });
  });
  await waitFor(/Server started\.?/i, 0, 120000);
  let port = Number((await waitFor(/DynamicX IPC server listening on 127\.0\.0\.1:(\d+)/))[1]);
  report.ipcPort = port;
  assert(endpoints().some(line => line.includes(`127.0.0.1:${port}`)), 'IPC loopback listener missing');
  report.stdoutNetworkVersion = text.match(/(?:NetworkVersion|Protocol(?:Version)?)\s*[:=]?\s+(\d+)/i)?.[1];
  passed('loopbackBindings');

  const idle = await connect(port);
  const c = await connect(port);
  const initial = ok(await c.auth());
  assert.equal(initial.sessionId, sessionId);
  assert.equal(initial.capabilities.stepping, false);
  assert.equal(initial.capabilities.executeCommand, false, 'Execution must wait for real console origin');
  report.initialHandshake = initial;
  ok(await c.send({ op: 'ping' }));
  passed('idleClientDoesNotMonopolize');
  assert(await idle.isClosed(3500), 'Unauthenticated idle client deadline was not enforced');
  for (const request of [{ op: 'ping' }, { op: 'handshake', token: '0'.repeat(64) }]) {
    const bad = await connect(port);
    error(await bad.send(request), 'UNAUTHORIZED');
    assert(await bad.isClosed());
  }
  passed('authentication');

  // The origin is captured from an actual owned dedicated-server console command.
  await consoleCommand('list', /players online/i);
  const handshake = ok(await c.auth());
  assert.equal(handshake.commandOriginReady, true);
  assert.equal(handshake.capabilities.executeCommand, true);
  assert.equal(handshake.capabilities.runScenario, true);
  assert.equal(handshake.capabilities.physicalUnload, false);
  assert(Number.isSafeInteger(handshake.networkProtocolVersion) && handshake.networkProtocolVersion > 0);
  if (report.stdoutNetworkVersion) assert.equal(handshake.networkProtocolVersion, Number(report.stdoutNetworkVersion));
  report.handshake = handshake;
  passed('realConsoleOriginAndHandshake');

  const spawnPosition = ok(await c.send({ op: 'get_spawn' }));
  const beforeTick = ok(await c.send({ op: 'get_tick' }));
  assert(Number.isSafeInteger(beforeTick.tick));
  await delay(150);
  const afterTick = ok(await c.send({ op: 'get_tick' }));
  assert(afterTick.tick > beforeTick.tick);
  passed('naturalTicks', { spawn: spawnPosition, beforeTick, afterTick });
  error(await c.send({ op: 'get_block', dimension: 0, x: 100000, y: 64, z: 100000 }), 'CHUNK_UNLOADED');
  const area = ok(await c.send({ op: 'execute_command', command: 'tickingarea add circle 0 0 0 1 dynamicx_smoke' }));
  assert(area.succeeded, JSON.stringify(area));
  let loaded;
  for (let i = 0; i < 100; i++) {
    loaded = await c.send({ op: 'get_block', dimension: 0, x: 0, y: -64, z: 0 });
    if (loaded.ok) break;
    await delay(100);
  }
  assert.equal(ok(loaded).typeName, 'minecraft:bedrock');
  const set = ok(await c.send({ op: 'execute_command', command: 'setblock 0 200 0 minecraft:stone' }));
  assert(set.succeeded && set.successCount > 0, JSON.stringify(set));
  const block = ok(await c.send({ op: 'get_block', dimension: 0, x: 0, y: 200, z: 0 }));
  assert.equal(block.typeName, 'minecraft:stone');
  passed('realCommandAndBlock', { area, set, block });
  const invalidCommand = ok(await c.send({ op: 'execute_command', command: 'dynamicx_command_that_does_not_exist' }));
  assert.equal(invalidCommand.succeeded, false);
  assert(invalidCommand.messages.some(message => message.type === 'error'));
  passed('realCommandFailure', invalidCommand);

  const run = ok(await c.send({ op: 'begin_run', ticks: 12, commands: [
    { tickOffset: 0, command: 'setblock 0 200 0 minecraft:dirt' },
    { tickOffset: 5, command: 'setblock 0 200 0 minecraft:gold_block' },
  ], observe: [{ dimension: 0, x: 0, y: 200, z: 0 }] }));
  const result = await poll(c, run.runId);
  assert.equal(result.status, 'completed');
  assert.equal(result.commandResults.length, 2);
  assert(result.commandResults.every(command => command.succeeded && command.actualTickOffset >= command.tickOffset));
  assert.equal(result.observations.length, 2);
  assert.equal(result.observations[0].blocks[0].typeName, 'minecraft:dirt');
  assert.equal(result.observations[1].blocks[0].typeName, 'minecraft:gold_block');
  assert.equal(result.observations[1].tickOffset, 12);
  assert(result.endTick >= result.targetTick);
  passed('scheduledRun', result);

  const cancelledRun = ok(await c.send({ op: 'begin_run', ticks: 30, commands: [
    { tickOffset: 20, command: 'setblock 0 200 0 minecraft:diamond_block' },
  ], observe: [{ dimension: 0, x: 0, y: 200, z: 0 }] }));
  const cancel = ok(await c.send({ op: 'cancel_run', runId: cancelledRun.runId }));
  assert.equal(cancel.status, 'cancelled');
  await delay(1700);
  assert.equal(ok(await c.send({ op: 'get_block', dimension: 0, x: 0, y: 200, z: 0 })).typeName, 'minecraft:gold_block');
  passed('cancelPreventsLaterCommand', cancel);
  const expires = ok(await c.send({ op: 'begin_run', ticks: 100, runTimeoutMs: 100, commands: [
    { tickOffset: 80, command: 'setblock 0 200 0 minecraft:diamond_block' },
  ] }));
  await delay(250);
  const expired = await poll(c, expires.runId);
  assert.equal(expired.status, 'failed');
  assert.equal(expired.errorCode, 'RUN_EXPIRED');
  assert.deepEqual(expired.commandResults, []);
  passed('expiredRunNeverExecutes', expired);

  {
    const ownerArgs = [String(child.pid), root, String(process.pid), sessionId];
    const listing = spawnSync(helper, ownerArgs, { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    assert.equal(listing.status, 0, `Thread enumeration failed: ${listing.stdout} ${listing.stderr}`);
    report.threadListing = listing.stdout;
    const serverThreads = [...listing.stdout.matchAll(/^THREAD (\d+) MC_SERVER\r?$/gm)];
    assert.equal(serverThreads.length, 1, `No unambiguous owned server thread:\n${listing.stdout}`);
    const freezer = spawn(helper, [...ownerArgs, serverThreads[0][1]], { windowsHide: true });
    let freezerText = '';
    freezer.stdout.on('data', chunk => { freezerText += chunk; });
    const resumed = new Promise((res, rej) => { freezer.once('error', rej); freezer.once('close', res); });
    try {
      const deadline = Date.now() + 3000;
      while (!freezerText.includes('PAUSED ') && Date.now() < deadline) await delay(10);
      assert(freezerText.includes('PAUSED '), `Could not pause owned server thread: ${freezerText}`);
      const at = Date.now();
      const rejected = await c.send({ op: 'execute_command', command: 'setblock 0 200 0 minecraft:diamond_block', timeoutMs: 100 });
      error(rejected, 'REQUEST_EXPIRED');
      assert(Date.now() - at < 1000, 'IPC socket blocked behind paused server thread');
      ok(await c.send({ op: 'ping' }));
      error(await c.send({ op: 'get_tick', timeoutMs: 100 }), 'REQUEST_EXPIRED');
      assert.equal(await resumed, 0, `Automatic ResumeThread failed: ${freezerText}`);
      await delay(150);
      const unchanged = ok(await c.send({ op: 'get_block', dimension: 0, x: 0, y: 200, z: 0 }));
      assert.equal(unchanged.typeName, 'minecraft:gold_block');
      passed('queuedDeadlinePreventsLaterMutation', { rejected, unchanged, freezerText });
    } finally {
      // The exact helper always resumes after 1500 ms; never kill it while suspended.
      await resumed;
    }
  }


  error(await c.send({ op: 'begin_run', ticks: 0 }), 'INVALID_PARAMS');
  error(await c.send({ op: 'execute_command', command: 'list\nstop' }), 'INVALID_PARAMS');
  error(await c.send({ op: 'begin_run', ticks: 2, commands: [{ tickOffset: 2, command: 'list' }] }), 'INVALID_PARAMS');
  error(await c.send({ op: 'get_block', dimension: 7, x: 0, y: 200, z: 0 }), 'INVALID_PARAMS');
  c.sock.write('{"id":"duplicate","op":"ping","op":"execute_command","command":"stop"}\n');
  error(await c.next(), 'INVALID_REQUEST');
  c.sock.write('[1,2,3]\n');
  error(await c.next(), 'INVALID_REQUEST');
  // Multiple complete frames in one write and one byte-fragmented frame must work.
  c.sock.write('{"id":"coalesced-a","op":"ping"}\n{"id":"coalesced-b","op":"ping"}\n');
  assert.equal((await c.next()).id, 'coalesced-a');
  assert.equal((await c.next()).id, 'coalesced-b');
  const fragmented = '{"id":"fragmented","op":"ping"}\r\n';
  for (const byte of fragmented) c.sock.write(byte);
  assert.equal((await c.next()).id, 'fragmented');
  const huge = await connect(port); ok(await huge.auth());
  huge.sock.write('{"op":"ping","padding":"' + 'x'.repeat(66000));
  error(await huge.next(), 'FRAME_TOO_LARGE');
  assert(await huge.isClosed());
  const slow = await connect(port); ok(await slow.auth());
  slow.sock.write('{');
  const trickle = setInterval(() => slow.sock.write(' '), 200);
  try { assert(await slow.isClosed(3500), 'Partial-frame absolute deadline was extended by trickled bytes'); }
  finally { clearInterval(trickle); slow.close(); }
  const invalidUtf8 = await connect(port); ok(await invalidUtf8.auth());
  invalidUtf8.sock.write(Buffer.concat([Buffer.from('{"op":"ping","text":"'), Buffer.from([0xc0, 0xaf]), Buffer.from('"}\n')]));
  error(await invalidUtf8.next(), 'INVALID_REQUEST'); invalidUtf8.close();
  passed('framingAndBounds');
  endpoints();
  c.close();

  for (let cycle = 0; cycle < 2; cycle++) {
    const activeIdle = await connect(port); ok(await activeIdle.auth());
    const disabledAt = Date.now();
    await consoleCommand('ll disable DynamicXBedrockRehearsal', /DynamicX rehearsal plugin disabled\./);
    assert(await activeIdle.isClosed());
    assert(Date.now() - disabledAt < 5000, 'Disable waited for client idle timeout');
    await assert.rejects(connect(port));
    const start = text.length;
    await consoleCommand('ll enable DynamicXBedrockRehearsal', /DynamicX rehearsal plugin enabled/);
    port = Number((await waitFor(/DynamicX IPC server listening on 127\.0\.0\.1:(\d+)/, start))[1]);
    await consoleCommand('list', /players online/i);
    const fresh = await connect(port);
    assert.equal(ok(await fresh.auth()).capabilities.executeCommand, true);
    ok(await fresh.send({ op: 'get_tick' })); fresh.close();
  }
  passed('repeatedDisableEnableAndSocketShutdown');
  endpoints();
  await consoleCommand('ll unload DynamicXBedrockRehearsal', /DynamicX rehearsal plugin unloaded\./);
  await assert.rejects(connect(port));
  await delay(150);
  await consoleCommand('list', /players online/i);
  passed('logicalUnloadWithLiveServer');
} catch (err) {
  report.error = err.stack ?? String(err);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  for (const sock of clients) sock.destroy();
  if (child && !closed) {
    child.stdin.write('stop\n');
    await waitForExit(20000);
    if (!closed) {
      report.forcedTermination = true;
      child.kill(); // Only the exact child spawned in this unique owned directory.
      await waitForExit(5000);
    }
  }
  report.exitCode = exitCode;
  report.forcedTermination = !!report.forcedTermination;
  report.finishedAt = new Date().toISOString();
  if (child && (exitCode !== 0 || report.forcedTermination)) { process.exitCode = 1; report.error ??= `BDS exit ${exitCode}, forced=${report.forcedTermination}`; }
  const level = join(root, 'worlds', 'DynamicX-native-smoke', 'level.dat');
  try {
    if (existsSync(level) && (!child || closed)) {
      copyFileSync(level, join(evidence, 'level.dat'));
      report.levelDatSha256 = hash(level);
      report.levelMetadata = readLevelMetadata(readFileSync(level));
      assert.equal(report.levelMetadata.networkProtocolVersion, report.handshake?.networkProtocolVersion);
      assert.equal(String(report.levelMetadata.networkProtocolVersion), report.stdoutNetworkVersion);
      assert.deepEqual(report.levelMetadata.lastOpenedWithVersion, [1, 26, 60, 6, 0]);
    } else if (child && !report.error) throw new Error('Missing real level.dat evidence');
  } catch (err) { process.exitCode = 1; report.error ??= err.stack ?? String(err); }
  report.templateUnchanged = existsSync(join(template, metadata.entry))
    && report.templateExecutableSha256 === hash(join(template, metadata.entry));
  if (!report.templateUnchanged) { process.exitCode = 1; report.error ??= 'Template executable identity changed'; }
  if (!options.has('--keep-runtime') && (!child || closed)) {
    try { rmSync(root, { recursive: true, force: true }); }
    catch (err) { process.exitCode = 1; report.error ??= `Owned-copy cleanup failed: ${err}`; }
  }
  report.temporaryRootRemoved = !existsSync(root);
  report.passCount = Object.keys(report.tests).length;
  if (!report.error && report.passCount !== 14) { process.exitCode = 1; report.error = 'Not all 14 real test groups completed'; }
  writeFileSync(join(evidence, 'stdout.log'), stdout);
  writeFileSync(join(evidence, 'stderr.log'), stderr);
  writeFileSync(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ evidence, root, pluginSha256: report.pluginSha256, networkProtocolVersion: report.handshake?.networkProtocolVersion, tests: Object.keys(report.tests), levelMetadata: report.levelMetadata, exitCode, error: report.error }, null, 2));
}
