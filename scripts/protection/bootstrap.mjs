import { getAsset } from 'node:sea';
import { compileFunction } from 'node:vm';
import { dirname } from 'node:path';
import { url } from 'node:inspector';
import { openPayload } from './payload.mjs';

try {
  if (url() || process.execArgv.some(value => /^--(?:inspect|debug)/.test(value))
    || process.argv.slice(2).some(value => /^--(?:inspect|debug)/.test(value))) throw new Error('Inspector is disabled in packaged builds');
  // --disable-sigusr1 blocks Node's native debugger hook. Consume the signal here
  // as well so a diagnostic probe does not terminate the application on Unix.
  if (process.platform !== 'win32') process.on('SIGUSR1', () => {});
  const assets = openPayload(Buffer.from(getAsset('dynamicx.payload')), {
    key: Buffer.from(DYNAMICX_PAYLOAD_KEY, 'base64'),
    publicKey: Buffer.from(DYNAMICX_PAYLOAD_PUBLIC_KEY, 'base64'),
    sha256: DYNAMICX_PAYLOAD_SHA256,
  });
  for (const name of ['app.cjs', 'engine.wasm', 'web/index.html', 'legal/LICENSE', 'legal/THIRD-PARTY-NOTICES.txt']) {
    if (!assets.has(name)) throw new Error('Incomplete protected payload');
  }
  const source = assets.get('app.cjs').toString('utf8');
  assets.delete('app.cjs');
  // Copies preserve the verified originals even if a consumer modifies its buffer.
  Object.defineProperty(globalThis, Symbol.for('dynamicx.payload'), {
    value: Object.freeze({ get: name => assets.has(name) ? Buffer.from(assets.get(name)) : undefined }),
    writable: false, configurable: false, enumerable: false,
  });
  const application = { exports: {} };
  compileFunction(source, ['require', 'module', 'exports', '__filename', '__dirname'], { filename: 'dynamicx:application' })(
    require, application, application.exports, process.execPath, dirname(process.execPath),
  );
} catch (error) {
  process.stderr.write(`DynamicX protection: ${error instanceof Error ? error.message : 'Startup verification failed'}\n`);
  process.exitCode = 1;
}
