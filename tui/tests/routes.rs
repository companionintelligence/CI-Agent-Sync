//! Old addresses lead where the shared table says (src/fixtures/status/redirects.json), as in
//! the web console; new addresses read back as they are written.

use std::fs;
use std::path::Path;

use agent_atlas_tui::app::{Route, ViewId};
use serde::Deserialize;

#[derive(Deserialize)]
struct Row {
    from: String,
    to: String,
}

fn rows() -> Vec<Row> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src").join("fixtures").join("status").join("redirects.json");
    serde_json::from_str(&fs::read_to_string(path).expect("redirects.json")).expect("decode")
}

/// A route's screen and parameters, whatever order they are written in.
fn parts(route: &Route) -> (ViewId, Vec<(String, String)>) {
    let mut params = route.params.clone();
    params.sort();
    (route.view, params)
}

#[test]
fn old_addresses_lead_to_the_new_screens() {
    let rows = rows();
    assert!(rows.len() >= 20, "{} rows", rows.len());
    for row in rows {
        assert_eq!(parts(&Route::parse(&row.from)), parts(&Route::parse(&row.to)), "{} -> {}", row.from, row.to);
    }
}

#[test]
fn new_addresses_read_back_as_written() {
    for row in rows() {
        let route = Route::parse(&row.to);
        assert_eq!(Route::parse(&route.to_string()), route, "{}", row.to);
        assert!(row.to.starts_with(&format!("#/{}", route.view.id())), "{} reads as {route}", row.to);
    }
}
