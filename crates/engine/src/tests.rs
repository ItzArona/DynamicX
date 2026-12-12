use super::*;
use crate::model::{Block, Project};
use crate::nbt::{Compound, Tag};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::BTreeMap;
fn project() -> Project {
    serde_json::from_value(json!({"id":"test","name":"Test 建筑","version":"1.20.12.01","createdAt":"","updatedAt":"","blocks":[],"entities":[],"metadata":{}})).unwrap()
}
fn op(p: &mut Project, name: &str, args: Value) -> Value {
    ops::run(name, p, &args).unwrap().0
}
#[test]
fn fill_replace_and_bound_limits() {
    let mut p = project();
    op(
        &mut p,
        "block_fill",
        json!({"from":[0,0,0],"to":[2,2,2],"hollow":true,"block":{"name":"minecraft:stone"}}),
    );
    assert_eq!(p.blocks.len(), 26);
    op(
        &mut p,
        "block_replace",
        json!({"from":[0,0,0],"to":[2,2,2],"match":"minecraft:air","block":{"name":"minecraft:glass"}}),
    );
    assert_eq!(p.blocks.len(), 27);
    assert!(ops::run(
        "block_fill",
        &mut p,
        &json!({"from":[0,0,0],"to":[999,999,999],"block":{"name":"minecraft:stone"}})
    )
    .is_err());
}
#[test]
fn rotation_and_mirror_transform_states_and_nbt() {
    let mut p = project();
    op(
        &mut p,
        "block_set",
        json!({"pos":[2,0,0],"block":{"name":"minecraft:command_block","states":{"facing_direction":5},"nbt":{"id":{"type":"string","value":"CommandBlock"}}}}),
    );
    op(
        &mut p,
        "region_rotate",
        json!({"from":[0,0,0],"to":[2,0,1],"degrees":90}),
    );
    let b = &p.blocks[0];
    assert_eq!(b.pos, [1, 0, 2]);
    assert_eq!(b.states["facing_direction"], 3);
    assert_eq!(b.nbt.as_ref().unwrap()["z"].value, 2);
    op(
        &mut p,
        "region_mirror",
        json!({"from":[0,0,0],"to":[1,0,2],"axis":"z"}),
    );
    assert_eq!(p.blocks[0].pos, [1, 0, 0]);
    assert_eq!(p.blocks[0].states["facing_direction"], 2);
}
#[test]
fn overlapping_copy_uses_snapshot() {
    let mut p = project();
    for x in 0..2 {
        op(
            &mut p,
            "block_set",
            json!({"pos":[x,0,0],"block":{"name":(if x==0{"minecraft:stone"}else{"minecraft:dirt"})}}),
        );
    }
    op(
        &mut p,
        "region_copy",
        json!({"from":[0,0,0],"to":[1,0,0],"offset":[1,0,0]}),
    );
    assert_eq!(
        p.blocks.iter().find(|b| b.pos == [2, 0, 0]).unwrap().name,
        "minecraft:dirt"
    );
    assert_eq!(
        p.blocks.iter().find(|b| b.pos == [1, 0, 0]).unwrap().name,
        "minecraft:stone"
    );
}
#[test]
fn structure_roundtrip_and_xyz_order() {
    let mut p = project();
    let blocks = vec![
        Block {
            pos: [-1, 4, 7],
            name: "minecraft:stone".into(),
            states: BTreeMap::new(),
            nbt: None,
        },
        Block {
            pos: [0, 5, 9],
            name: "minecraft:chest".into(),
            states: BTreeMap::from([("facing_direction".into(), json!(2))]),
            nbt: Some(Compound::from([
                ("id".into(), Tag::string("Chest")),
                ("Items".into(), Tag::list(vec![])),
            ])),
        },
    ];
    p.blocks = blocks;
    let export = op(&mut p, "export_structure", json!({}));
    assert_eq!(export["size"], json!([2, 2, 3]));
    let raw = STANDARD.decode(export["base64"].as_str().unwrap()).unwrap();
    assert_eq!(&raw[..3], &[10, 0, 0]);
    let c = nbt::decode(&raw).unwrap();
    let s = c["structure"].as_compound().unwrap();
    let l = s["block_indices"].as_list().unwrap();
    let idx = l[0].as_list().unwrap();
    assert_eq!(idx.len(), 12);
    assert_eq!(idx[0].value, 1);
    assert_eq!(idx[11].value, 2);
    assert_eq!(idx[1].value, 0);
    let mut dest = project();
    op(
        &mut dest,
        "import_structure",
        json!({"base64":export["base64"],"origin":[10,20,30]}),
    );
    assert_eq!(dest.blocks[0].pos, [10, 20, 30]);
    assert_eq!(dest.blocks[1].pos, [11, 21, 32]);
    assert_eq!(dest.blocks[1].nbt.as_ref().unwrap()["z"].value, 32);
}
#[test]
fn entity_operations_rely_on_prompt_consent_without_a_technical_gate() {
    let mut p = project();
    op(
        &mut p,
        "entity_add",
        json!({"entity":{"id":"pig","identifier":"minecraft:pig","pos":[0.,0.,0.]}}),
    );
    op(
        &mut p,
        "entity_update",
        json!({"id":"pig","pos":[0.5,0.,0.5]}),
    );
    op(
        &mut p,
        "block_set",
        json!({"pos":[0,0,0],"block":{"name":"minecraft:mob_spawner","nbt":{"SpawnData":{"type":"compound","value":{}}}}}),
    );
    let included = op(&mut p, "export_structure", json!({"includeEntities":true}));
    let mut dest = project();
    op(
        &mut dest,
        "import_structure",
        json!({"base64":included["base64"],"includeEntities":true}),
    );
    assert_eq!(dest.entities.len(), 1);
    let omitted = op(&mut p, "export_structure", json!({}));
    let root = nbt::decode(
        &STANDARD
            .decode(omitted["base64"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    assert!(root["structure"].as_compound().unwrap()["entities"]
        .as_list()
        .unwrap()
        .is_empty());
    let response = handle(json!({"op":"entity_remove","project":p,"args":{"id":"pig"}}));
    assert_eq!(response["ok"], true);
    assert!(response["result"]["entityWarning"]
        .as_str()
        .unwrap()
        .contains("user authorization"));
    assert_eq!(response["project"]["entities"].as_array().unwrap().len(), 0);
}
#[test]
fn failure_response_is_atomic() {
    let mut p = project();
    op(
        &mut p,
        "block_set",
        json!({"pos":[0,0,0],"block":{"name":"minecraft:chest"}}),
    );
    let original = serde_json::to_value(&p).unwrap();
    let response = handle(
        json!({"id":"bad","op":"nbt_container","project":p,"args":{"pos":[0,0,0],"items":[{"slot":30,"name":"minecraft:diamond","count":1}]}}),
    );
    assert_eq!(response["ok"], false);
    assert!(response.get("project").is_none());
    assert_eq!(original["blocks"][0]["name"], "minecraft:chest");
}
#[test]
fn level_header_matches_payload() {
    let mut p = project();
    let result = op(&mut p, "export_level", json!({"spawn":[0,90,0]}));
    let data = STANDARD.decode(result["base64"].as_str().unwrap()).unwrap();
    assert_eq!(
        u32::from_le_bytes(data[4..8].try_into().unwrap()) as usize,
        data.len() - 8
    );
    let tags = nbt::decode(&data[8..]).unwrap();
    assert_eq!(tags["SpawnY"].value, 90);
    assert_eq!(tags["LevelName"].value, "Test 建筑");
}

#[test]
fn bedrock_level_metadata_preserves_each_supported_target() {
    for (version, release, network) in [
        ("1.26.62.1", [1, 26, 62, 1, 0], 2225),
        ("1.26.60.6", [1, 26, 60, 6, 0], 2225),
        ("1.26.0.2", [1, 26, 0, 2, 0], 924),
        ("1.20.12.01", [1, 20, 12, 1, 0], 594),
    ] {
        let mut p = project();
        p.version = version.into();
        assert!(model::project(&p).is_ok(), "{version}");
        let result = op(&mut p, "export_level", json!({}));
        let bytes = STANDARD.decode(result["base64"].as_str().unwrap()).unwrap();
        let tags = nbt::decode(&bytes[8..]).unwrap();
        assert_eq!(tags["NetworkVersion"].value, network, "{version}");
        for key in ["MinimumCompatibleClientVersion", "lastOpenedWithVersion"] {
            let actual: Vec<i64> = tags[key]
                .as_list()
                .unwrap()
                .iter()
                .map(|tag| tag.as_int().unwrap())
                .collect();
            assert_eq!(actual, release, "{version}: {key}");
        }
    }
}

#[test]
fn terrain_is_deterministic() {
    let mut p = project();
    let mut q = project();
    let a = json!({"from":[-4,0,-4],"to":[4,8,4],"seed":19,"baseHeight":4,"scale":3,"amplitude":3,"block":{"name":"minecraft:stone"},"surface":{"name":"minecraft:grass"}});
    op(&mut p, "terrain_noise", a.clone());
    op(&mut q, "terrain_noise", a);
    assert_eq!(p.blocks, q.blocks);
    assert!(!p.blocks.is_empty());
    assert!(p.blocks.iter().any(|b| b.name == "minecraft:grass"));
}
#[test]
fn malformed_nbt_and_secondary_layers_rejected() {
    assert!(nbt::decode(&[10, 0, 0, 99, 0, 0]).is_err());
    let mut p = project();
    op(
        &mut p,
        "block_set",
        json!({"pos":[0,0,0],"block":{"name":"minecraft:stone"}}),
    );
    let result = op(&mut p, "export_structure", json!({}));
    let mut root =
        nbt::decode(&STANDARD.decode(result["base64"].as_str().unwrap()).unwrap()).unwrap();
    let mut st = root["structure"].as_compound().unwrap();
    let mut layers = st["block_indices"].as_list().unwrap();
    layers[1] = Tag::list(vec![Tag::int(0)]);
    st.insert("block_indices".into(), Tag::list(layers));
    root.insert("structure".into(), Tag::compound(st));
    let data = STANDARD.encode(nbt::encode(&root).unwrap());
    assert!(ops::run("import_structure", &mut p, &json!({"base64":data})).is_err());
}

#[test]
fn structure_entity_origin_and_air_policy() {
    let mut p = project();
    op(
        &mut p,
        "block_set",
        json!({"pos":[10,20,30],"block":{"name":"minecraft:chest","nbt":{"id":{"type":"string","value":"Chest"}}}}),
    );
    op(
        &mut p,
        "entity_add",
        json!({"entity":{"id":"pig","identifier":"minecraft:pig","pos":[10.5,20.0,30.5]}}),
    );
    let args = json!({"from":[10,20,30],"to":[11,20,30],"includeEntities":true});
    let result = op(&mut p, "export_structure", args);
    let root = nbt::decode(&STANDARD.decode(result["base64"].as_str().unwrap()).unwrap()).unwrap();
    let st = root["structure"].as_compound().unwrap();
    assert_eq!(
        st["entities"].as_list().unwrap()[0].as_compound().unwrap()["Pos"]
            .as_list()
            .unwrap()[0]
            .value,
        10.5
    );
    let palette = st["palette"].as_compound().unwrap()["default"]
        .as_compound()
        .unwrap();
    let data = palette["block_position_data"].as_compound().unwrap()["0"]
        .as_compound()
        .unwrap()["block_entity_data"]
        .as_compound()
        .unwrap();
    assert_eq!(data["x"].value, 10);
    let mut dest = project();
    op(
        &mut dest,
        "block_set",
        json!({"pos":[1,0,0],"block":{"name":"minecraft:stone"}}),
    );
    op(
        &mut dest,
        "import_structure",
        json!({"base64":result["base64"],"includeEntities":true}),
    );
    assert_eq!(dest.blocks.len(), 1);
    assert_eq!(dest.entities[0].pos, [0.5, 0., 0.5]);
    let void = op(
        &mut p,
        "export_structure",
        json!({"from":[10,20,30],"to":[11,20,30],"includeAir":false}),
    );
    let root = nbt::decode(&STANDARD.decode(void["base64"].as_str().unwrap()).unwrap()).unwrap();
    assert_eq!(
        root["structure"].as_compound().unwrap()["block_indices"]
            .as_list()
            .unwrap()[0]
            .as_list()
            .unwrap()[1]
            .value,
        -1
    );
}

#[test]
fn shared_byte_protocol_validates_json_and_retains_correlation_ids() {
    let response: Value =
        serde_json::from_slice(&run_bytes(br#"{"id":"byte-test","op":"ping"}"#)).unwrap();
    assert_eq!(response["id"], "byte-test");
    assert_eq!(response["ok"], true);
    for input in [b"not json".as_slice(), b"\xff", b"null", b"{\"op\":123}"] {
        let response: Value = serde_json::from_slice(&run_bytes(input)).unwrap();
        assert_eq!(response["ok"], false);
        assert!(response["error"].is_string());
        assert!(response.get("project").is_none());
    }
}

#[test]
fn deep_json_failure_retains_id_and_does_not_poison_following_requests() {
    let input = format!(
        "{{\"id\":\"deep\",\"op\":\"ping\",\"args\":{}0{}}}",
        "[".repeat(500),
        "]".repeat(500)
    );
    let response: Value = serde_json::from_slice(&run_bytes(input.as_bytes())).unwrap();
    assert_eq!(response["id"], "deep");
    assert_eq!(response["ok"], false);
    assert!(response["error"]
        .as_str()
        .unwrap()
        .contains("recursion limit"));
    let following: Value =
        serde_json::from_slice(&run_bytes(br#"{"id":"next","op":"ping"}"#)).unwrap();
    assert_eq!(following["ok"], true);
}

#[test]
fn malformed_correlation_headers_are_bounded_and_never_parse_nested_ids() {
    assert_eq!(
        request_id(br#" { "id" : "quote\"slash\\" , "args": ["#),
        json!("quote\"slash\\")
    );
    assert_eq!(request_id(br#"{"id":null}"#), Value::Null);
    assert_eq!(
        request_id(br#"{"op":"ping","id":"not-first"}"#),
        Value::Null
    );
    let nested = format!("{{\"id\":{}0{}}}", "[".repeat(100_000), "]".repeat(100_000));
    assert_eq!(request_id(nested.as_bytes()), Value::Null);
    let long = format!("{{\"id\":\"{}\"}}", "x".repeat(4096));
    assert_eq!(request_id(long.as_bytes()), Value::Null);
    for end in 0..long.len() {
        let _ = request_id(&long.as_bytes()[..end]);
    }
}

#[test]
fn y_bounds_apply_to_imported_blocks_entities_and_transform_outputs() {
    for y in [-2048, 2047] {
        assert!(model::pos([0, y, 0]).is_ok());
        let mut p = project();
        op(
            &mut p,
            "block_set",
            json!({"pos":[0,y,0],"block":{"name":"minecraft:stone"}}),
        );
        let shift = if y < 0 { -1 } else { 1 };
        assert!(ops::run(
            "region_copy",
            &mut p,
            &json!({"from":[0,y,0],"to":[0,y,0],"offset":[0,shift,0]})
        )
        .is_err());
    }
    for y in [-2049, 2048] {
        assert!(model::pos([0, y, 0]).is_err());
        let mut p = project();
        let response = handle(
            json!({"id":"out","op":"entity_add","project":p,"args":{"entity":{"id":"entity","identifier":"minecraft:pig","pos":[0,y,0]}}}),
        );
        assert_eq!(response["ok"], false);
        assert!(response.get("project").is_none());
        p.blocks.push(Block {
            pos: [0, y, 0],
            name: "minecraft:stone".into(),
            states: BTreeMap::new(),
            nbt: None,
        });
        assert!(model::project(&p).is_err());
    }
}

#[test]
fn json_budget_counts_escaped_bytes_and_stops_before_allocating_an_output() {
    let value = json!({"text":"\\\"\\\""});
    let bytes = serde_json::to_vec(&value).unwrap();
    let mut exact = JsonBudget {
        bytes: 0,
        limit: bytes.len(),
    };
    serde_json::to_writer(&mut exact, &value).unwrap();
    assert_eq!(exact.bytes, bytes.len());
    let mut too_small = JsonBudget {
        bytes: 0,
        limit: bytes.len() - 1,
    };
    assert!(serde_json::to_writer(&mut too_small, &value).is_err());
}

#[test]
fn java_targets_transform_common_states_and_reject_bedrock_codecs() {
    for version in ["1.20.1", "1.21.1"] {
        let mut p = project();
        p.version = version.into();
        op(
            &mut p,
            "block_set",
            json!({"pos":[0,0,0],"block":{"name":"test:machine","states":{"facing":"north","axis":"x","rotation":"0","north":"true","east":"false","half":"top","hinge":"left","shape":"inner_left"}}}),
        );
        op(
            &mut p,
            "region_rotate",
            json!({"from":[0,0,0],"to":[0,0,0],"degrees":90}),
        );
        let states = &p.blocks[0].states;
        assert_eq!(states["facing"], "east");
        assert_eq!(states["axis"], "z");
        assert_eq!(states["rotation"], "4");
        assert_eq!(states["east"], "true");
        assert_eq!(states["south"], "false");
        op(
            &mut p,
            "region_mirror",
            json!({"from":[0,0,0],"to":[0,0,0],"axis":"x"}),
        );
        let states = &p.blocks[0].states;
        assert_eq!(states["facing"], "west");
        assert_eq!(states["rotation"], "12");
        assert_eq!(states["west"], "true");
        assert_eq!(states["hinge"], "right");
        assert_eq!(states["shape"], "inner_right");
        op(
            &mut p,
            "region_mirror",
            json!({"from":[0,0,0],"to":[0,0,0],"axis":"y"}),
        );
        assert_eq!(p.blocks[0].states["half"], "bottom");
        assert!(model::project(&p).is_ok());
        for name in ["export_structure", "import_structure", "export_level"] {
            assert!(ops::run(name, &mut p, &json!({}))
                .unwrap_err()
                .contains("Java codec"));
        }
    }
}

#[test]
fn sessions_cache_only_their_own_latest_project_and_rebind_revisions() {
    let mut session = Session::default();
    let p = project();
    let reference = json!({"id":p.id,"updatedAt":p.updated_at});
    let request = json!({"id":"first","op":"project_stats","project":p});
    let first: Value =
        serde_json::from_slice(&session.run_bytes(&serde_json::to_vec(&request).unwrap())).unwrap();
    assert_eq!(first["cache"], reference);
    let operation = json!({"op":"block_set","projectRef":reference,"projectUpdatedAt":"committed-revision","args":{"pos":[0,64,0],"block":{"name":"minecraft:stone"}}});
    let changed = session.handle(operation);
    assert_eq!(changed["ok"], true);
    assert_eq!(changed["project"]["blocks"].as_array().unwrap().len(), 1);
    assert_eq!(changed["project"]["updatedAt"], "committed-revision");
    let stats = json!({"op":"project_stats","projectRef":changed["cache"]});
    assert_eq!(Session::default().handle(stats.clone())["ok"], false);
    assert_eq!(session.handle(stats)["result"]["blockCount"], 1);
    assert_eq!(
        session.handle(json!({"op":"project_stats","projectRef":reference}))["ok"],
        false
    );
    assert!(session.project.is_none());
}

#[test]
fn cached_failed_batches_and_malformed_frames_discard_partial_state() {
    let mut session = Session::default();
    let first = session.handle(json!({"op":"project_stats","project":project()}));
    let reference = first["cache"].clone();
    let bad = session.handle(
        json!({"op":"project_batch","projectRef":reference,"args":{"operations":[
            {"op":"block_set","args":{"pos":[0,64,0],"block":{"name":"minecraft:stone"}}},
            {"op":"block_set","args":{"pos":[0,2048,0],"block":{"name":"minecraft:stone"}}}
        ]}}),
    );
    assert_eq!(bad["ok"], false);
    assert!(bad.get("project").is_none());
    assert!(session.project.is_none());
    assert_eq!(
        session.handle(json!({"op":"project_stats","projectRef":reference}))["ok"],
        false
    );
    assert_eq!(
        session.handle(json!({"op":"project_stats","project":project()}))["result"]["blockCount"],
        0
    );
    let malformed: Value = serde_json::from_slice(&session.run_bytes(b"not json")).unwrap();
    assert_eq!(malformed["ok"], false);
    assert!(session.project.is_none());
}
