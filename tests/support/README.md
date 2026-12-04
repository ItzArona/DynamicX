# Test resource isolation

`npm run test:ci` generates a temporary, minimal resource tree through
`synthetic-resources.mjs`. It contains independently generated 2×2 PNG patterns and
small JSON dictionaries. It contains no Minecraft APK data or Mojang artwork,
and is never a production resource fallback. The runner deletes it after tests.

The CI fixture exercises resource-format parsing, version-layer selection,
source-byte preservation, project edits, exports, and MCP calls. It does not
establish Minecraft visual fidelity or official runtime compatibility.

`DYNAMICX_TEST_ROOT=/path/to/test-root` optionally supplies another test root
containing `MinecraftBE-Resources/resource_packs`. It changes only test resources;
source code and native/Wasm binaries are still loaded from this checkout. With no
override, local `npm test` continues to inspect the supplied Minecraft resources.

The test process does not receive a global `DYNAMICX_RESOURCES` override. Isolated
resource and portable-path tests create their own temporary trees. The MCP test
passes its chosen resource directory only to its child server process.

`node scripts/run-tests.mjs --local` uses the local/default test root instead of
generating synthetic resources, while keeping the cross-platform build and test
entrypoint. File paths are enumerated by Node; no shell glob expansion is needed.
