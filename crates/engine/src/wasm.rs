//! ABI 1 owns all exchanged buffers; arbitrary host pointers must never be dereferenced.
//! There are no host imports or WASI calls. The full export contract is in WASM.md.
//!
//! `run` borrows its input, so the host must release both input and output even on error.
//! Memory growth can invalidate host views: reacquire memory.buffer before reading output.
//!
//! A zero packed result signals allocation-budget exhaustion, not an empty JSON response.
//! Each instance is single-threaded and non-reentrant; buffer limits exclude computation
//! scratch space and do not guarantee that an operation cannot exhaust Wasm memory.
use std::cell::RefCell;
use std::collections::BTreeMap;

const MAX_BUFFERS: usize = 256;
const MAX_BUFFER_BYTES: usize = 256 * 1024 * 1024;
struct Buffers {
    values: BTreeMap<u32, Box<[u8]>>,
    total: usize,
}
thread_local! {
    static BUFFERS: RefCell<Buffers> = const { RefCell::new(Buffers {
        values: BTreeMap::new(), total: 0,
    }) };
    static SESSION: RefCell<crate::Session> = RefCell::new(crate::Session::default());
}
fn retain(bytes: Vec<u8>) -> u64 {
    BUFFERS.with(|registry| {
        let mut buffers = registry.borrow_mut();
        let length = bytes.len();
        if length == 0
            || length > crate::MAX_OUTPUT_BYTES
            || buffers.values.len() >= MAX_BUFFERS
            || buffers.total.saturating_add(length) > MAX_BUFFER_BYTES
        {
            return 0;
        }
        let mut boxed = bytes.into_boxed_slice();
        let pointer = boxed.as_mut_ptr() as u32;
        buffers.values.insert(pointer, boxed);
        buffers.total += length;
        ((pointer as u64) << 32) | length as u64
    })
}

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn max_input_bytes() -> u32 {
    crate::MAX_INPUT_BYTES as u32
}

#[no_mangle]
pub extern "C" fn alloc(length: u32) -> u32 {
    let length = length as usize;
    if length == 0 || length > crate::MAX_INPUT_BYTES {
        return 0;
    }
    let permitted = BUFFERS.with(|registry| {
        let buffers = registry.borrow();
        buffers.values.len() < MAX_BUFFERS
            && buffers.total.saturating_add(length) <= MAX_BUFFER_BYTES
    });
    if !permitted {
        return 0;
    }
    let mut bytes = Vec::new();
    if bytes.try_reserve_exact(length).is_err() {
        return 0;
    }
    bytes.resize(length, 0);
    (retain(bytes) >> 32) as u32
}

#[no_mangle]
pub extern "C" fn dealloc(pointer: u32, length: u32) -> u32 {
    BUFFERS.with(|registry| {
        let mut buffers = registry.borrow_mut();
        if buffers
            .values
            .get(&pointer)
            .is_none_or(|b| b.len() != length as usize)
        {
            return 0;
        }
        buffers.values.remove(&pointer);
        buffers.total -= length as usize;
        1
    })
}

#[no_mangle]
pub extern "C" fn run(pointer: u32, length: u32) -> u64 {
    let output = if length as usize > crate::MAX_INPUT_BYTES {
        SESSION.with(|session| *session.borrow_mut() = crate::Session::default());
        br#"{"ok":false,"error":"request exceeds 128 MiB"}"#.to_vec()
    } else {
        BUFFERS.with(|registry| {
            let buffers = registry.borrow();
            match buffers.values.get(&pointer) {
                Some(input) if input.len() == length as usize => {
                    SESSION.with(|session| session.borrow_mut().run_bytes(input))
                }
                _ => {
                    SESSION.with(|session| *session.borrow_mut() = crate::Session::default());
                    br#"{"ok":false,"error":"invalid input allocation or length"}"#.to_vec()
                }
            }
        })
    };
    let result = retain(output);
    if result == 0 {
        SESSION.with(|session| *session.borrow_mut() = crate::Session::default());
    }
    result
}
