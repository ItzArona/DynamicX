mod model;
mod nbt;
mod ops;
mod structure;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
fn handle(v: Value) -> Value {
    let id = v.get("id").cloned().unwrap_or(Value::Null);
    let reply = (|| -> Result<Value, String> {
        let op = v["op"].as_str().ok_or("op must be a string")?;
        if op == "ping" {
            return Ok(
                json!({"id":id,"ok":true,"result":{"engine":"mcbuild-engine","version":env!("CARGO_PKG_VERSION"),"maxBlocks":model::MAX_BLOCKS,"maxOperationVolume":model::MAX_VOLUME}}),
            );
        }
        let mut p: model::Project =
            serde_json::from_value(v.get("project").ok_or("project required")?.clone())
                .map_err(|e| format!("invalid project: {e}"))?;
        let args = v.get("args").cloned().unwrap_or(json!({}));
        if !args.is_object() {
            return Err("args must be an object".into());
        }
        let (mut result, mutated) = ops::run(op, &mut p, &args)?;
        let touches_entities = op.starts_with("entity_")
            || args["includeEntities"] == true
            || p.blocks.iter().any(|b| {
                model::entity_name(&b.name) || b.nbt.as_ref().is_some_and(model::entity_nbt)
            });
        if touches_entities {
            if let Some(obj) = result.as_object_mut() {
                obj.insert("entityWarning".into(), json!("使用实体必须先取得用户授权；AI 应在对话中取得明确授权。本工具仅提示，不设置额外技术门禁。"));
            }
        }
        if mutated {
            Ok(json!({"id":id,"ok":true,"result":result,"project":p}))
        } else {
            Ok(json!({"id":id,"ok":true,"result":result}))
        }
    })();
    reply.unwrap_or_else(|error| json!({"id":id,"ok":false,"error":error}))
}
fn main() {
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    loop {
        let mut bytes = Vec::new();
        // Limit allocation before deserializing, then discard the rest of an oversized line.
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
            if bytes.len() + n > 128 * 1024 * 1024 {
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
            json!({"ok":false,"error":"request exceeds 128 MiB"})
        } else {
            match serde_json::from_slice::<Value>(&bytes) {
                Ok(v) => match std::panic::catch_unwind(|| handle(v)) {
                    Ok(v) => v,
                    Err(_) => {
                        json!({"ok":false,"error":"engine internal error; no changes committed"})
                    }
                },
                Err(e) => json!({"ok":false,"error":format!("invalid JSON: {e}")}),
            }
        };
        if serde_json::to_writer(&mut stdout, &response).is_err() {
            break;
        }
        if writeln!(stdout).and_then(|_| stdout.flush()).is_err() {
            break;
        }
    }
}
#[cfg(test)]
mod tests;
