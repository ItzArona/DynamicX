use crate::{
    model::{self, Block, Entity, Pos, Project},
    nbt::{Compound, Tag},
    structure,
};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
type Blocks = BTreeMap<Pos, Block>;
fn arg<T: DeserializeOwned>(a: &Value, k: &str) -> Result<T, String> {
    serde_json::from_value(
        a.get(k)
            .ok_or_else(|| format!("missing argument: {k}"))?
            .clone(),
    )
    .map_err(|e| format!("invalid {k}: {e}"))
}
fn optional<T: DeserializeOwned>(a: &Value, k: &str, default: T) -> Result<T, String> {
    a.get(k).map(|_| arg(a, k)).unwrap_or(Ok(default))
}
fn coord(a: &Value, k: &str) -> Result<Pos, String> {
    model::pos(arg(a, k)?)
}
fn bounds(a: &Value) -> Result<(Pos, Pos), String> {
    model::region(coord(a, "from")?, coord(a, "to")?)
}
fn template(a: &Value, k: &str) -> Result<Block, String> {
    let mut v = a.get(k).ok_or_else(|| format!("missing {k}"))?.clone();
    let obj = v.as_object_mut().ok_or("block must be an object")?;
    obj.insert("pos".into(), json!([0, 0, 0]));
    let b: Block = serde_json::from_value(v).map_err(|e| format!("invalid block: {e}"))?;
    model::block(&b)?;

    Ok(b)
}
fn with_pos(mut b: Block, p: Pos) -> Block {
    b.pos = p;
    if let Some(c) = &mut b.nbt {
        for (i, k) in ["x", "y", "z"].iter().enumerate() {
            c.insert((*k).into(), Tag::int(p[i]));
        }
    }
    b
}
fn put(map: &mut Blocks, b: &Block, p: Pos) -> Result<(), String> {
    model::pos(p)?;
    if b.name == "minecraft:air" {
        map.remove(&p);
    } else {
        if map.len() >= model::MAX_BLOCKS && !map.contains_key(&p) {
            return Err("project exceeds 1,000,000 occupied blocks".into());
        }
        map.insert(p, with_pos(b.clone(), p));
    }
    Ok(())
}
fn each(lo: Pos, hi: Pos, mut f: impl FnMut(Pos) -> Result<(), String>) -> Result<(), String> {
    for x in lo[0]..=hi[0] {
        for y in lo[1]..=hi[1] {
            for z in lo[2]..=hi[2] {
                f([x, y, z])?
            }
        }
    }
    Ok(())
}
fn nbt_mut<'a>(map: &'a mut Blocks, a: &Value) -> Result<&'a mut Block, String> {
    let p = coord(a, "pos")?;
    map.get_mut(&p).ok_or_else(|| "no block at position".into())
}
fn ensure_kind(b: &Block, kinds: &[&str]) -> Result<(), String> {
    if kinds.iter().any(|k| b.name.contains(k)) {
        Ok(())
    } else {
        Err(format!("NBT preset is incompatible with {}", b.name))
    }
}
fn capped(n: i32, lo: i32, hi: i32, label: &str) -> Result<i32, String> {
    if n < lo || n > hi {
        Err(format!("{label} must be {lo}..{hi}"))
    } else {
        Ok(n)
    }
}
fn direction(v: Pos, degrees: i32, mirror: Option<usize>) -> Pos {
    let mut p = v;
    if let Some(i) = mirror {
        p[i] = -p[i]
    } else {
        for _ in 0..degrees / 90 {
            p = [-p[2], p[1], p[0]]
        }
    }
    p
}
fn rotate_states(b: &mut Block, degrees: i32, mirror: Option<usize>) {
    let cardinal = [
        ("north", [0, 0, -1]),
        ("east", [1, 0, 0]),
        ("south", [0, 0, 1]),
        ("west", [-1, 0, 0]),
        ("up", [0, 1, 0]),
        ("down", [0, -1, 0]),
    ];
    for k in [
        "minecraft:cardinal_direction",
        "cardinal_direction",
        "minecraft:facing_direction",
        "facing_direction",
        "facing",
    ] {
        if let Some(v) = b.states.get_mut(k) {
            if let Some(s) = v.as_str() {
                if let Some((_, p)) = cardinal.iter().find(|(s0, _)| *s0 == s) {
                    let d = direction(*p, degrees, mirror);
                    if let Some((s, _)) = cardinal.iter().find(|(_, p)| *p == d) {
                        *v = json!(s)
                    }
                }
            } else if let Some(n) = v.as_u64() {
                let dirs = [
                    [0, -1, 0],
                    [0, 1, 0],
                    [0, 0, -1],
                    [0, 0, 1],
                    [-1, 0, 0],
                    [1, 0, 0],
                ];
                if let Some(p) = dirs.get(n as usize) {
                    let d = direction(*p, degrees, mirror);
                    *v = json!(dirs.iter().position(|p| *p == d).unwrap());
                }
            }
        }
    }
    // Connection properties (fences, walls, wire) rotate as keys, not values.
    let connections: Vec<_> = ["north", "east", "south", "west"]
        .iter()
        .filter_map(|key| {
            b.states
                .remove(*key)
                .map(|value| ((*key).to_string(), value))
        })
        .collect();
    for (key, value) in connections {
        let dir = cardinal.iter().find(|(name, _)| *name == key).unwrap().1;
        let transformed = direction(dir, degrees, mirror);
        let name = cardinal
            .iter()
            .find(|(_, dir)| *dir == transformed)
            .unwrap()
            .0;
        b.states.insert(name.into(), value);
    }
    if let Some(value) = b.states.get_mut("rotation") {
        let number = value
            .as_str()
            .and_then(|s| s.parse::<i64>().ok())
            .or_else(|| value.as_i64());
        if let Some(n) = number {
            let transformed = match mirror {
                Some(0) => (16 - n).rem_euclid(16),
                Some(2) => (8 - n).rem_euclid(16),
                _ => (n + (degrees / 90 * 4) as i64).rem_euclid(16),
            };
            *value = if value.is_string() {
                json!(transformed.to_string())
            } else {
                json!(transformed)
            };
        }
    }
    if mirror.is_some_and(|axis| axis != 1) {
        for key in ["hinge", "shape", "type"] {
            if let Some(value) = b.states.get_mut(key) {
                if let Some(text) = value.as_str() {
                    let swapped = match text {
                        "left" => Some("right"),
                        "right" => Some("left"),
                        "inner_left" => Some("inner_right"),
                        "inner_right" => Some("inner_left"),
                        "outer_left" => Some("outer_right"),
                        "outer_right" => Some("outer_left"),
                        _ => None,
                    };
                    if let Some(text) = swapped {
                        *value = json!(text);
                    }
                }
            }
        }
    }
    if mirror == Some(1) {
        for key in ["half", "type"] {
            if let Some(value) = b.states.get_mut(key) {
                let swapped = match value.as_str() {
                    Some("top") => Some("bottom"),
                    Some("bottom") => Some("top"),
                    Some("upper") => Some("lower"),
                    Some("lower") => Some("upper"),
                    _ => None,
                };
                if let Some(text) = swapped {
                    *value = json!(text);
                }
            }
        }
    }
    // Legacy horizontal direction: south, west, north, east. Stairs use east, west, south, north.
    for (k, dirs) in [
        ("direction", [[0, 0, 1], [-1, 0, 0], [0, 0, -1], [1, 0, 0]]),
        (
            "weirdo_direction",
            [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]],
        ),
    ] {
        if let Some(v) = b.states.get_mut(k) {
            if let Some(n) = v.as_u64() {
                if let Some(p) = dirs.get(n as usize) {
                    let d = direction(*p, degrees, mirror);
                    if let Some(i) = dirs.iter().position(|p| *p == d) {
                        *v = json!(i)
                    }
                }
            }
        }
    }
    for k in ["pillar_axis", "axis"] {
        if let Some(v) = b.states.get_mut(k) {
            if degrees % 180 == 90 {
                if v == "x" {
                    *v = json!("z")
                } else if v == "z" {
                    *v = json!("x")
                }
            }
        }
    }
    if let Some(v) = b.states.get_mut("ground_sign_direction") {
        if let Some(n) = v.as_i64() {
            let n = match mirror {
                Some(0) => (16 - n) % 16,
                Some(2) => (8 - n).rem_euclid(16),
                _ => (n + (degrees / 90 * 4) as i64) % 16,
            };
            *v = json!(n)
        }
    }
    if mirror == Some(1) {
        for k in ["upside_down_bit", "top_slot_bit", "upper_block_bit"] {
            if let Some(v) = b.states.get_mut(k) {
                if let Some(b) = v.as_bool() {
                    *v = json!(!b)
                } else if let Some(n) = v.as_i64() {
                    *v = json!(1 - n)
                }
            }
        }
        if let Some(v) = b.states.get_mut("minecraft:vertical_half") {
            if v == "top" {
                *v = json!("bottom")
            } else if v == "bottom" {
                *v = json!("top")
            }
        }
    }
}
fn stats(p: &Project) -> Value {
    let mut materials = BTreeMap::new();
    for b in &p.blocks {
        *materials.entry(&b.name).or_insert(0usize) += 1;
    }
    json!({"blockCount":p.blocks.len(),"entityCount":p.entities.len(),"bounds":model::bounds(p.blocks.iter()).map(|(min,max)|json!({"min":min,"max":max})),"materials":materials.into_iter().map(|(name,count)|json!({"name":name,"count":count})).collect::<Vec<_>>()})
}
pub fn run(op: &str, p: &mut Project, a: &Value) -> Result<(Value, bool), String> {
    if op == "project_validate" {
        let mut issues = vec![];
        if let Err(e) = model::project(p) {
            issues.push(e)
        }
        return Ok((
            json!({"valid":issues.is_empty(),"issues":issues,"validationScope":"structural; exact block-state validity requires the target runtime registry","statistics":stats(p)}),
            false,
        ));
    }
    model::project(p)?;
    if op == "project_batch" {
        let operations = a["operations"]
            .as_array()
            .ok_or("operations must be an array")?;
        if operations.is_empty() || operations.len() > 32 {
            return Err("batch requires 1..32 operations".into());
        }
        let mut results = Vec::new();
        for operation in operations {
            let name = operation["op"].as_str().ok_or("batch op required")?;
            if ![
                "block_set",
                "block_fill",
                "block_replace",
                "region_clear",
                "region_copy",
                "region_stack",
            ]
            .contains(&name)
            {
                return Err("unsupported batch operation".into());
            }
            results.push(run(name, p, &operation["args"])?.0);
        }
        return Ok((
            json!({"operations": results, "blockCount":p.blocks.len()}),
            true,
        ));
    }
    match op {
        "project_stats" => return Ok((stats(p), false)),
        "entity_list" => return Ok((json!({"entities":p.entities}), false)),
        "export_structure" => return Ok((structure::export(p, a)?, false)),
        "export_level" => return Ok((structure::level(p, a)?, false)),
        "import_structure" => {
            let result = structure::import(p, a)?;
            model::project(p)?;
            return Ok((result, true));
        }
        "entity_add" => {
            let e: Entity = arg(a, "entity")?;
            model::entity(&e)?;
            if p.entities.iter().any(|x| x.id == e.id) {
                return Err("entity ID already exists".into());
            }
            if p.entities.len() >= 10000 {
                return Err("entity limit reached".into());
            }
            p.entities.push(e.clone());
            return Ok((json!({"entity":e}), true));
        }
        "entity_update" => {
            let id: String = arg(a, "id")?;
            let e = p
                .entities
                .iter_mut()
                .find(|x| x.id == id)
                .ok_or("entity not found")?;
            if a.get("pos").is_some() {
                e.pos = arg(a, "pos")?
            }
            if a.get("identifier").is_some() {
                e.identifier = arg(a, "identifier")?
            }
            if a.get("nbt").is_some() {
                e.nbt = Some(arg(a, "nbt")?)
            }
            model::entity(e)?;
            return Ok((json!({"entity":e}), true));
        }
        "entity_remove" => {
            let id: String = arg(a, "id")?;
            let before = p.entities.len();
            p.entities.retain(|e| e.id != id);
            return Ok((json!({"removed":before-p.entities.len()}), true));
        }
        _ => {}
    }
    let mut map: Blocks = p.blocks.iter().cloned().map(|b| (b.pos, b)).collect();
    let original = map.clone();
    let mut result = None;
    match op {
        "block_get" => return Ok((json!({"block":map.get(&coord(a,"pos")?)}), false)),
        "nbt_get" => {
            return Ok((
                json!({"nbt":map.get(&coord(a,"pos")?).and_then(|b|b.nbt.as_ref())}),
                false,
            ))
        }
        "block_set" => {
            let b = template(a, "block")?;
            put(&mut map, &b, coord(a, "pos")?)?;
        }
        "block_batch" => {
            let blocks: Vec<Block> = arg(a, "blocks")?;
            if blocks.len() > model::MAX_BLOCKS {
                return Err("batch too large".into());
            }
            for b in blocks {
                model::block(&b)?;

                put(&mut map, &b, b.pos)?
            }
        }
        "block_remove" => {
            map.remove(&coord(a, "pos")?);
        }
        "block_states" => {
            let states = arg(a, "states")?;
            model::states(&states)?;
            let b = nbt_mut(&mut map, a)?;
            b.states.extend(states);
        }
        "block_fill" | "shape_box" => {
            let (lo, hi) = bounds(a)?;
            let b = template(a, "block")?;
            let hollow = optional(a, "hollow", false)?;
            each(lo, hi, |pos| {
                if !hollow || (0..3).any(|i| pos[i] == lo[i] || pos[i] == hi[i]) {
                    put(&mut map, &b, pos)?
                }
                Ok(())
            })?
        }
        "block_replace" => {
            let (lo, hi) = bounds(a)?;
            let find: String = arg(a, "match")?;
            let b = template(a, "block")?;
            if find == "minecraft:air" {
                each(lo, hi, |pos| {
                    if !map.contains_key(&pos) {
                        put(&mut map, &b, pos)?
                    }
                    Ok(())
                })?
            } else {
                let hits: Vec<_> = map
                    .values()
                    .filter(|v| model::inside(v.pos, lo, hi) && v.name == find)
                    .map(|b| b.pos)
                    .collect();
                for pos in hits {
                    put(&mut map, &b, pos)?
                }
            }
        }
        "region_clear" => {
            let (lo, hi) = bounds(a)?;
            map.retain(|pos, _| !model::inside(*pos, lo, hi));
        }
        "region_copy" | "region_move" | "region_stack" => {
            let (lo, hi) = bounds(a)?;
            let offset = coord(a, "offset")?;
            let count = if op == "region_stack" {
                capped(arg(a, "count")?, 1, 1024, "count")?
            } else {
                1
            };
            if model::volume(lo, hi)? * count as i64 > model::MAX_VOLUME {
                return Err("stack exceeds operation cell limit".into());
            }
            let source: Vec<_> = map
                .values()
                .filter(|b| model::inside(b.pos, lo, hi))
                .cloned()
                .collect();
            if op == "region_move" {
                map.retain(|pos, _| !model::inside(*pos, lo, hi));
            }
            for n in 1..=count {
                let mut shift = [0; 3];
                for i in 0..3 {
                    shift[i] = offset[i].checked_mul(n).ok_or("offset overflow")?
                }
                model::add(lo, shift)?;
                model::add(hi, shift)?;
                if optional(a, "includeAir", false)? {
                    let l = model::add(lo, shift)?;
                    let h = model::add(hi, shift)?;
                    map.retain(|pos, _| !model::inside(*pos, l, h));
                }
                for b in &source {
                    put(&mut map, b, model::add(b.pos, shift)?)?
                }
            }
        }
        "region_rotate" | "region_mirror" => {
            let (lo, hi) = bounds(a)?;
            let degrees = if op == "region_rotate" {
                let d = arg(a, "degrees")?;
                if ![90, 180, 270].contains(&d) {
                    return Err("degrees must be 90,180,270".into());
                }
                d
            } else {
                0
            };
            let mirror = if op == "region_mirror" {
                Some(match arg::<String>(a, "axis")?.as_str() {
                    "x" => 0,
                    "y" => 1,
                    "z" => 2,
                    _ => return Err("invalid mirror axis".into()),
                })
            } else {
                None
            };
            let source: Vec<_> = map
                .values()
                .filter(|b| model::inside(b.pos, lo, hi))
                .cloned()
                .collect();
            map.retain(|pos, _| !model::inside(*pos, lo, hi));
            for mut b in source {
                let mut rel: Pos = std::array::from_fn(|i| b.pos[i] - lo[i]);
                let mut dims: Pos = std::array::from_fn(|i| hi[i] - lo[i]);
                if let Some(i) = mirror {
                    rel[i] = dims[i] - rel[i]
                } else {
                    for _ in 0..degrees / 90 {
                        rel = [dims[2] - rel[2], rel[1], rel[0]];
                        dims.swap(0, 2)
                    }
                }
                rotate_states(&mut b, degrees, mirror);
                let target = model::add(lo, rel)?;
                put(&mut map, &b, target)?
            }
        }
        "shape_sphere" => {
            let center = coord(a, "center")?;
            let r: f64 = arg(a, "radius")?;
            if !r.is_finite() || !(0.0..=150.).contains(&r) {
                return Err("radius must be 0..150".into());
            }
            let extent = r.ceil() as i32;
            let lo = model::add(center, [-extent; 3])?;
            let hi = model::add(center, [extent; 3])?;
            model::volume(lo, hi)?;
            let hollow = optional(a, "hollow", false)?;
            let b = template(a, "block")?;
            each(lo, hi, |pos| {
                let d = (0..3)
                    .map(|i| (pos[i] - center[i]) as f64)
                    .map(|x| x * x)
                    .sum::<f64>();
                if d <= r * r && (!hollow || r < 1. || d > (r - 1.).max(0.).powi(2)) {
                    put(&mut map, &b, pos)?
                }
                Ok(())
            })?
        }
        "shape_cylinder" => {
            let center = coord(a, "center")?;
            let r: f64 = arg(a, "radius")?;
            if !r.is_finite() || !(0.0..=1000.).contains(&r) {
                return Err("radius must be 0..1000".into());
            }
            let height = capped(arg(a, "height")?, 1, 4000000, "height")?;
            let axis = match optional::<String>(a, "axis", "y".into())?.as_str() {
                "x" => 0,
                "y" => 1,
                "z" => 2,
                _ => return Err("invalid axis".into()),
            };
            let axes: Vec<_> = (0..3).filter(|i| *i != axis).collect();
            let e = r.ceil() as i32;
            let mut lo = center;
            let mut hi = center;
            for &i in &axes {
                lo[i] -= e;
                hi[i] += e
            }
            hi[axis] += height - 1;
            model::region(lo, hi)?;
            let b = template(a, "block")?;
            let hollow = optional(a, "hollow", false)?;
            each(lo, hi, |pos| {
                let d = axes
                    .iter()
                    .map(|&i| ((pos[i] - center[i]) as f64).powi(2))
                    .sum::<f64>();
                if d <= r * r && (!hollow || r < 1. || d > (r - 1.).max(0.).powi(2)) {
                    put(&mut map, &b, pos)?
                }
                Ok(())
            })?
        }
        "shape_line" => {
            let from = coord(a, "from")?;
            let to = coord(a, "to")?;
            let steps = (0..3).map(|i| (to[i] - from[i]).abs()).max().unwrap();
            if steps as i64 > model::MAX_VOLUME {
                return Err("line too long".into());
            }
            let b = template(a, "block")?;
            for s in 0..=steps {
                let pos = std::array::from_fn(|i| {
                    if steps == 0 {
                        from[i]
                    } else {
                        (from[i] as f64 + (to[i] - from[i]) as f64 * s as f64 / steps as f64)
                            .round() as i32
                    }
                });
                put(&mut map, &b, pos)?
            }
        }
        "shape_arch" => {
            let origin = coord(a, "origin")?;
            let w = capped(arg(a, "width")?, 3, 10000, "width")?;
            let h = capped(arg(a, "height")?, 2, 10000, "height")?;
            let d = capped(arg(a, "depth")?, 1, 10000, "depth")?;
            let hi = model::add(origin, [w - 1, h - 1, d - 1])?;
            model::volume(origin, hi)?;
            let b = template(a, "block")?;
            let half = (w - 1) as f64 / 2.;
            for x in 0..w {
                let t = (x as f64 - half) / half;
                let top = ((1. - t * t).max(0.).sqrt() * (h - 1) as f64).round() as i32;
                for z in 0..d {
                    put(&mut map, &b, model::add(origin, [x, top, z])?)?;
                    if x == 0 || x == w - 1 {
                        for y in 0..=top {
                            put(&mut map, &b, model::add(origin, [x, y, z])?)?
                        }
                    }
                }
            }
        }
        "terrain_heightmap" => {
            let origin = coord(a, "origin")?;
            let heights: Vec<Vec<i32>> = arg(a, "heights")?;
            if heights.is_empty()
                || heights.len() > 4096
                || heights[0].is_empty()
                || heights[0].len() > 4096
            {
                return Err("heightmap must be 1..4096 rows and columns".into());
            }
            let w = heights[0].len();
            if heights
                .iter()
                .any(|r| r.len() != w || r.iter().any(|h| *h < 0 || *h > 4096))
            {
                return Err("heightmap must be rectangular with heights 0..4096".into());
            }
            let cells: usize = heights.iter().flatten().map(|h| *h as usize).sum();
            if cells > model::MAX_VOLUME as usize {
                return Err("heightmap exceeds cell limit".into());
            }
            let b = template(a, "block")?;
            let surface = if a.get("surface").is_some() {
                template(a, "surface")?
            } else {
                b.clone()
            };
            for (z, row) in heights.iter().enumerate() {
                for (x, &h) in row.iter().enumerate() {
                    for y in 0..h {
                        put(
                            &mut map,
                            if y == h - 1 { &surface } else { &b },
                            model::add(origin, [x as i32, y, z as i32])?,
                        )?
                    }
                }
            }
        }
        "terrain_noise" => {
            let (lo, hi) = bounds(a)?;
            let seed: i64 = optional(a, "seed", 0)?;
            let scale: f64 = optional(a, "scale", 16.)?;
            let amp: f64 = optional(a, "amplitude", 8.)?;
            let base: f64 = optional(a, "baseHeight", lo[1] as f64)?;
            if !scale.is_finite()
                || scale < 0.01
                || !amp.is_finite()
                || amp < 0.
                || !base.is_finite()
            {
                return Err("invalid terrain parameters".into());
            }
            let b = template(a, "block")?;
            let surface = if a.get("surface").is_some() {
                template(a, "surface")?
            } else {
                b.clone()
            };
            for x in lo[0]..=hi[0] {
                for z in lo[2]..=hi[2] {
                    let n = noise(x as f64 / scale, z as f64 / scale, seed);
                    let h = (base + n * amp)
                        .round()
                        .clamp((lo[1] - 1) as f64, hi[1] as f64) as i32;
                    for y in lo[1]..=h {
                        put(&mut map, if y == h { &surface } else { &b }, [x, y, z])?
                    }
                }
            }
        }
        "nbt_set" => {
            let nbt: Compound = arg(a, "nbt")?;
            crate::nbt::validate(&nbt)?;
            let b = nbt_mut(&mut map, a)?;
            b.nbt = Some(nbt);
            *b = with_pos(b.clone(), b.pos);
        }
        "nbt_sign" => {
            let lines: Vec<String> = arg(a, "text")?;
            let back: Vec<String> = optional(a, "backText", vec![])?;
            if lines.len() > 4
                || back.len() > 4
                || lines.iter().chain(back.iter()).any(|s| s.len() > 1024)
            {
                return Err("sign requires at most four lines, each <=1024 UTF-8 bytes".into());
            }
            let b = nbt_mut(&mut map, a)?;
            ensure_kind(b, &["sign"])?;
            let c = b.nbt.get_or_insert_default();
            c.insert(
                "id".into(),
                Tag::string(if b.name.contains("hanging") {
                    "HangingSign"
                } else {
                    "Sign"
                }),
            );
            for (k, lines) in [("FrontText", lines), ("BackText", back)] {
                let text = BTreeMap::from([
                    ("Text".into(), Tag::string(lines.join("\n"))),
                    ("SignTextColor".into(), Tag::int(-16777216)),
                    ("IgnoreLighting".into(), Tag::byte(0)),
                    ("PersistFormatting".into(), Tag::byte(1)),
                ]);
                c.insert(k.into(), Tag::compound(text));
            }
            c.insert("IsWaxed".into(), Tag::byte(0));
            *b = with_pos(b.clone(), b.pos);
        }
        "nbt_banner" => {
            let base = capped(arg(a, "base")?, 0, 15, "base")?;
            let patterns: Vec<Value> = arg(a, "patterns")?;
            if patterns.len() > 20 {
                return Err("at most 20 banner patterns".into());
            }
            let mut tags = vec![];
            for pat in patterns {
                let color = capped(arg(&pat, "color")?, 0, 15, "pattern color")?;
                let pattern: String = arg(&pat, "pattern")?;
                if pattern.is_empty() || pattern.len() > 64 {
                    return Err("invalid banner pattern".into());
                }
                tags.push(Tag::compound(BTreeMap::from([
                    ("Pattern".into(), Tag::string(pattern)),
                    ("Color".into(), Tag::int(color)),
                ])))
            }
            let b = nbt_mut(&mut map, a)?;
            ensure_kind(b, &["banner"])?;
            let c = b.nbt.get_or_insert_default();
            c.insert("id".into(), Tag::string("Banner"));
            c.insert("Base".into(), Tag::int(base));
            c.insert("Patterns".into(), Tag::list(tags));
            c.insert("Type".into(), Tag::int(0));
            *b = with_pos(b.clone(), b.pos);
        }
        "nbt_container" => {
            let items: Vec<Value> = arg(a, "items")?;
            if items.len() > 54 {
                return Err("at most 54 items".into());
            }
            let mut tags = vec![];
            let mut seen = BTreeSet::new();
            for item in items {
                let slot = capped(arg(&item, "slot")?, 0, 53, "slot")?;
                if !seen.insert(slot) {
                    return Err("duplicate inventory slot".into());
                }
                let count = capped(arg(&item, "count")?, 1, 64, "count")?;
                let name: String = arg(&item, "name")?;
                if !model::valid_identifier(&name) {
                    return Err("invalid item name".into());
                }
                let damage = capped(optional(&item, "damage", 0)?, 0, 32767, "damage")?;
                let mut c = BTreeMap::from([
                    ("Slot".into(), Tag::byte(slot as i8)),
                    ("Name".into(), Tag::string(name)),
                    ("Count".into(), Tag::byte(count as i8)),
                    ("Damage".into(), Tag::new("short", damage)),
                    ("WasPickedUp".into(), Tag::byte(0)),
                ]);
                if item.get("tag").is_some() {
                    let tag: Compound = arg(&item, "tag")?;
                    crate::nbt::validate(&tag)?;
                    c.insert("tag".into(), Tag::compound(tag));
                }
                tags.push(Tag::compound(c));
            }
            let b = nbt_mut(&mut map, a)?;
            ensure_kind(
                b,
                &[
                    "chest",
                    "barrel",
                    "hopper",
                    "dispenser",
                    "dropper",
                    "shulker",
                    "furnace",
                    "smoker",
                    "brewing",
                ],
            )?;
            let (id, slots) = if b.name.contains("hopper") {
                ("Hopper", 5)
            } else if b.name.contains("dispenser") {
                ("Dispenser", 9)
            } else if b.name.contains("dropper") {
                ("Dropper", 9)
            } else if b.name.contains("shulker") {
                ("ShulkerBox", 27)
            } else if b.name.contains("barrel") {
                ("Barrel", 27)
            } else if b.name.contains("brewing") {
                ("BrewingStand", 5)
            } else if b.name.contains("furnace") || b.name.contains("smoker") {
                ("Furnace", 3)
            } else {
                ("Chest", 27)
            };
            if seen.iter().any(|s| *s >= slots) {
                return Err(format!("container has only {slots} slots"));
            }
            let c = b.nbt.get_or_insert_default();
            c.insert("id".into(), Tag::string(id));
            c.insert("Items".into(), Tag::list(tags));
            *b = with_pos(b.clone(), b.pos);
        }
        _ => return Err(format!("unknown operation: {op}")),
    }
    let changed = map
        .iter()
        .filter(|(pos, b)| original.get(*pos) != Some(*b))
        .count()
        + original
            .keys()
            .filter(|pos| !map.contains_key(*pos))
            .count();
    p.blocks = map.into_values().collect();
    model::project(p)?;
    if result.is_none() {
        result = Some(json!({"changedBlocks":changed,"blockCount":p.blocks.len()}))
    }
    Ok((result.unwrap(), true))
}
fn noise(x: f64, z: f64, seed: i64) -> f64 {
    fn hash(x: i64, z: i64, s: i64) -> f64 {
        let mut n = (x as u64).wrapping_mul(0x9E3779B185EBCA87)
            ^ (z as u64).wrapping_mul(0xC2B2AE3D27D4EB4F)
            ^ s as u64;
        n ^= n >> 30;
        n = n.wrapping_mul(0xBF58476D1CE4E5B9);
        n ^= n >> 27;
        n = n.wrapping_mul(0x94D049BB133111EB);
        n ^= n >> 31;
        (n >> 11) as f64 / (1u64 << 53) as f64 * 2. - 1.
    }
    let ix = x.floor() as i64;
    let iz = z.floor() as i64;
    let u = x - x.floor();
    let v = z - z.floor();
    let u = u * u * (3. - 2. * u);
    let v = v * v * (3. - 2. * v);
    let a = hash(ix, iz, seed) * (1. - u) + hash(ix + 1, iz, seed) * u;
    let b = hash(ix, iz + 1, seed) * (1. - u) + hash(ix + 1, iz + 1, seed) * u;
    a * (1. - v) + b * v
}
