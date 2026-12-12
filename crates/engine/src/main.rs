use std::io::{self, BufRead, Write};

fn main() {
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    let mut session = dynamicx_engine::Session::default();
    loop {
        let mut bytes = Vec::new();
        // Drain oversized frames so their tails cannot become a subsequent request.
        let mut oversized = false;
        loop {
            let buf = match reader.fill_buf() {
                Ok(b) => b,
                Err(_) => return,
            };
            if buf.is_empty() {
                break;
            }
            let end = buf.iter().position(|b| *b == b'\n').map(|i| i + 1);
            let n = end.unwrap_or(buf.len());
            if bytes.len() + n > dynamicx_engine::MAX_INPUT_BYTES {
                oversized = true;
            }
            if !oversized {
                bytes.extend_from_slice(&buf[..n]);
            }
            reader.consume(n);
            if end.is_some() {
                break;
            }
        }
        if bytes.is_empty() && !oversized {
            break;
        }
        let response = if oversized {
            session = dynamicx_engine::Session::default();
            br#"{"ok":false,"error":"request exceeds 128 MiB"}"#.to_vec()
        } else {
            session.run_bytes(&bytes)
        };
        if stdout.write_all(&response).is_err() {
            break;
        }
        if writeln!(stdout).and_then(|_| stdout.flush()).is_err() {
            break;
        }
    }
}
