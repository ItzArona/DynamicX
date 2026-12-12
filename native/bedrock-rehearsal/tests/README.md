# Opt-In Native Runtime Tests

These tools require Windows x64, Node.js 24+, a preinstalled fixed BDS 1.26.60.6 / LeviLamina 26.60.13 template with `dynamicx-bedrock-runtime.json`, and Visual Studio C++/Windows SDK tooling. Nothing is downloaded or installed. The template is always read-only: only a fresh `dynamicx-rehearsal-native-*` copy under the OS temporary directory is started. Existing template worlds are excluded.

## Run

From the repository root, set the paths for your own installation in PowerShell. No machine-specific paths are embedded in these tools:

```powershell
$env:DYNAMICX_REHEARSAL_TEST_RUNTIME = Read-Host 'Read-only runtime template directory'
$env:DYNAMICX_REHEARSAL_TEST_DLL = Read-Host 'Already-built DynamicXBedrockRehearsal.dll'
$env:DYNAMICX_REHEARSAL_TEST_VCVARS = Read-Host 'Visual Studio vcvars64.bat (omit in a developer shell)'
node native/bedrock-rehearsal/tests/isolated-smoke.mjs --help
node native/bedrock-rehearsal/tests/isolated-smoke.mjs --run
```

The helper compiler defaults to `clang-cl.exe` on PATH. Override it with `--compiler` or `DYNAMICX_REHEARSAL_TEST_COMPILER`. `--vcvars` is optional if the shell already has the Visual Studio environment. A matching separately compiled `pause-owned-thread.cpp` can instead be supplied with `--pause-helper` or `DYNAMICX_REHEARSAL_TEST_PAUSE_HELPER`; it is never downloaded.

To compile the plugin from current source before testing, use the existing SDK instead of an existing DLL:

```powershell
Remove-Item Env:DYNAMICX_REHEARSAL_TEST_DLL -ErrorAction SilentlyContinue
$env:DYNAMICX_REHEARSAL_TEST_SDK = Read-Host 'Existing aggregated fixed LL SDK directory'
node native/bedrock-rehearsal/tests/isolated-smoke.mjs --run
```

`--sdk` copies native source and `xmake.lua` into this run's temporary evidence directory, then invokes xmake against that copy. It does not write build configuration into the checkout, SDK or template. xmake must be on PATH or supplied with `--xmake` / `DYNAMICX_REHEARSAL_TEST_XMAKE`. DLL and SDK inputs are mutually exclusive. All path options also accept their corresponding `DYNAMICX_REHEARSAL_TEST_*` environment variables; `--run` always remains mandatory.

## Checks And Evidence

All 14 real-server groups must complete for success: loopback listener/UDP endpoint samples, idle-client independence, invalid/absent authentication, real console-origin bootstrap, natural ticks, real setblock and block readback, real command errors, begin/poll observations, cancellation, run expiry, expired queued mutations, framing/UTF-8/slowloris bounds, repeated disable/enable, and logical unload while the server remains alive.

For the queued-deadline check, the helper verifies the marker/session, the actual common direct parent of itself and BDS, the target image inside the owned temporary root, and the thread's owning PID and `MC_SERVER` name. It briefly suspends only that thread for 1500 ms, then resumes the one suspension level itself. It has no arbitrary-process mode. Never terminate the helper while it is suspended.

The script prints `EVIDENCE=` and `OWNED_ROOT=`. Unique evidence directories are retained outside the checkout, containing `report.json`, stdout/stderr, server properties, real `level.dat`, tool build logs and hashes. The parser consumes the entire bounded little-endian NBT document and cross-checks NetworkVersion with the current startup and native handshake; it does not guess a protocol fallback. The runtime copy is removed after a graceful stop. `--keep-runtime` retains only the newly created test copy. Failed tests exit nonzero and retain evidence; forced termination is never reported as acceptance success.

The lightweight tests need no SDK, BDS or compiler and never start a server:

```powershell
node --test native/bedrock-rehearsal/tests/smoke-tools.test.mjs
```

## Limits

Tick observations occur before the server-level subtick; they are natural progress, not deterministic pause/step simulation. The Winsock bind guard and sampled endpoints do not implement an OS sandbox or prohibit outbound connections. Logical unload removes listeners/cancels work while pinning callback code until process exit. These tests do not certify every engine ABI/API or the TypeScript service's complete world-export workflow.
