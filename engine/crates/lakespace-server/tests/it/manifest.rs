//! The Rust classifier agrees with every route in the generated manifest.

use lakespace_server::routes::manifest_class;
use serde_json::Value;

const MANIFEST: &str = include_str!("../../routes.json");

fn routes() -> (String, Vec<Value>) {
    let manifest: Value = serde_json::from_str(MANIFEST).expect("routes.json is JSON");
    let sample = manifest["sample_parameter"]
        .as_str()
        .expect("sample parameter")
        .to_owned();
    let routes = manifest["routes"].as_array().expect("routes").clone();
    assert_eq!(
        manifest["counts"]["routes"].as_u64(),
        Some(routes.len() as u64)
    );
    (sample, routes)
}

/// `path` with every `{parameter}` replaced by `sample`, as the generator does.
pub(crate) fn sample_path(path: &str, sample: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut rest = path;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let close = rest[open..].find('}').expect("closed parameter") + open;
        out.push_str(sample);
        rest = &rest[close + 1..];
    }
    out.push_str(rest);
    out
}

#[test]
fn every_manifest_route_classifies_the_same_in_rust() {
    let (sample, routes) = routes();
    assert!(
        routes.len() > 500,
        "the manifest lists the whole application"
    );
    let mut mismatches = vec![];
    for route in &routes {
        let path = route["path"].as_str().expect("path");
        let expected = (
            route["visibility"].as_str().expect("visibility"),
            route["upstream"].as_str().expect("upstream"),
        );
        let actual = manifest_class(&sample_path(path, &sample));
        if actual != expected {
            mismatches.push(format!(
                "{} {path}: manifest {expected:?}, server {actual:?}",
                route["method"]
            ));
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

#[test]
fn internal_and_management_routes_are_never_public() {
    let (_, routes) = routes();
    for route in &routes {
        let path = route["path"].as_str().unwrap();
        if path.starts_with("/api/v1/internal/") || !path.starts_with("/api/") {
            assert_eq!(route["visibility"], "private", "{path}");
        }
    }
}

#[test]
fn sample_paths_fill_every_parameter() {
    assert_eq!(
        sample_path("/a/{id}/b/{rest:path}", "x"),
        "/a/x/b/x".to_owned()
    );
}

pub(crate) fn private_routes() -> Vec<(String, String)> {
    let (sample, routes) = routes();
    routes
        .iter()
        .filter(|r| {
            r["visibility"] == "private" && r["path"].as_str().unwrap().starts_with("/api/")
        })
        .map(|r| {
            (
                r["method"].as_str().unwrap().to_owned(),
                sample_path(r["path"].as_str().unwrap(), &sample),
            )
        })
        .collect()
}
