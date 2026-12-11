#!/usr/bin/env node
import { createHash } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_TEXT_BYTES = 256 * 1024;
const MAX_HASH_BYTES = 512 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const MAX_PATH_ENTRIES = 128;

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const identity = {
  id: 'bedrock-bds-1.26.60.6-ll-26.60.13',
  edition: 'bedrock',
  bdsVersion: '1.26.60.6',
  loader: {
    name: 'LeviLamina',
    version: '26.60.13',
    sourceCommit: 'b6b6bbf005203eea9eace18ce3e5967970a6795d',
  },
  runtimeDataVersion: '26.60.6-server.20',
  platform: 'win32',
  arch: 'x64',
};

export const REHEARSAL_PROFILE = freeze({
  ...identity,
  status: 'candidate',
  fingerprint: {
    kind: 'expected-profile-sha256',
    sha256: createHash('sha256').update(canonical(identity)).digest('hex'),
  },
});

export const SDK_METADATA_FILENAME = 'dynamicx-bedrock-sdk.json';
export const RUNTIME_METADATA_FILENAME = 'dynamicx-bedrock-runtime.json';
export const SDK_INCLUDE_HEADERS = freeze([
  'll/api/mod/RegisterHelper.h',
  'll/api/mod/NativeMod.h',
  'll/api/io/Logger.h',
  'll/api/Versions.h',
  'll/api/memory/MemoryOperators.h',
]);
export const SDK_TRANSITIVE_HEADERS = freeze([
  'll/api/mod/Mod.h',
  'll/api/mod/Manifest.h',
  'll/api/base/Macro.h',
  'll/api/utils/SystemUtils.h',
  'll/api/memory/Memory.h',
  'mc/deps/core/memory/IMemoryAllocator.h',
  'fmt/core.h',
  'fmt/format.h',
]);

const PATH_OPTIONS = {
  '--project-root': 'projectRoot',
  '--source-root': 'sourceRoot',
  '--sdk-root': 'sdkRoot',
  '--runtime-root': 'runtimeRoot',
  '--cache-root': 'cacheRoot',
};

function pathValue(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > 4096) {
    throw new TypeError(`${name} must be a non-empty path`);
  }
  return value;
}

export function parseProbeArgs(argv = []) {
  if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string')) {
    throw new TypeError('argv must be an array of strings');
  }
  const options = { strict: false, help: false };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equal = argument.indexOf('=');
    const flag = equal < 0 ? argument : argument.slice(0, equal);
    if (seen.has(flag)) throw new TypeError(`Duplicate option: ${flag}`);
    seen.add(flag);
    if (flag === '--strict' || flag === '--help') {
      if (equal >= 0) throw new TypeError(`${flag} does not take a value`);
      options[flag.slice(2)] = true;
      continue;
    }
    if (!Object.hasOwn(PATH_OPTIONS, flag)) throw new TypeError(`Unknown option: ${flag}`);
    const value = equal < 0 ? argv[++index] : argument.slice(equal + 1);
    if (value === undefined || value.startsWith('--')) throw new TypeError(`Missing value for ${flag}`);
    options[PATH_OPTIONS[flag]] = pathValue(value, flag);
  }
  return options;
}

function errorInfo(error) {
  return { code: error?.code || 'PROBE_ERROR', message: String(error?.message || error).slice(0, 500) };
}

async function inspectPath(fs, path, kind) {
  try {
    const info = await fs.stat(path);
    const present = kind === 'directory' ? info.isDirectory() : info.isFile();
    return { path, present, size: info.size, error: present ? null : { code: 'WRONG_KIND', message: `Expected ${kind}` } };
  } catch (error) {
    return { path, present: false, size: null, error: errorInfo(error) };
  }
}

async function readText(fs, path) {
  const info = await inspectPath(fs, path, 'file');
  if (!info.present) return { ...info, text: null };
  if (info.size > MAX_TEXT_BYTES) {
    return { ...info, text: null, error: { code: 'TEXT_LIMIT', message: `Text exceeds ${MAX_TEXT_BYTES} bytes` } };
  }
  try {
    const file = await fs.open(path, 'r');
    try {
      const buffer = Buffer.alloc(MAX_TEXT_BYTES + 1);
      let position = 0;
      while (position < buffer.length) {
        const { bytesRead } = await file.read(buffer, position, buffer.length - position, position);
        if (!bytesRead) break;
        position += bytesRead;
      }
      if (position > MAX_TEXT_BYTES) throw new Error('Text grew beyond probe limit');
      return { ...info, text: buffer.subarray(0, position).toString('utf8').replace(/^\uFEFF/, '') };
    } finally {
      await file.close();
    }
  } catch (error) {
    return { ...info, text: null, error: errorInfo(error) };
  }
}

async function hashFile(fs, path, declaredSha256) {
  const info = await inspectPath(fs, path, 'file');
  const result = { ...info, declaredSha256: declaredSha256 || null, observedSha256: null, hashMatches: false };
  if (!info.present || !/^[a-f0-9]{64}$/.test(declaredSha256 || '')) return result;
  if (info.size > MAX_HASH_BYTES) {
    return { ...result, error: { code: 'HASH_LIMIT', message: `Artifact exceeds ${MAX_HASH_BYTES} byte probe limit` } };
  }
  try {
    const file = await fs.open(path, 'r');
    try {
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (true) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        if (position > MAX_HASH_BYTES) throw new Error('Artifact grew beyond probe limit');
        hash.update(buffer.subarray(0, bytesRead));
      }
      result.observedSha256 = hash.digest('hex');
      result.hashMatches = result.observedSha256 === declaredSha256;
    } finally {
      await file.close();
    }
  } catch (error) {
    result.error = errorInfo(error);
  }
  return result;
}

function containedPath(root, value, name) {
  pathValue(value, name);
  if (isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.startsWith('\\') || value.includes('\\')) {
    throw new TypeError(`${name} must be a relative slash-separated SDK path`);
  }
  const path = resolve(root, value);
  const delta = relative(root, path);
  if (!delta || delta === '..' || delta.startsWith(`..${sep}`) || isAbsolute(delta)) {
    throw new TypeError(`${name} must remain inside its root`);
  }
  return path;
}

async function metadata(fs, root, filename, sdk) {
  const input = await readText(fs, join(root, filename));
  const result = {
    path: input.path, present: input.present, valid: false, missingFields: [], profileMatches: false,
    provenance: { declaredCommit: null, commitMatchesExpected: false, independentlyVerified: false },
    error: input.error, value: null,
  };
  if (input.text === null) return result;
  try {
    const value = JSON.parse(input.text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Metadata must be an object');
    result.value = value;
    const fields = ['profileId', 'platform', 'arch', 'bdsVersion', 'runtimeDataVersion'];
    if (sdk) fields.push('includeRoot', 'transitiveIncludeRoot', 'importLibrary');
    result.missingFields = fields.filter(field => typeof value[field] !== 'string' || !value[field].trim());
    if (value.schemaVersion !== 1) result.missingFields.push('schemaVersion');
    if (!value.loader || typeof value.loader !== 'object' || Array.isArray(value.loader)) result.missingFields.push('loader');
    for (const field of ['name', 'version', 'sourceCommit']) {
      if (typeof value.loader?.[field] !== 'string' || !value.loader[field].trim()) result.missingFields.push(`loader.${field}`);
    }
    if (!value.provenance || typeof value.provenance !== 'object' || Array.isArray(value.provenance)) result.missingFields.push('provenance');
    for (const field of sdk ? ['source', 'sourceCommit', 'buildMethod'] : ['source']) {
      if (typeof value.provenance?.[field] !== 'string' || !value.provenance[field].trim()) result.missingFields.push(`provenance.${field}`);
    }
    const hashes = value.provenance?.artifactSha256;
    for (const field of sdk ? ['importLibrary'] : ['bedrockServerExe', 'leviLaminaDll']) {
      if (typeof hashes?.[field] !== 'string' || !/^[a-f0-9]{64}$/.test(hashes[field])) result.missingFields.push(`provenance.artifactSha256.${field}`);
    }
    result.valid = result.missingFields.length === 0;
    result.profileMatches = result.valid && value.profileId === identity.id && value.platform === identity.platform
      && value.arch === identity.arch && value.bdsVersion === identity.bdsVersion
      && value.loader.name === identity.loader.name && value.loader.version === identity.loader.version
      && value.loader.sourceCommit === identity.loader.sourceCommit && value.runtimeDataVersion === identity.runtimeDataVersion;
    result.provenance.declaredCommit = typeof value.provenance?.sourceCommit === 'string' ? value.provenance.sourceCommit : null;
    result.provenance.commitMatchesExpected = result.provenance.declaredCommit === identity.loader.sourceCommit;
  } catch (error) {
    result.error = errorInfo(error);
  }
  return result;
}

function publicMetadata(result) {
  const { value, ...report } = result;
  return report;
}

async function probeTools(fs, options, projectRoot) {
  const env = options.env || process.env;
  const pathText = String(env.PATH || env.Path || '');
  const directories = pathText.split(delimiter).filter(Boolean).slice(0, MAX_PATH_ENTRIES);
  const specs = { xmake: 'xmake', clangCl: 'clang-cl', cl: 'cl', cmake: 'cmake', ninja: 'ninja', lip: 'lip' };
  const tools = {
    node: { available: true, path: process.execPath, version: process.version, versionStatus: 'reported-by-host' },
  };
  for (const [key, executable] of Object.entries(specs)) {
    const extension = process.platform === 'win32' ? '.exe' : '';
    const candidates = [
      join(projectRoot, '.local', 'tools', executable, executable + extension),
      join(projectRoot, '.local', 'tools', executable, 'bin', executable + extension),
      ...directories.map(directory => join(directory.replace(/^"|"$/g, ''), executable + extension)),
    ];
    let found = null;
    for (const candidate of [...new Set(candidates)]) {
      if ((await inspectPath(fs, candidate, 'file')).present) { found = resolve(candidate); break; }
    }
    tools[key] = { available: found !== null, path: found, version: null, versionStatus: 'not-probed' };
  }
  tools.scan = { pathEntriesChecked: directories.length, truncated: pathText.split(delimiter).filter(Boolean).length > MAX_PATH_ENTRIES };
  return tools;
}

async function sourceCommit(fs, root) {
  let gitRoot = join(root, '.git');
  const gitFile = await inspectPath(fs, gitRoot, 'file');
  if (gitFile.present) {
    const pointer = await readText(fs, gitRoot);
    const match = pointer.text?.trim().match(/^gitdir:\s*(.+)$/);
    if (!match) return null;
    gitRoot = resolve(root, match[1]);
  }
  const head = await readText(fs, join(gitRoot, 'HEAD'));
  if (/^[a-f0-9]{40}$/i.test(head.text?.trim() || '')) return head.text.trim().toLowerCase();
  const ref = head.text?.trim().match(/^ref:\s*(refs\/[A-Za-z0-9_./-]+)$/)?.[1];
  if (!ref || ref.split('/').includes('..')) return null;
  const loose = await readText(fs, join(gitRoot, ref));
  if (/^[a-f0-9]{40}$/i.test(loose.text?.trim() || '')) return loose.text.trim().toLowerCase();
  const packed = await readText(fs, join(gitRoot, 'packed-refs'));
  for (const line of packed.text?.split(/\r?\n/) || []) {
    const [commit, name] = line.split(' ');
    if (name === ref && /^[a-f0-9]{40}$/i.test(commit)) return commit.toLowerCase();
  }
  return null;
}

async function probeSource(fs, root) {
  const directory = await inspectPath(fs, root, 'directory');
  const lip = await readText(fs, join(root, 'lip.toml'));
  const xmake = await readText(fs, join(root, 'xmake.lua'));
  const version = lip.text?.match(/^version\s*=\s*"([^"]+)"/m)?.[1] || null;
  const commit = directory.present ? await sourceCommit(fs, root) : null;
  const runtimeData = xmake.text?.match(/add_requires\("bedrockdata\s+v([^"]*-server\.[^"]+)"\)/)?.[1] || null;
  const matched = version === identity.loader.version && commit === identity.loader.sourceCommit && runtimeData === identity.runtimeDataVersion;
  return {
    root, exists: directory.present, status: !directory.present ? 'missing' : matched ? 'metadata-match-unverified' : 'incomplete',
    expected: { version: identity.loader.version, commit: identity.loader.sourceCommit, runtimeDataVersion: identity.runtimeDataVersion },
    observed: { version, commit, runtimeDataVersion: runtimeData },
    versionMatches: version === identity.loader.version, commitMatches: commit === identity.loader.sourceCommit,
    runtimeDataMatches: runtimeData === identity.runtimeDataVersion, worktreeContentsVerified: false,
    evidence: [publicText(lip), publicText(xmake)],
  };
}

function publicText(input) {
  return { path: input.path, present: input.present, error: input.error,
    sha256: input.text === null ? null : createHash('sha256').update(input.text).digest('hex') };
}

async function checkHeaders(fs, root, headers) {
  const directory = await inspectPath(fs, root, 'directory');
  const files = [];
  for (const header of headers) {
    try { files.push(await inspectPath(fs, containedPath(root, header, 'header'), 'file')); }
    catch (error) { files.push({ path: header, present: false, error: errorInfo(error) }); }
  }
  return { root, present: directory.present, headers: files, missing: files.filter(file => !file.present).map(file => file.path) };
}

async function probeSdk(fs, root) {
  const directory = await inspectPath(fs, root, 'directory');
  const meta = await metadata(fs, root, SDK_METADATA_FILENAME, true);
  const value = meta.value || {};
  const blockers = [];
  let includeRoot = join(root, 'include');
  let transitiveRoot = includeRoot;
  let libraryPath = join(root, 'lib', 'LeviLamina.lib');
  try {
    includeRoot = containedPath(root, value.includeRoot || 'include', 'includeRoot');
    transitiveRoot = containedPath(root, value.transitiveIncludeRoot || 'include', 'transitiveIncludeRoot');
    libraryPath = containedPath(root, value.importLibrary || 'lib/LeviLamina.lib', 'importLibrary');
    if (!libraryPath.toLowerCase().endsWith('.lib')) throw new TypeError('importLibrary must be a Windows .lib file');
  } catch (error) { blockers.push({ code: 'SDK_PATH_INVALID', message: error.message }); }
  const validHeaders = value.transitiveHeaders === undefined || (Array.isArray(value.transitiveHeaders)
    && value.transitiveHeaders.length <= 128 && value.transitiveHeaders.every(header => typeof header === 'string'));
  const declaredHeaders = validHeaders ? value.transitiveHeaders || [] : [];
  if (!validHeaders) blockers.push({ code: 'SDK_TRANSITIVE_INVALID', message: 'transitiveHeaders must be an array of at most 128 relative headers' });
  const include = await checkHeaders(fs, includeRoot, SDK_INCLUDE_HEADERS);
  const transitiveIncludes = { ...await checkHeaders(fs, transitiveRoot, [...new Set([...SDK_TRANSITIVE_HEADERS, ...declaredHeaders])]), closureVerified: false };
  const importLibrary = await hashFile(fs, libraryPath, value.provenance?.artifactSha256?.importLibrary);
  const linkLibraries = [];
  if (value.linkLibraries !== undefined && (!Array.isArray(value.linkLibraries) || value.linkLibraries.length > 64)) {
    blockers.push({ code: 'SDK_LINK_LIBRARIES_INVALID', message: 'linkLibraries must be an array of at most 64 relative .lib paths' });
  } else {
    for (const library of value.linkLibraries || []) {
      try {
        const path = containedPath(root, library, 'linkLibrary');
        if (!path.toLowerCase().endsWith('.lib')) throw new TypeError('linkLibrary must be a Windows .lib file');
        linkLibraries.push(await inspectPath(fs, path, 'file'));
      } catch (error) { linkLibraries.push({ path: String(library), present: false, error: errorInfo(error) }); }
    }
  }
  if (!directory.present) blockers.push({ code: 'SDK_ROOT_MISSING', message: 'No aggregated SDK root exists' });
  if (!meta.valid) blockers.push({ code: 'SDK_METADATA_MISSING_OR_INVALID', message: 'Matching SDK provenance metadata is required' });
  else if (!meta.profileMatches || !meta.provenance.commitMatchesExpected) blockers.push({ code: 'SDK_PROFILE_MISMATCH', message: 'SDK metadata does not match the fixed server profile' });
  if (!include.present || include.missing.length) blockers.push({ code: 'SDK_INCLUDE_MISSING', message: 'Required public LL headers are missing' });
  if (!transitiveIncludes.present || transitiveIncludes.missing.length) blockers.push({ code: 'SDK_TRANSITIVE_MISSING', message: 'Required transitive headers are missing' });
  if (!importLibrary.present) blockers.push({ code: 'SDK_IMPORT_LIBRARY_MISSING', message: 'LeviLamina import library is missing' });
  else if (!importLibrary.hashMatches) blockers.push({ code: 'SDK_IMPORT_LIBRARY_HASH_UNVERIFIED', message: 'Import library digest does not match declared provenance' });
  if (linkLibraries.some(library => !library.present)) blockers.push({ code: 'SDK_LINK_LIBRARY_MISSING', message: 'A declared link library is missing' });
  const prerequisitesPresent = blockers.length === 0;
  blockers.push({ code: 'SDK_PROVENANCE_UNVERIFIED', message: 'Metadata and hashes are declarations, not independently verified SDK provenance or a successful link' });
  return {
    root, exists: directory.present, status: !directory.present ? 'missing' : prerequisitesPresent ? 'metadata-match-unverified' : 'incomplete',
    metadata: publicMetadata(meta), include, transitiveIncludes, importLibrary, linkLibraries, prerequisitesPresent, blockers,
  };
}

async function probeRuntime(fs, root) {
  const directory = await inspectPath(fs, root, 'directory');
  const meta = await metadata(fs, root, RUNTIME_METADATA_FILENAME, false);
  const hashes = meta.value?.provenance?.artifactSha256 || {};
  const files = [
    await hashFile(fs, join(root, 'bedrock_server.exe'), hashes.bedrockServerExe),
    await hashFile(fs, join(root, 'mods', 'LeviLamina', 'LeviLamina.dll'), hashes.leviLaminaDll),
  ];
  const manifest = await readText(fs, join(root, 'mods', 'LeviLamina', 'manifest.json'));
  let loaderManifestMatches = false;
  try {
    const value = JSON.parse(manifest.text || 'null');
    // The pinned loader is preloaded by PreLoader; ordinary mods use a different type.
    loaderManifestMatches = value?.name === 'LeviLamina' && value?.version === identity.loader.version
      && value?.type === 'preload-native' && value?.entry === 'LeviLamina.dll';
  } catch { /* An invalid manifest is reported separately without executing it. */ }
  const missing = files.filter(file => !file.present).map(file => file.path);
  if (!manifest.present) missing.push(manifest.path);
  const blockers = [];
  if (!directory.present) blockers.push({ code: 'RUNTIME_ROOT_MISSING', message: 'No separate runtime root exists' });
  if (!meta.valid) blockers.push({ code: 'RUNTIME_METADATA_MISSING_OR_INVALID', message: 'Runtime versions and artifact digests have not been pinned' });
  else if (!meta.profileMatches) blockers.push({ code: 'RUNTIME_PROFILE_MISMATCH', message: 'Runtime metadata does not match the fixed profile' });
  if (missing.length) blockers.push({ code: 'RUNTIME_FILES_MISSING', message: 'BDS or loader artifacts are missing' });
  if (!loaderManifestMatches) blockers.push({ code: 'RUNTIME_LOADER_MANIFEST_UNVERIFIED', message: 'Loader manifest must declare the exact version, preload-native type and LeviLamina.dll entry' });
  if (files.some(file => file.present && !file.hashMatches)) blockers.push({ code: 'RUNTIME_HASH_UNVERIFIED', message: 'Runtime artifact digests do not match declared provenance' });
  const metadataMatches = blockers.length === 0;
  blockers.push({ code: 'RUNTIME_EXECUTION_UNVERIFIED', message: 'PreLoader, runtime-data, native plugin, handshake and a disposable-world startup have not been verified' });
  return {
    root, exists: directory.present, status: !directory.present ? 'missing' : metadataMatches ? 'metadata-match-unverified' : 'incomplete',
    metadata: publicMetadata(meta), files, missing, loaderManifest: { ...publicText(manifest), versionMatches: loaderManifestMatches },
    processStarted: false, engineVersionVerified: false, blockers,
  };
}

async function probeCache(fs, root) {
  const directory = await inspectPath(fs, root, 'directory');
  const result = { root, exists: directory.present, status: directory.present ? 'present' : 'missing', entries: [], entryCount: 0, truncated: false, error: directory.error };
  if (!directory.present) return result;
  try {
    const handle = await fs.opendir(root);
    try {
      while (true) {
        const entry = await handle.read();
        if (!entry) break;
        if (result.entries.length >= MAX_CACHE_ENTRIES) { result.truncated = true; break; }
        result.entries.push({ name: entry.name, kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' });
      }
    } finally { await handle.close(); }
    result.entries.sort((left, right) => left.name.localeCompare(right.name));
    result.entryCount = result.entries.length;
  } catch (error) { result.error = errorInfo(error); result.status = 'unreadable'; }
  return result;
}

export async function probeEnvironment(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('options must be an object');
  const cwd = resolve(pathValue(options.cwd ?? process.cwd(), 'cwd'));
  const projectRoot = resolve(cwd, pathValue(options.projectRoot ?? cwd, 'projectRoot'));
  const fs = { ...fsPromises, ...options.fs };
  const roots = {};
  for (const [key, fallback] of Object.entries({
    sourceRoot: join('.local', 'LeviLamina'), sdkRoot: join('.local', 'bedrock-rehearsal-sdk'),
    runtimeRoot: join('.local', 'runtimes', identity.id), cacheRoot: join('.local', 'rehearsal-cache'),
  })) roots[key] = resolve(projectRoot, pathValue(options[key] ?? fallback, key));
  const host = { platform: options.platform ?? process.platform, arch: options.arch ?? process.arch, nodeVersion: process.version };
  const [tools, source, sdk, runtime, cache] = await Promise.all([
    probeTools(fs, options, projectRoot), probeSource(fs, roots.sourceRoot), probeSdk(fs, roots.sdkRoot),
    probeRuntime(fs, roots.runtimeRoot), probeCache(fs, roots.cacheRoot),
  ]);
  const blockers = [...sdk.blockers, ...runtime.blockers];
  if (host.platform !== identity.platform || host.arch !== identity.arch) blockers.push({ code: 'HOST_PROFILE_MISMATCH', message: 'This native candidate requires Windows x64' });
  for (const key of ['xmake', 'clangCl', 'cl']) {
    if (!tools[key].available) blockers.push({ code: `TOOL_${key.toUpperCase()}_MISSING`, message: `${key} was not discovered; no tool is installed automatically` });
  }
  blockers.push({ code: 'NATIVE_BUILD_UNVERIFIED', message: 'No native DLL has been compiled or loaded by this read-only probe; discovered tool versions remain unchecked' });
  return {
    schemaVersion: 1, mode: 'probe', generatedAt: new Date().toISOString(), cwd, projectRoot,
    profile: REHEARSAL_PROFILE, host, tools, source, sdk, runtime, cache,
    capabilities: {
      build: false, buildPrerequisitesPresent: sdk.prerequisitesPresent && tools.xmake.available && tools.clangCl.available && tools.cl.available
        && host.platform === identity.platform && host.arch === identity.arch,
      runtime: false, realExecution: false, ipc: false, handshake: false, observation: false, stepping: false,
    },
    blockers,
    safety: { readOnly: true, downloadsPerformed: false, filesWritten: false, processesStarted: false, processesKilled: false, worldContentsRead: false },
  };
}

export async function runProbeCli(argv = [], output = process.stdout) {
  let report;
  let code = 0;
  try {
    const options = parseProbeArgs(argv);
    if (options.help) {
      report = { schemaVersion: 1, mode: 'help', usage: 'node scripts/rehearsal-probe.mjs [--project-root DIR] [--source-root DIR] [--sdk-root DIR] [--runtime-root DIR] [--cache-root DIR] [--strict]',
        profile: REHEARSAL_PROFILE, readOnly: true, strictMeaning: 'Exit 1 if any prerequisite or build/runtime verification is absent',
        sdkMetadataFilename: SDK_METADATA_FILENAME, runtimeMetadataFilename: RUNTIME_METADATA_FILENAME,
        limits: { textBytes: MAX_TEXT_BYTES, artifactHashBytes: MAX_HASH_BYTES, cacheEntries: MAX_CACHE_ENTRIES, pathEntries: MAX_PATH_ENTRIES } };
    } else {
      report = await probeEnvironment(options);
      if (options.strict && report.blockers.length) code = 1;
    }
  } catch (error) {
    report = { schemaVersion: 1, mode: 'error', readOnly: true, error: errorInfo(error) };
    code = 2;
  }
  output.write(`${JSON.stringify(report, null, 2)}\n`);
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runProbeCli(process.argv.slice(2));
}
