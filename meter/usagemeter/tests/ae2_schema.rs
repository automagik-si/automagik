//! The `ae/2` JSON Schema (`meter/schema/ae/v2/fact.schema.json`) against the shared fixtures
//! and `ae-schema`: both accept every example, both refuse every refused fixture the manifest
//! marks `json_schema`, and both agree on every key removed from an example.

mod common;

use common::schema::Schema;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

fn v2() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../schema/ae/v2")
}

fn json(path: PathBuf) -> Value {
    let text = fs::read_to_string(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
    serde_json::from_str(&text).unwrap()
}

fn schema() -> Schema {
    Schema::new(json(v2().join("fact.schema.json")))
}

fn fixture(folder: &str, name: &str) -> Value {
    json(v2().join(folder).join(format!("{name}.json")))
}

#[test]
fn the_schema_accepts_every_example() {
    let schema = schema();
    let m = json(v2().join("fixtures.json"));
    for name in m["examples"].as_object().unwrap().keys() {
        let doc = fixture("examples", name);
        assert_eq!(schema.errors(&doc), Vec::<String>::new(), "{name}");
        assert!(ae_schema::from_value(doc).is_ok(), "{name}");
    }
}

#[test]
fn the_schema_refuses_what_the_manifest_says_it_can() {
    let schema = schema();
    let m = json(v2().join("fixtures.json"));
    for (name, want) in m["refused"].as_object().unwrap() {
        let doc = fixture("refused", name);
        assert!(ae_schema::from_value(doc.clone()).is_err(), "{name}");
        let errors = schema.errors(&doc);
        if want["json_schema"].as_bool().unwrap() {
            assert!(!errors.is_empty(), "the schema accepts {name}");
        } else {
            assert!(errors.is_empty(), "{name}: {errors:?}");
        }
    }
}

fn removals(v: &Value, at: &mut Vec<String>, out: &mut Vec<Vec<String>>) {
    if let Value::Object(o) = v {
        for (k, child) in o {
            at.push(k.clone());
            out.push(at.clone());
            removals(child, at, out);
            at.pop();
        }
    }
}

#[test]
fn the_schema_and_the_crate_agree_on_every_removed_key() {
    let schema = schema();
    let m = json(v2().join("fixtures.json"));
    let mut checked = 0;
    for name in m["examples"].as_object().unwrap().keys() {
        let doc = fixture("examples", name);
        let mut paths = Vec::new();
        removals(&doc, &mut Vec::new(), &mut paths);
        for path in paths {
            let mut gone = doc.clone();
            let mut o = &mut gone;
            for k in &path[..path.len() - 1] {
                o = o.get_mut(k).unwrap();
            }
            o.as_object_mut().unwrap().remove(&path[path.len() - 1]);
            let crate_ok = ae_schema::from_value(gone.clone()).is_ok();
            assert_eq!(schema.valid(&gone), crate_ok, "{name} without {path:?}");
            checked += 1;
        }
    }
    assert!(checked > 100, "{checked}");
}
