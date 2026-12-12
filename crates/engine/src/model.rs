use crate::nbt::{self, Compound};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
pub type Pos = [i32; 3];
pub const MAX_BLOCKS: usize = 1_000_000;
pub const MAX_VOLUME: i64 = 4_000_000;
pub const MAX_COORD: i32 = 30_000_000;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Block {
    pub pos: Pos,
    pub name: String,
    #[serde(default)]
    pub states: BTreeMap<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub nbt: Option<Compound>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Entity {
    pub id: String,
    pub identifier: String,
    pub pos: [f64; 3],
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub nbt: Option<Compound>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub blocks: Vec<Block>,
    #[serde(default)]
    pub entities: Vec<Entity>,
    #[serde(default)]
    pub metadata: Value,
}
pub fn valid_identifier(name: &str) -> bool {
    let Some((ns, id)) = name.split_once(':') else {
        return false;
    };
    !ns.is_empty()
        && !id.is_empty()
        && ns.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-' || b == b'.'
        })
        && id.bytes().all(|b| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || b == b'_'
                || b == b'-'
                || b == b'.'
                || b == b'/'
        })
        && name.len() <= 256
}
pub fn pos(p: Pos) -> Result<Pos, String> {
    if p.iter().any(|x| x.unsigned_abs() > MAX_COORD as u32) {
        return Err("coordinate exceeds +/-30,000,000".into());
    }
    if !(-2048..=2047).contains(&p[1]) {
        return Err("Y coordinate must be -2048..2047".into());
    }
    Ok(p)
}
pub fn states(s: &BTreeMap<String, Value>) -> Result<(), String> {
    if s.len() > 128 {
        return Err("at most 128 block states".into());
    }
    for (k, v) in s {
        if k.is_empty() || k.len() > 128 {
            return Err("invalid block state name".into());
        }
        if !(v.is_boolean()
            || v.as_str().is_some_and(|s| s.len() <= 256)
            || v.as_i64().is_some_and(|n| i32::try_from(n).is_ok()))
        {
            return Err(format!("state {k} must be bool, i32 or short string"));
        }
    }
    Ok(())
}
pub fn block(b: &Block) -> Result<(), String> {
    pos(b.pos)?;
    if !valid_identifier(&b.name) {
        return Err(format!("invalid namespaced block ID {}", b.name));
    }
    states(&b.states)?;
    if let Some(c) = &b.nbt {
        nbt::validate(c)?
    }
    Ok(())
}
pub fn entity(e: &Entity) -> Result<(), String> {
    if e.id.is_empty() || e.id.len() > 256 {
        return Err("invalid entity ID".into());
    }
    if !valid_identifier(&e.identifier) {
        return Err("invalid entity identifier".into());
    }
    if e.pos
        .iter()
        .any(|v| !v.is_finite() || v.abs() > MAX_COORD as f64)
    {
        return Err("invalid entity position".into());
    }
    if !(-2048.0..=2047.0).contains(&e.pos[1]) {
        return Err("entity Y coordinate must be -2048..2047".into());
    }
    if let Some(c) = &e.nbt {
        nbt::validate(c)?
    }
    Ok(())
}
pub fn project(p: &Project) -> Result<(), String> {
    if ![
        "1.26.62.1",
        "1.26.60.6",
        "1.26.0.2",
        "1.20.12.01",
        "1.21.1",
        "1.20.1",
    ]
    .contains(&p.version.as_str())
    {
        return Err("unsupported target version".into());
    }
    if p.blocks.len() > MAX_BLOCKS {
        return Err("project exceeds 1,000,000 occupied blocks".into());
    }
    if p.entities.len() > 10000 {
        return Err("project exceeds 10,000 entities".into());
    }
    let mut seen = std::collections::BTreeSet::new();
    for b in &p.blocks {
        block(b)?;
        if !seen.insert(b.pos) {
            return Err(format!("duplicate position {:?}", b.pos));
        }
    }
    let mut seen = std::collections::BTreeSet::new();
    for e in &p.entities {
        entity(e)?;
        if !seen.insert(&e.id) {
            return Err("duplicate entity ID".into());
        }
    }
    Ok(())
}
pub fn bounds<'a>(blocks: impl Iterator<Item = &'a Block>) -> Option<(Pos, Pos)> {
    let mut min = [i32::MAX; 3];
    let mut max = [i32::MIN; 3];
    let mut any = false;
    for b in blocks {
        any = true;
        for i in 0..3 {
            min[i] = min[i].min(b.pos[i]);
            max[i] = max[i].max(b.pos[i]);
        }
    }
    if any {
        Some((min, max))
    } else {
        None
    }
}
pub fn region(a: Pos, b: Pos) -> Result<(Pos, Pos), String> {
    pos(a)?;
    pos(b)?;
    let lo = std::array::from_fn(|i| a[i].min(b[i]));
    let hi = std::array::from_fn(|i| a[i].max(b[i]));
    volume(lo, hi)?;
    Ok((lo, hi))
}
pub fn volume(lo: Pos, hi: Pos) -> Result<i64, String> {
    let mut n = 1i64;
    for i in 0..3 {
        let d = hi[i] as i64 - lo[i] as i64 + 1;
        if d < 1 {
            return Err("invalid region size".into());
        }
        n = n.checked_mul(d).ok_or("region size overflow")?;
        if n > MAX_VOLUME {
            return Err("region exceeds 4,000,000 cells; split into chunks".into());
        }
    }
    Ok(n)
}
pub fn inside(p: Pos, lo: Pos, hi: Pos) -> bool {
    (0..3).all(|i| p[i] >= lo[i] && p[i] <= hi[i])
}
pub fn add(a: Pos, b: Pos) -> Result<Pos, String> {
    let mut p = [0; 3];
    for i in 0..3 {
        p[i] = a[i].checked_add(b[i]).ok_or("coordinate overflow")?
    }
    pos(p)
}
pub fn command_entities(command: &str) -> bool {
    let lower = command.to_ascii_lowercase();
    let selectors = ["@e", "@a", "@p", "@s", "@r"];
    if selectors.iter().any(|s| lower.contains(s)) {
        return true;
    }
    let words: Vec<_> = lower
        .split_whitespace()
        .map(|s| s.trim_start_matches('/'))
        .collect();
    words.iter().any(|w| {
        matches!(
            *w,
            "summon"
                | "kill"
                | "tp"
                | "teleport"
                | "ride"
                | "event"
                | "replaceitem"
                | "damage"
                | "effect"
                | "give"
                | "clear"
                | "enchant"
                | "loot"
                | "spreadplayers"
                | "spawnpoint"
                | "xp"
                | "experience"
                | "gamemode"
                | "function"
                | "scriptevent"
        )
    }) || words.windows(2).any(|w| w == ["structure", "load"])
}
pub fn entity_name(name: &str) -> bool {
    ["spawn_egg", "mob_spawner", "bee_nest", "beehive"]
        .iter()
        .any(|s| name.ends_with(s))
}
fn entity_tag(t: &crate::nbt::Tag) -> bool {
    if t.kind == "compound" {
        t.as_compound().is_ok_and(|v| entity_nbt(&v))
    } else if t.kind == "list" {
        t.as_list().is_ok_and(|v| v.iter().any(entity_tag))
    } else {
        false
    }
}
pub fn entity_nbt(c: &Compound) -> bool {
    c.iter().any(|(k, t)| {
        let k = k.to_ascii_lowercase();
        matches!(
            k.as_str(),
            "spawndata"
                | "spawnpotentials"
                | "entitydata"
                | "entitytag"
                | "occupants"
                | "bees"
                | "entityidentifier"
                | "mob_id"
                | "ismovableentity"
        ) || (k == "command" && t.value.as_str().is_some_and(command_entities))
            || (k == "name" && t.value.as_str().is_some_and(entity_name))
            || entity_tag(t)
    })
}
