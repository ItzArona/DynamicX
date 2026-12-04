//! Independent compatibility check for the TypeScript .mcworld LevelDB writer.
//! Run against a disposable extracted copy: LevelDB recovery can rewrite its files.
//! cargo run -p dynamicx-engine --example verify_leveldb -- .dynamicx/verify-world/db
use rusty_leveldb::{LdbIterator, Options, DB};
use std::{collections::BTreeSet, env, process};
fn verify() -> Result<(), String> {
    let path = env::args()
        .nth(1)
        .ok_or("usage: verify_leveldb <extracted-world/db> [expected-records]")?;
    let expected = env::args()
        .nth(2)
        .map(|v| v.parse::<usize>().map_err(|e| e.to_string()))
        .transpose()?;
    let options = Options {
        create_if_missing: false,
        paranoid_checks: true,
        ..Default::default()
    };
    let mut db =
        DB::open(&path, options).map_err(|e| format!("external LevelDB open failed: {e}"))?;
    let mut iter = db.new_iter().map_err(|e| e.to_string())?;
    let mut records = 0;
    let mut sections = 0;
    let mut chunks = BTreeSet::new();
    let mut block_entities = 0;
    while let Some((key, value)) = iter.next() {
        records += 1;
        if key.len() == 10 && key[8] == 0x2f {
            sections += 1;
            chunks.insert(key[..8].to_vec());
            if value.len() < 4 || value[0] != 9 || value[1] != 1 || value[2] != key[9] {
                return Err("invalid v9 subchunk header".into());
            }
            let bits = value[3] >> 1;
            if ![1, 2, 3, 4, 5, 6, 8, 16].contains(&bits) || value[3] & 1 != 0 {
                return Err("invalid disk block palette encoding".into());
            }
            let words = 4096usize.div_ceil(32 / bits as usize);
            let palette_offset = 4 + words * 4;
            if value.len() < palette_offset + 7 {
                return Err("truncated palette".into());
            }
            let count = i32::from_le_bytes(
                value[palette_offset..palette_offset + 4]
                    .try_into()
                    .unwrap(),
            );
            if count < 1 || count as u32 > 1u32 << bits {
                return Err("invalid palette size".into());
            }
            if value[palette_offset + 4] != 10 {
                return Err("block palette missing compound NBT root".into());
            }
        }
        if key.len() == 9 && key[8] == 0x31 {
            block_entities += 1;
            if value.first() != Some(&10) {
                return Err("invalid block-entity NBT".into());
            }
        }
    }
    if records == 0 || sections == 0 {
        return Err("no world subchunks recovered".into());
    }
    if let Some(expected) = expected {
        if records != expected {
            return Err(format!("expected {expected} records, recovered {records}"));
        }
    }
    println!(
        "{}",
        serde_json::json!({"verified":true,"reader":"rusty-leveldb 4.0.2","records":records,"chunks":chunks.len(),"subchunks":sections,"blockEntityRecords":block_entities})
    );
    Ok(())
}
fn main() {
    if let Err(error) = verify() {
        eprintln!("{error}");
        process::exit(1);
    }
}
