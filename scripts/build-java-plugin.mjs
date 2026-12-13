// Compile against the actual Mojang-named NeoForge server installation, without launching it.
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

const project = fileURLToPath(new URL('../native/java-rehearsal/', import.meta.url));
const source = process.argv[2];
if (!source || process.argv.length !== 3) throw new Error('Usage: node scripts/build-java-plugin.mjs <installed NeoForge 1.21.1 directory>');
const libs = resolve(source, 'libraries');
const jars = (await readdir(libs, { recursive: true }))
  .filter(file => /\.jar$/.test(file) && !/(?:-unpacked|-slim|-extra|gson-2\.8\.9|guava-20\.0)\.jar$/.test(file))
  .sort().map(file => join(libs, file));
if (!jars.some(file => /neoforge-21\.1\.\d+-universal\.jar$/.test(file)) ||
    !jars.some(file => /server-1\.21\.1-.*-srg\.jar$/.test(file))) {
  throw new Error('Expected an installed NeoForge 21.1.x distribution with mapped Minecraft server classes');
}
const output = join(project, 'build', 'libs');
await mkdir(output, { recursive: true });
const work = await mkdtemp(join(project, 'build', 'javac-'));
try {
  const pkg = 'dev/dynamicx/rehearsal';
  const args = join(work, 'compile.args');
  const sources = ['main', 'neoforge'].map((dir, i) => join(project, 'src', dir, 'java', pkg, i ? 'NeoForgePlugin.java' : 'Observer.java'));
  await writeFile(args, ['-proc:none', '--release', '21', '-d', work, '-classpath', jars.join(delimiter), ...sources]
    .map(arg => JSON.stringify(arg)).join('\n'));
  const compiler = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac') : 'javac';
  const result = spawnSync(compiler, ['@' + args], { stdio: 'inherit', cwd: project });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('JDK 21 NeoForge plugin compilation failed');
  const descriptor = 'META-INF/neoforge.mods.toml';
  const files = { [descriptor]: await readFile(join(project, 'src', 'neoforge', 'resources', descriptor)) };
  for (const file of await readdir(join(work, pkg))) {
    if (file.endsWith('.class')) files[`${pkg}/${file}`] = await readFile(join(work, pkg, file));
  }
  const jar = join(output, 'dynamicx-rehearsal-neoforge-1.21.1.jar');
  await writeFile(jar, zipSync(files, { mtime: new Date(2000, 0, 1) }));
  console.log('Built', jar);
} finally {
  await rm(work, { recursive: true, force: true });
}
