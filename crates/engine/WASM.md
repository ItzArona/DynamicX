# DynamicX Wasm ABI 1

Build with `node scripts/build-wasm.mjs`. Output:
`target/wasm32-unknown-unknown/release/dynamicx_engine.wasm`.
The Wasm instance and native `dynamicx-engine` NDJSON process each own one `Session`; legacy library `handle` and `run_bytes` entry points remain stateless.
The module has no imports, WASI dependency, native callbacks, or filesystem access.

Exports:

| Export            | Signature                            | Behavior                                                                                                                              |
| ----------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `memory`          | WebAssembly.Memory                   | Module-owned linear memory. Refresh views after calls that may grow memory.                                                           |
| `abi_version`     | `() -> u32`                          | Returns 1.                                                                                                                            |
| `max_input_bytes` | `() -> u32`                          | Returns 134217728 (128 MiB).                                                                                                          |
| `alloc`           | `(length: u32) -> u32`               | Returns a zeroed, registered input buffer. Returns 0 for zero, excessive length, or exhausted buffer budget.                          |
| `run`             | `(pointer: u32, length: u32) -> u64` | Returns `(outputPointer << 32)                                                                                                        | outputLength`. Input remains owned by caller. JSON requests and responses match NDJSON without the newline. |
| `dealloc`         | `(pointer: u32, length: u32) -> u32` | Releases a registered buffer only when length matches. Returns 1 on success; wrong length, invalid pointer, and double free return 0. |

For JavaScript, normalize `alloc` with `>>> 0` and `run` with
`BigInt.asUintN(64, result)`. Decode the upper/lower 32 bits as pointer/length,
copy the response out of a refreshed `memory.buffer`, then release both input and
output buffers in `finally`. A packed result of 0 indicates buffer budget
exhaustion. The instance allows at most 256 retained buffers totaling 256 MiB;
a serialized response may not exceed 192 MiB. These limits apply to exchanged
buffers, not all temporary computation memory.

Unknown pointers, wrong lengths, malformed JSON, and validated operation errors
return JSON errors. Unexpected engine bugs or process-memory exhaustion can trap
an instance. The host should discard that instance, fail the request without
committing a project, and create a fresh one for subsequent work. Calls on each
instance must be serialized and non-reentrant.

Each session retains at most one project. The first request sends `project`; after a
successful `cache: {id, updatedAt}` acknowledgement, the host may instead send
`projectRef: {id, updatedAt}`. `projectUpdatedAt` rebinds a revision after a durable
save changed only that field. The host must compare an owned content snapshot
before referencing a mutable project: revision strings alone are not sufficient.
Concurrent host requests use full snapshots unless no call is pending; only the
latest project request may seed the host cache. Mutations still return and check
the complete bounded project before it can be committed. Any session error drops
the cache; a trap, timeout, process/worker replacement, or close requires a full
resynchronization. This reduces repeated request serialization, transport bytes,
and Rust project decoding; it does not remove full mutation responses, persistence
writes, content comparison, or all per-operation project traversal.

The build script prefers a preinstalled target and tries
`rustup target add wasm32-unknown-unknown` on rustup toolchains. Without a prebuilt
standard library (including Termux), it uses a matching official `rust-src`
component verified with its published SHA-256, cached under `target/wasm-build/`.
It compiles `std,panic_abort` with `RUSTC_BOOTSTRAP=1` and Cargo's source-workspace
override. It does not change the host sysroot or HOME. An existing matching source
workspace can be supplied through `DYNAMICX_RUST_SRC=/path/to/rust/library`.

Verification: `cargo test -p dynamicx-engine` and
`npx tsx --test tests/wasm-engine.test.ts` after building both targets. The Wasm
suite compares geometry, terrain, NBT, and export results against the native
binary, and checks buffer ownership, memory growth, error recovery, and no imports.
