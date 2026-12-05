use crate::{
    model::{self, Block, Entity, Pos, Project},
    nbt::{self, Compound, Tag},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::collections::BTreeMap;
fn comp(v: impl IntoIterator<Item = (&'static str, Tag)>) -> Compound {
    v.into_iter().map(|(k, v)| (k.into(), v)).collect()
}
fn ints(p: Pos) -> Tag {
    Tag::list(p.into_iter().map(Tag::int).collect())
}
fn require<'a>(c: &'a Compound, k: &str) -> Result<&'a Tag, String> {
    c.get(k).ok_or_else(|| format!("NBT missing {k}"))
}
fn vec3(t: &Tag) -> Result<Pos, String> {
    let a = t.as_list()?;
    if a.len() != 3 {
        return Err("expected 3 coordinates".into());
    }
    Ok([
        i32::try_from(a[0].as_int()?).map_err(|_| "invalid coordinate")?,
        i32::try_from(a[1].as_int()?).map_err(|_| "invalid coordinate")?,
        i32::try_from(a[2].as_int()?).map_err(|_| "invalid coordinate")?,
    ])
}
fn state_tag(v: &Value) -> Result<Tag, String> {
    if let Some(b) = v.as_bool() {
        Ok(Tag::byte(i8::from(b)))
    } else if let Some(i) = v.as_i64() {
        Ok(Tag::int(
            i32::try_from(i).map_err(|_| "state out of range")?,
        ))
    } else if let Some(s) = v.as_str() {
        Ok(Tag::string(s))
    } else {
        Err("invalid state value".into())
    }
}
pub fn version(v: &str) -> i32 {
    if v == "1.20.12.01" {
        18090528
    } else {
        18168865
    }
}
pub fn export(p: &Project, args: &Value) -> Result<Value, String> {
    if ["1.20.1", "1.21.1"].contains(&p.version.as_str()) {
        return Err("Java structures/worlds require the Java codec, not Bedrock NBT".into());
    }
    let bounds = match (args.get("from"), args.get("to")) {
        (Some(a), Some(b)) => model::region(
            serde_json::from_value(a.clone()).map_err(|_| "invalid from")?,
            serde_json::from_value(b.clone()).map_err(|_| "invalid to")?,
        )?,
        (None, None) => model::bounds(p.blocks.iter()).unwrap_or(([0, 0, 0], [0, 0, 0])),
        _ => return Err("from and to must both be provided".into()),
    };
    let (lo, hi) = bounds;
    let n = model::volume(lo, hi)? as usize;
    let size = std::array::from_fn(|i| hi[i] - lo[i] + 1);
    let include_air = args
        .get("includeAir")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let mut palette: Vec<Tag> = vec![Tag::compound(comp([
        ("name", Tag::string("minecraft:air")),
        ("states", Tag::compound(Compound::new())),
        ("version", Tag::int(version(&p.version))),
    ]))];
    let mut ids = BTreeMap::new();
    let mut indices = vec![Tag::int(if include_air { 0 } else { -1 }); n];
    let mut block_data = Compound::new();
    let mut count = 0;
    for b in p.blocks.iter().filter(|b| model::inside(b.pos, lo, hi)) {
        if b.name == "minecraft:air" {
            continue;
        }
        let key = serde_json::to_string(&(&b.name, &b.states)).unwrap();
        let id = if let Some(i) = ids.get(&key) {
            *i
        } else {
            let i = palette.len() as i32;
            let mut states = Compound::new();
            for (k, v) in &b.states {
                states.insert(k.clone(), state_tag(v)?);
            }
            palette.push(Tag::compound(comp([
                ("name", Tag::string(b.name.clone())),
                ("states", Tag::compound(states)),
                ("version", Tag::int(version(&p.version))),
            ])));
            ids.insert(key, i);
            i
        };
        let rel: Pos = std::array::from_fn(|i| b.pos[i] - lo[i]);
        let index = ((rel[0] * size[1] + rel[1]) * size[2] + rel[2]) as usize;
        indices[index] = Tag::int(id);
        count += 1;
        if let Some(data) = &b.nbt {
            let mut data = data.clone();
            for (i, k) in ["x", "y", "z"].iter().enumerate() {
                data.insert((*k).into(), Tag::int(b.pos[i]));
            }
            block_data.insert(
                index.to_string(),
                Tag::compound(comp([("block_entity_data", Tag::compound(data))])),
            );
        }
    }
    let mut entities = vec![];
    if args["includeEntities"] == true {
        for e in &p.entities {
            if !(0..3).all(|i| e.pos[i] >= lo[i] as f64 && e.pos[i] < (hi[i] + 1) as f64) {
                continue;
            }
            let mut c = e.nbt.clone().unwrap_or_default();
            c.insert("identifier".into(), Tag::string(e.identifier.clone()));
            c.insert(
                "Pos".into(),
                Tag::list((0..3).map(|i| Tag::new("float", e.pos[i])).collect()),
            );
            entities.push(Tag::compound(c));
        }
    }
    let root = comp([
        ("format_version", Tag::int(1)),
        ("size", ints(size)),
        ("structure_world_origin", ints(lo)),
        (
            "structure",
            Tag::compound(comp([
                (
                    "block_indices",
                    Tag::list(vec![Tag::list(indices), Tag::list(vec![Tag::int(-1); n])]),
                ),
                ("entities", Tag::list(entities)),
                (
                    "palette",
                    Tag::compound(comp([(
                        "default",
                        Tag::compound(comp([
                            ("block_palette", Tag::list(palette)),
                            ("block_position_data", Tag::compound(block_data)),
                        ])),
                    )])),
                ),
            ])),
        ),
    ]);
    let bytes = nbt::encode(&root)?;
    Ok(
        json!({"base64":STANDARD.encode(&bytes),"size":size,"blockCount":count,"byteLength":bytes.len(),"origin":lo}),
    )
}
pub fn import(p: &mut Project, args: &Value) -> Result<Value, String> {
    if ["1.20.1", "1.21.1"].contains(&p.version.as_str()) {
        return Err("Java structures/worlds require the Java codec, not Bedrock NBT".into());
    }
    let b64 = args["base64"].as_str().ok_or("base64 required")?;
    if b64.len() > 128 * 1024 * 1024 {
        return Err("structure too large".into());
    }
    let bytes = STANDARD.decode(b64).map_err(|_| "invalid base64")?;
    let root = nbt::decode(&bytes)?;
    if require(&root, "format_version")?.as_int()? != 1 {
        return Err("unsupported structure format version".into());
    }
    let size = vec3(require(&root, "size")?)?;
    if size.iter().any(|x| *x <= 0) {
        return Err("invalid structure size".into());
    }
    let n = model::volume([0; 3], size.map(|x| x - 1))? as usize;
    let origin: Pos = if let Some(v) = args.get("origin") {
        serde_json::from_value(v.clone()).map_err(|_| "invalid origin")?
    } else {
        [0; 3]
    };
    model::pos(origin)?;
    model::add(origin, size.map(|x| x - 1))?;
    let saved_origin = vec3(require(&root, "structure_world_origin")?)?;
    let st = require(&root, "structure")?.as_compound()?;
    let layers = require(&st, "block_indices")?.as_list()?;
    if layers.len() != 2 {
        return Err("structure must contain two block-index layers".into());
    }
    let indices = layers[0].as_list()?;
    let secondary = layers[1].as_list()?;
    if indices.len() != n || secondary.len() != n {
        return Err("structure block index count mismatch".into());
    }
    if secondary.iter().any(|x| x.as_int().ok() != Some(-1)) {
        return Err("secondary block layer (e.g. waterlogging) is not yet supported; import rejected without data loss".into());
    }
    let palettes = require(&st, "palette")?.as_compound()?;
    let default = require(&palettes, "default")?.as_compound()?;
    let palette = require(&default, "block_palette")?.as_list()?;
    let mut decoded = vec![];
    for t in palette {
        let c = t.as_compound()?;
        let name = require(&c, "name")?.as_string()?;
        let mut states = BTreeMap::new();
        for (k, t) in require(&c, "states")?.as_compound()? {
            let v = match t.kind.as_str() {
                "byte" => {
                    let n = t.as_int()?;
                    if n != 0 && n != 1 {
                        return Err("boolean block state byte must be 0 or 1".into());
                    }
                    json!(n != 0)
                }
                "int" => json!(t.as_int()?),
                "string" => json!(t.as_string()?),
                _ => return Err("unsupported block state NBT type".into()),
            };
            states.insert(k, v);
        }
        decoded.push((name, states));
    }
    let data = default
        .get("block_position_data")
        .map(Tag::as_compound)
        .transpose()?
        .unwrap_or_default();
    let mut map: BTreeMap<Pos, Block> = p.blocks.iter().cloned().map(|b| (b.pos, b)).collect();
    let mut count = 0;
    for (i, t) in indices.iter().enumerate() {
        let id = t.as_int()?;
        if id == -1 {
            continue;
        }
        let (name, states) = decoded
            .get(usize::try_from(id).map_err(|_| "invalid palette index")?)
            .ok_or("palette index out of bounds")?;
        let rel = [
            i as i32 / (size[1] * size[2]),
            (i as i32 / size[2]) % size[1],
            i as i32 % size[2],
        ];
        let pos = model::add(origin, rel)?;
        let mut nbt = if let Some(t) = data.get(&i.to_string()) {
            t.as_compound()?
                .get("block_entity_data")
                .map(Tag::as_compound)
                .transpose()?
        } else {
            None
        };
        if let Some(c) = &mut nbt {
            for (j, k) in ["x", "y", "z"].iter().enumerate() {
                c.insert((*k).into(), Tag::int(pos[j]));
            }
        }
        if name == "minecraft:air" {
            map.remove(&pos);
        } else {
            let b = Block {
                pos,
                name: name.clone(),
                states: states.clone(),
                nbt,
            };
            model::block(&b)?;
            map.insert(pos, b);
        }
        count += 1;
    }
    let mut entity_count = 0;
    if args["includeEntities"] == true {
        for (i, t) in st
            .get("entities")
            .map(Tag::as_list)
            .transpose()?
            .unwrap_or_default()
            .iter()
            .enumerate()
        {
            let mut c = t.as_compound()?;
            let identifier = require(&c, "identifier")?.as_string()?;
            let a = require(&c, "Pos")?.as_list()?;
            if a.len() != 3 {
                return Err("invalid entity Pos".into());
            }
            let mut pos = [0.; 3];
            for k in 0..3 {
                pos[k] = a[k].value.as_f64().ok_or("invalid entity coordinate")?
                    - saved_origin[k] as f64
                    + origin[k] as f64;
            }
            c.remove("Pos");
            let e = Entity {
                id: format!("import-{}-{i}", p.entities.len()),
                identifier,
                pos,
                nbt: Some(c),
            };
            model::entity(&e)?;
            p.entities.push(e);
            entity_count += 1;
        }
    }
    if map.len() > model::MAX_BLOCKS {
        return Err("project exceeds block limit".into());
    }
    p.blocks = map.into_values().collect();
    Ok(json!({"importedBlocks":count,"importedEntities":entity_count,"size":size}))
}
pub fn level(p: &Project, args: &Value) -> Result<Value, String> {
    if ["1.20.1", "1.21.1"].contains(&p.version.as_str()) {
        return Err("Java structures/worlds require the Java codec, not Bedrock NBT".into());
    }
    let spawn: Pos = args
        .get("spawn")
        .map(|v| serde_json::from_value(v.clone()).map_err(|_| "invalid spawn"))
        .transpose()?
        .unwrap_or([0, 80, 0]);
    model::pos(spawn)?;
    let name = args["name"].as_str().unwrap_or(&p.name);
    let target = if p.version == "1.20.12.01" {
        vec![1, 20, 12, 1, 0]
    } else if p.version == "1.26.62.1" {
        vec![1, 26, 62, 1, 0]
    } else {
        vec![1, 26, 0, 2, 0]
    };
    let c = comp([
        ("LevelName", Tag::string(name)),
        ("StorageVersion", Tag::int(10)),
        (
            "NetworkVersion",
            Tag::int(if p.version == "1.20.12.01" {
                594
            } else if p.version == "1.26.62.1" {
                2225
            } else {
                924
            }),
        ),
        ("Generator", Tag::int(2)),
        (
            "FlatWorldLayers",
            Tag::string(
                r#"{"biome_id":1,"block_layers":[{"block_name":"minecraft:air","count":1}],"encoding_version":6,"structure_options":null,"world_version":"version.post_1_18"}"#,
            ),
        ),
        ("GameType", Tag::int(1)),
        ("Difficulty", Tag::int(0)),
        ("SpawnX", Tag::int(spawn[0])),
        ("SpawnY", Tag::int(spawn[1])),
        ("SpawnZ", Tag::int(spawn[2])),
        ("RandomSeed", Tag::new("long", "0")),
        ("Time", Tag::new("long", "0")),
        ("LastPlayed", Tag::new("long", "0")),
        ("commandsEnabled", Tag::byte(1)),
        ("commandblocksenabled", Tag::byte(1)),
        ("doDayLightCycle", Tag::byte(0)),
        ("dodaylightcycle", Tag::byte(0)),
        ("doMobSpawning", Tag::byte(0)),
        ("domobspawning", Tag::byte(0)),
        ("hasBeenLoadedInCreative", Tag::byte(1)),
        ("isFromWorldTemplate", Tag::byte(0)),
        ("isFromLockedTemplate", Tag::byte(0)),
        ("isSingleUseWorld", Tag::byte(0)),
        ("currentTick", Tag::new("long", "0")),
        (
            "MinimumCompatibleClientVersion",
            Tag::list(target.iter().copied().map(Tag::int).collect()),
        ),
        (
            "lastOpenedWithVersion",
            Tag::list(target.into_iter().map(Tag::int).collect()),
        ),
    ]);
    let data = nbt::encode(&c)?;
    let mut out = vec![];
    out.extend_from_slice(&10u32.to_le_bytes());
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(&data);
    Ok(json!({"base64":STANDARD.encode(&out),"byteLength":out.len()}))
}
