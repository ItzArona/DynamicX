//! Uncompressed Bedrock little-endian NBT. Depth and allocation limits apply to reads and writes.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
pub type Compound = BTreeMap<String, Tag>;
const MAX_DEPTH: usize = 64;
const MAX_ITEMS: usize = 8_000_000;
const MAX_BYTES: usize = 96 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Tag {
    #[serde(rename = "type")]
    pub kind: String,
    pub value: Value,
}
impl Tag {
    pub fn new(kind: &str, value: impl Into<Value>) -> Self {
        Self {
            kind: kind.into(),
            value: value.into(),
        }
    }
    pub fn int(v: i32) -> Self {
        Self::new("int", v)
    }
    pub fn byte(v: i8) -> Self {
        Self::new("byte", v)
    }
    pub fn string(v: impl Into<String>) -> Self {
        Self::new("string", v.into())
    }
    pub fn compound(v: Compound) -> Self {
        Self::new("compound", serde_json::to_value(v).unwrap())
    }
    pub fn list(v: Vec<Tag>) -> Self {
        Self::new("list", serde_json::to_value(v).unwrap())
    }
    pub fn as_compound(&self) -> Result<Compound, String> {
        if self.kind != "compound" {
            return Err("expected compound NBT".into());
        }
        serde_json::from_value(self.value.clone()).map_err(|e| e.to_string())
    }
    pub fn as_list(&self) -> Result<Vec<Tag>, String> {
        if self.kind != "list" {
            return Err("expected list NBT".into());
        }
        serde_json::from_value(self.value.clone()).map_err(|e| e.to_string())
    }
    pub fn as_int(&self) -> Result<i64, String> {
        self.value
            .as_i64()
            .ok_or_else(|| "expected integer NBT".into())
    }
    pub fn as_string(&self) -> Result<String, String> {
        self.value
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "expected string NBT".into())
    }
}
fn type_id(t: &str) -> Result<u8, String> {
    match t {
        "byte" => Ok(1),
        "short" => Ok(2),
        "int" => Ok(3),
        "long" => Ok(4),
        "float" => Ok(5),
        "double" => Ok(6),
        "byteArray" => Ok(7),
        "string" => Ok(8),
        "list" => Ok(9),
        "compound" => Ok(10),
        "intArray" => Ok(11),
        "longArray" => Ok(12),
        _ => Err(format!("unknown NBT type: {t}")),
    }
}
fn integer(v: &Value, min: i64, max: i64) -> Result<i64, String> {
    let n = if let Some(n) = v.as_i64() {
        n
    } else if let Some(s) = v.as_str() {
        s.parse::<i64>()
            .map_err(|_| "invalid NBT integer".to_string())?
    } else {
        return Err("NBT integer required".into());
    };
    if n < min || n > max {
        Err("NBT integer out of range".into())
    } else {
        Ok(n)
    }
}
fn put_string(out: &mut Vec<u8>, s: &str) -> Result<(), String> {
    let size = u16::try_from(s.len()).map_err(|_| "NBT string exceeds 65535 UTF-8 bytes")?;
    out.extend_from_slice(&size.to_le_bytes());
    out.extend_from_slice(s.as_bytes());
    Ok(())
}
fn put_len(out: &mut Vec<u8>, len: usize) -> Result<(), String> {
    if len > MAX_ITEMS {
        return Err("NBT collection too large".into());
    }
    out.extend_from_slice(&(len as i32).to_le_bytes());
    Ok(())
}
fn write_payload(out: &mut Vec<u8>, tag: &Tag, depth: usize) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err("NBT exceeds depth limit (64)".into());
    }
    match type_id(&tag.kind)? {
        1 => out.push(integer(&tag.value, i8::MIN as i64, i8::MAX as i64)? as i8 as u8),
        2 => out.extend_from_slice(
            &(integer(&tag.value, i16::MIN as i64, i16::MAX as i64)? as i16).to_le_bytes(),
        ),
        3 => out.extend_from_slice(
            &(integer(&tag.value, i32::MIN as i64, i32::MAX as i64)? as i32).to_le_bytes(),
        ),
        4 => out.extend_from_slice(&integer(&tag.value, i64::MIN, i64::MAX)?.to_le_bytes()),
        5 | 6 => {
            let n = tag.value.as_f64().ok_or("NBT float required")?;
            if !n.is_finite() {
                return Err("nonfinite NBT float".into());
            }
            if tag.kind == "float" {
                let f = n as f32;
                if !f.is_finite() {
                    return Err("NBT float out of range".into());
                }
                out.extend_from_slice(&f.to_le_bytes())
            } else {
                out.extend_from_slice(&n.to_le_bytes())
            }
        }
        7 | 11 | 12 => {
            let arr = tag.value.as_array().ok_or("NBT array required")?;
            put_len(out, arr.len())?;
            for v in arr {
                match tag.kind.as_str() {
                    "byteArray" => out.push(integer(v, -128, 127)? as i8 as u8),
                    "intArray" => out.extend_from_slice(
                        &(integer(v, i32::MIN as i64, i32::MAX as i64)? as i32).to_le_bytes(),
                    ),
                    _ => out.extend_from_slice(&integer(v, i64::MIN, i64::MAX)?.to_le_bytes()),
                }
            }
        }
        8 => put_string(out, tag.value.as_str().ok_or("NBT string required")?)?,
        9 => {
            let arr = tag.as_list()?;
            let id = if let Some(t) = arr.first() {
                type_id(&t.kind)?
            } else {
                0
            };
            out.push(id);
            put_len(out, arr.len())?;
            for t in arr {
                if type_id(&t.kind)? != id {
                    return Err("NBT list elements must have a single type".into());
                }
                write_payload(out, &t, depth + 1)?
            }
        }
        10 => {
            let c = tag.as_compound()?;
            if c.len() > MAX_ITEMS {
                return Err("NBT compound too large".into());
            }
            for (k, v) in c {
                out.push(type_id(&v.kind)?);
                put_string(out, &k)?;
                write_payload(out, &v, depth + 1)?
            }
            out.push(0)
        }
        _ => unreachable!(),
    }
    if out.len() > MAX_BYTES {
        return Err("NBT exceeds 96 MiB".into());
    }
    Ok(())
}
pub fn encode(root: &Compound) -> Result<Vec<u8>, String> {
    let mut out = vec![10, 0, 0];
    write_payload(&mut out, &Tag::compound(root.clone()), 0)?;
    Ok(out)
}
pub fn validate(c: &Compound) -> Result<(), String> {
    encode(c).map(|_| ())
}
struct Reader<'a> {
    data: &'a [u8],
    at: usize,
    budget: usize,
}
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.at.checked_add(n).ok_or("NBT size overflow")?;
        if end > self.data.len() {
            return Err("truncated NBT".into());
        }
        let s = &self.data[self.at..end];
        self.at = end;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn i16(&mut self) -> Result<i16, String> {
        Ok(i16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn i32(&mut self) -> Result<i32, String> {
        Ok(i32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn i64(&mut self) -> Result<i64, String> {
        Ok(i64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn string(&mut self) -> Result<String, String> {
        let n = u16::from_le_bytes(self.take(2)?.try_into().unwrap()) as usize;
        String::from_utf8(self.take(n)?.to_vec()).map_err(|_| "NBT string is not UTF-8".into())
    }
    fn len(&mut self) -> Result<usize, String> {
        let n = self.i32()?;
        if n < 0 || n as usize > self.budget {
            return Err("invalid or oversized NBT collection".into());
        }
        self.budget -= n as usize;
        Ok(n as usize)
    }
    fn payload(&mut self, id: u8, depth: usize) -> Result<Tag, String> {
        if depth > MAX_DEPTH {
            return Err("NBT exceeds depth limit (64)".into());
        }
        Ok(match id {
            1 => Tag::byte(self.u8()? as i8),
            2 => Tag::new("short", self.i16()?),
            3 => Tag::int(self.i32()?),
            4 => Tag::new("long", self.i64()?.to_string()),
            5 => {
                let n = f32::from_le_bytes(self.take(4)?.try_into().unwrap());
                if !n.is_finite() {
                    return Err("nonfinite NBT float".into());
                }
                Tag::new("float", n)
            }
            6 => {
                let n = f64::from_le_bytes(self.take(8)?.try_into().unwrap());
                if !n.is_finite() {
                    return Err("nonfinite NBT double".into());
                }
                Tag::new("double", n)
            }
            7 => {
                let n = self.len()?;
                Tag::new(
                    "byteArray",
                    json!(self.take(n)?.iter().map(|x| *x as i8).collect::<Vec<_>>()),
                )
            }
            8 => Tag::string(self.string()?),
            9 => {
                let elem = self.u8()?;
                let n = self.len()?;
                if n > 0 && (elem == 0 || elem > 12) {
                    return Err("invalid NBT list element type".into());
                }
                let mut arr = Vec::with_capacity(n.min(65536));
                for _ in 0..n {
                    arr.push(self.payload(elem, depth + 1)?)
                }
                Tag::list(arr)
            }
            10 => {
                let mut c = Compound::new();
                loop {
                    let t = self.u8()?;
                    if t == 0 {
                        break;
                    }
                    if self.budget == 0 {
                        return Err("NBT tag count limit".into());
                    }
                    self.budget -= 1;
                    let name = self.string()?;
                    let value = self.payload(t, depth + 1)?;
                    if c.insert(name, value).is_some() {
                        return Err("duplicate NBT compound key".into());
                    }
                }
                Tag::compound(c)
            }
            11 => {
                let n = self.len()?;
                let mut a = Vec::with_capacity(n.min(65536));
                for _ in 0..n {
                    a.push(self.i32()?)
                }
                Tag::new("intArray", json!(a))
            }
            12 => {
                let n = self.len()?;
                let mut a = Vec::with_capacity(n.min(65536));
                for _ in 0..n {
                    a.push(self.i64()?.to_string())
                }
                Tag::new("longArray", json!(a))
            }
            _ => return Err(format!("invalid NBT tag type {id}")),
        })
    }
}
pub fn decode(bytes: &[u8]) -> Result<Compound, String> {
    if bytes.len() > MAX_BYTES {
        return Err("NBT exceeds 96 MiB".into());
    }
    let mut r = Reader {
        data: bytes,
        at: 0,
        budget: MAX_ITEMS,
    };
    if r.u8()? != 10 {
        return Err("NBT root must be compound".into());
    }
    r.string()?;
    let c = r.payload(10, 0)?.as_compound()?;
    if r.at != bytes.len() {
        return Err("trailing data after NBT root".into());
    }
    Ok(c)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn types_roundtrip() {
        let mut c = Compound::new();
        c.insert("name".into(), Tag::string("建筑 🧱"));
        c.insert("long".into(), Tag::new("long", "9223372036854775807"));
        c.insert("arr".into(), Tag::new("byteArray", json!([-128, 0, 127])));
        c.insert("list".into(), Tag::list(vec![Tag::int(2), Tag::int(-5)]));
        c.insert("nested".into(), Tag::compound(Compound::new()));
        assert_eq!(decode(&encode(&c).unwrap()).unwrap(), c);
    }
    #[test]
    fn rejects_bad_lists_and_truncation() {
        let c = BTreeMap::from([("bad".into(), Tag::list(vec![Tag::int(1), Tag::string("x")]))]);
        assert!(encode(&c).is_err());
        assert!(decode(&[10, 0, 0, 9, 1, 0, b'x', 3, 255, 255, 255, 127]).is_err());
    }
}
