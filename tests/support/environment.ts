import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Redirect resources only; the test must still exercise binaries from this checkout. */
export const repositoryRoot=resolve(fileURLToPath(new URL('../../',import.meta.url)));
export const testRoot=process.env.DYNAMICX_TEST_ROOT?resolve(process.env.DYNAMICX_TEST_ROOT):repositoryRoot;
export const resourceDirectory=join(testRoot,'MinecraftBE-Resources');
export const resourceFile=(...parts:string[])=>join(resourceDirectory,'resource_packs',...parts);
export const testTarget=resolve(repositoryRoot,process.env.CARGO_TARGET_DIR||'target');
export const nativeEngine=join(testTarget,'debug','dynamicx-engine'+(process.platform==='win32'?'.exe':''));
export const syntheticResources=existsSync(join(testRoot,'DYNAMICX_TEST_FIXTURE.json'));
export const resourceDescription=syntheticResources?'synthetic test resources (not Minecraft assets)':'supplied official Minecraft resources';

// Test roots, not user runtime overrides, own resource discovery. A global override
// would contaminate isolated missing-resource fixtures and portable relocation tests.
delete process.env.DYNAMICX_RESOURCES;
delete process.env.DYNAMICX_JAVA_RESOURCES;
export function useNativeTestEngine(){
  process.env.DYNAMICX_ENGINE=nativeEngine;
  delete process.env.DYNAMICX_ENGINE_WASM;
}
