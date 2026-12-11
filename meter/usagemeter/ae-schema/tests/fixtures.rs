//! The shared `ae/2` fixtures (`meter/schema/ae/v2/`): every example parses as its type, every
//! refused fixture is refused as `fixtures.json` names it, and a type missing a required field
//! is refused. All values in the fixtures are synthetic.

use ae_schema::{Data, Fact, TYPES, from_value, parse};
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

fn v2() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../schema/ae/v2")
}

fn read(path: PathBuf) -> String {
    fs::read_to_string(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()))
}

fn manifest() -> Value {
    serde_json::from_str(&read(v2().join("fixtures.json"))).unwrap()
}

fn text(folder: &str, name: &str) -> String {
    read(v2().join(folder).join(format!("{name}.json")))
}

fn json(folder: &str, name: &str) -> Value {
    serde_json::from_str(&text(folder, name)).unwrap()
}

fn names(m: &Value, key: &str) -> BTreeSet<String> {
    m[key].as_object().unwrap().keys().cloned().collect()
}

fn files(folder: &str) -> BTreeSet<String> {
    fs::read_dir(v2().join(folder))
        .unwrap()
        .map(|e| {
            let name = e.unwrap().file_name().into_string().unwrap();
            name.strip_suffix(".json").unwrap().to_string()
        })
        .collect()
}

/// The paths where `a` and `b` differ, a key present in one only included.
fn diff(a: &Value, b: &Value, at: &str, out: &mut Vec<String>) {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            let keys: BTreeSet<&String> = x.keys().chain(y.keys()).collect();
            for k in keys {
                match (x.get(k), y.get(k)) {
                    (Some(p), Some(q)) => diff(p, q, &format!("{at}.{k}"), out),
                    _ => out.push(format!("{at}.{k}")),
                }
            }
        }
        _ if a != b => out.push(at.to_string()),
        _ => {}
    }
}

#[test]
fn the_manifest_names_every_fixture() {
    let m = manifest();
    assert_eq!(names(&m, "examples"), files("examples"));
    assert_eq!(names(&m, "refused"), files("refused"));
}

#[test]
fn every_example_parses_as_its_type_and_writes_back_the_same() {
    let m = manifest();
    for (name, kind) in m["examples"].as_object().unwrap() {
        let fact = parse(&text("examples", name)).unwrap_or_else(|err| panic!("{name}: {err}"));
        assert_eq!(fact.kind(), kind.as_str().unwrap(), "{name}");
        let back = serde_json::to_value(&fact).unwrap();
        assert_eq!(from_value(back.clone()).unwrap(), fact, "{name} round trip");
        let fixture = json("examples", name);
        if name == "future-field" {
            // An unknown field is read past, not kept.
            assert!(back.get("future_field").is_none());
            assert!(back["data"].get("future_field").is_none());
        } else {
            assert_eq!(back, fixture, "{name} writes back as written");
        }
        // Deserialize goes through the same checks.
        assert_eq!(serde_json::from_value::<Fact>(fixture).unwrap(), fact);
    }
}

#[test]
fn every_type_has_an_example_and_a_future_type_is_kept() {
    let m = manifest();
    let kinds: BTreeSet<&str> = m["examples"]
        .as_object()
        .unwrap()
        .values()
        .map(|k| k.as_str().unwrap())
        .collect();
    for kind in TYPES {
        assert!(kinds.contains(kind), "no example of {kind}");
    }
    let fact = parse(&text("examples", "future-type")).unwrap();
    let Data::Other { kind, data } = &fact.data else {
        panic!("future-type: {:?}", fact.data)
    };
    assert_eq!(kind, "example.future");
    assert_eq!(data["example"], 1);
    assert_eq!(fact.data.trust(), None);
}

#[test]
fn every_refused_fixture_is_one_change_from_its_base_and_refused_as_named() {
    let m = manifest();
    for (name, want) in m["refused"].as_object().unwrap() {
        let base = json("examples", want["base"].as_str().unwrap());
        let doc = json("refused", name);
        let mut changed = Vec::new();
        diff(&base, &doc, "$", &mut changed);
        assert_eq!(changed.len(), 1, "{name} changes one value: {changed:?}");
        let err = parse(&text("refused", name)).expect_err(name);
        assert_eq!(
            err.name(),
            want["refusal"].as_str().unwrap(),
            "{name}: {err}"
        );
        assert!(serde_json::from_value::<Fact>(doc).is_err(), "{name}");
    }
}

/// Every key at any depth of an example of a known type, as a path of keys.
fn key_paths(v: &Value, at: &mut Vec<String>, out: &mut Vec<Vec<String>>) {
    if let Value::Object(o) = v {
        for (k, child) in o {
            at.push(k.clone());
            out.push(at.clone());
            key_paths(child, at, out);
            at.pop();
        }
    }
}

fn without(v: &Value, path: &[String]) -> Value {
    let mut v = v.clone();
    let mut o = &mut v;
    for k in &path[..path.len() - 1] {
        o = o.get_mut(k).unwrap();
    }
    o.as_object_mut().unwrap().remove(&path[path.len() - 1]);
    v
}

#[test]
fn a_fact_missing_any_field_is_refused_except_the_monitor_step() {
    let m = manifest();
    let mut checked = 0;
    for (name, kind) in m["examples"].as_object().unwrap() {
        let kind = kind.as_str().unwrap();
        if !TYPES.contains(&kind) || name == "future-field" {
            continue;
        }
        let doc = json("examples", name);
        let mut paths = Vec::new();
        key_paths(&doc, &mut Vec::new(), &mut paths);
        for path in paths {
            let gone = without(&doc, &path);
            let result = from_value(gone);
            if path == ["data", "step"] {
                assert!(result.is_ok(), "{name} without step");
                continue;
            }
            let err = result.expect_err(&format!("{name} without {path:?}"));
            let want = if path.len() > 1 && path[0] == "data" {
                "data"
            } else {
                "envelope"
            };
            assert_eq!(err.name(), want, "{name} without {path:?}: {err}");
            checked += 1;
        }
    }
    assert!(checked > 100, "{checked}");
}
