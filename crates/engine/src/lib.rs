//! DynamicX building engine with bounded, transport-owned project sessions.
mod model;
mod nbt;
mod ops;
mod structure;
#[cfg(target_arch = "wasm32")]
mod wasm;

use serde_json::{json, Value};
pub const MAX_INPUT_BYTES: usize = 128 * 1024 * 1024;
pub const MAX_OUTPUT_BYTES: usize = 192 * 1024 * 1024;
// Leave room for NDJSON framing and the next small operation's arguments.
pub const MAX_PROJECT_BYTES: usize = MAX_INPUT_BYTES - 1024;

struct JsonBudget {
    bytes: usize,
    limit: usize,
}
impl std::io::Write for JsonBudget {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.bytes = self.bytes.saturating_add(bytes.len());
        if self.bytes > self.limit {
            return Err(std::io::Error::other(
                "project exceeds engine request budget",
            ));
        }
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
fn project_fits_input(project: &model::Project) -> Result<(), String> {
    serde_json::to_writer(
        &mut JsonBudget {
            bytes: 0,
            limit: MAX_PROJECT_BYTES,
        },
        project,
    )
    .map_err(|_| {
        "project exceeds the 128 MiB engine request budget; split the project before committing"
            .into()
    })
}

// A malformed request need not have a recoverable id. On a well-formed frame,
// retain it even for parse-depth failures without recursively parsing Tag.value.
fn request_id(bytes: &[u8]) -> Value {
    // Host requests put the UUID first. Inspect only a bounded header, not the
    // arbitrarily nested invalid body that made the main parser reject a frame.
    let prefix = &bytes[..bytes.len().min(1024)];
    let mut at = 0;
    let whitespace = |at: &mut usize| {
        while prefix.get(*at).is_some_and(u8::is_ascii_whitespace) {
            *at += 1;
        }
    };
    whitespace(&mut at);
    if prefix.get(at) != Some(&b'{') {
        return Value::Null;
    }
    at += 1;
    whitespace(&mut at);
    if prefix.get(at..at + 4) != Some(b"\"id\"") {
        return Value::Null;
    }
    at += 4;
    whitespace(&mut at);
    if prefix.get(at) != Some(&b':') {
        return Value::Null;
    }
    at += 1;
    whitespace(&mut at);
    if prefix.get(at) != Some(&b'"') {
        return Value::Null;
    }
    let start = at;
    at += 1;
    let mut escaped = false;
    while let Some(byte) = prefix.get(at) {
        if !escaped && *byte == b'"' {
            return serde_json::from_slice::<String>(&prefix[start..=at])
                .map(Value::String)
                .unwrap_or(Value::Null);
        }
        escaped = !escaped && *byte == b'\\';
        at += 1;
    }
    Value::Null
}

/// A single cached project is bounded by the normal input budget. Hosts own the
/// session lifetime; errors discard it rather than exposing partially edited state.
#[derive(Default)]
pub struct Session {
    project: Option<model::Project>,
}
impl Session {
    fn handle(&mut self, mut v: Value) -> Value {
        let id = v.get("id").cloned().unwrap_or(Value::Null);
        let reply = (|| -> Result<Value, String> {
            let op = v["op"].as_str().ok_or("op must be a string")?.to_owned();
            if op == "ping" {
                return Ok(
                    json!({"id":id,"ok":true,"result":{"engine":"dynamicx-engine","version":env!("CARGO_PKG_VERSION"),"maxBlocks":model::MAX_BLOCKS,"maxOperationVolume":model::MAX_VOLUME}}),
                );
            }
            let previous = self.project.take();
            let mut p: model::Project = if let Some(reference) = v.get("projectRef") {
                if v.get("project").is_some() {
                    return Err("project and projectRef are mutually exclusive".into());
                }
                let mut cached =
                    previous.ok_or("engine project cache miss; send the full project")?;
                if reference["id"].as_str() != Some(cached.id.as_str())
                    || reference["updatedAt"].as_str() != Some(cached.updated_at.as_str())
                {
                    return Err(
                        "engine project cache revision mismatch; send the full project".into(),
                    );
                }
                if let Some(revision) = v.get("projectUpdatedAt") {
                    cached.updated_at = revision
                        .as_str()
                        .ok_or("projectUpdatedAt must be a string")?
                        .to_owned();
                }
                cached
            } else {
                serde_json::from_value(v.get_mut("project").ok_or("project required")?.take())
                    .map_err(|e| format!("invalid project: {e}"))?
            };
            let args = v.get_mut("args").map(Value::take).unwrap_or(json!({}));
            if !args.is_object() {
                return Err("args must be an object".into());
            }
            let (mut result, mutated) = ops::run(&op, &mut p, &args)?;
            let touches_entities = op.starts_with("entity_")
                || args["includeEntities"] == true
                || p.blocks.iter().any(|b| {
                    model::entity_name(&b.name) || b.nbt.as_ref().is_some_and(model::entity_nbt)
                });
            if touches_entities {
                if let Some(obj) = result.as_object_mut() {
                    obj.insert("entityWarning".into(), json!("Obtain explicit conversational user authorization before using game entities; this warning is advisory, not a technical permission gate."));
                }
            }
            if mutated {
                project_fits_input(&p)?;
            }
            let mut response = json!({"id":id,"ok":true,"result":result,"cache":{"id":p.id,"updatedAt":p.updated_at}});
            if mutated {
                response["project"] = serde_json::to_value(&p).map_err(|e| e.to_string())?;
            }
            self.project = Some(p);
            Ok(response)
        })();
        reply.unwrap_or_else(|error| {
            self.project = None;
            json!({"id":id,"ok":false,"error":error})
        })
    }

    /// Malformed input, panic, or an oversized response invalidates the cache.
    pub fn run_bytes(&mut self, bytes: &[u8]) -> Vec<u8> {
        if bytes.len() > MAX_INPUT_BYTES {
            self.project = None;
            return br#"{"ok":false,"error":"request exceeds 128 MiB"}"#.to_vec();
        }
        let id = request_id(bytes);
        let response = match serde_json::from_slice::<Value>(bytes) {
            Ok(value) => {
                #[cfg(not(target_arch = "wasm32"))]
                {
                    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        self.handle(value)
                    })) {
                        Ok(response) => response,
                        Err(_) => {
                            self.project = None;
                            json!({"id":id,"ok":false,"error":"engine internal error; no changes committed"})
                        }
                    }
                }
                #[cfg(target_arch = "wasm32")]
                {
                    self.handle(value)
                }
            }
            Err(error) => {
                self.project = None;
                json!({"id":id,"ok":false,"error":format!("invalid JSON: {error}")})
            }
        };
        let output = match serde_json::to_vec(&response) {
            Ok(output) => output,
            Err(_) => {
                self.project = None;
                return br#"{"ok":false,"error":"could not serialize response"}"#.to_vec();
            }
        };
        if output.len() > MAX_OUTPUT_BYTES {
            self.project = None;
            return serde_json::to_vec(&json!({"id":response.get("id"),"ok":false,"error":"response exceeds 192 MiB; split the operation into smaller regions"})).unwrap_or_default();
        }
        output
    }
}

/// Legacy stateless entry points deliberately do not share a process-global cache.
pub fn handle(v: Value) -> Value {
    Session::default().handle(v)
}
pub fn run_bytes(bytes: &[u8]) -> Vec<u8> {
    Session::default().run_bytes(bytes)
}

#[cfg(test)]
mod tests;
