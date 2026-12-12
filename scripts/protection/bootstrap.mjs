import { getAsset } from 'node:sea';
import { compileFunction } from 'node:vm';
import { dirname } from 'node:path';
import { createPayloadAccessor, openPayload } from './payload.mjs';

try {
  const assets = openPayload(Buffer.from(getAsset('dynamicx.payload')), { sha256: DYNAMICX_PAYLOAD_SHA256 });
  for (const name of ['app.cjs', 'engine.wasm', 'web/index.html', 'legal/LICENSE', 'legal/THIRD-PARTY-NOTICES.txt']) {
    if (!assets.has(name)) throw new Error('Incomplete embedded payload');
  }
  const source = assets.get('app.cjs').toString('utf8');
  Object.defineProperty(globalThis, Symbol.for('dynamicx.payload'), {
    value: createPayloadAccessor(assets),
    writable: false, configurable: false, enumerable: false,
  });
  const application = { exports: {} };
  compileFunction(source, ['require', 'module', 'exports', '__filename', '__dirname'], { filename: 'dynamicx:application' })(
    require, application, application.exports, process.execPath, dirname(process.execPath),
  );
} catch (error) {
  process.stderr.write(`DynamicX startup: ${error instanceof Error ? error.message : 'Startup verification failed'}\n`);
  process.exitCode = 1;
}
