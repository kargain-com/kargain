//! Compare the replacement record with the binding table.

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use crate::adr::adr_rows;

const PROGRAMS: [&str; 6] = [
    "kar-passport",
    "kar-gateway",
    "kar-pro-staking",
    "kar-pro-pass",
    "kar-fixed-price",
    "kar-ascending",
];

fn record_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target")
}

fn field<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let key = format!("\"{name}\":\"");
    let start = line.find(&key)? + key.len();
    let rest = &line[start..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

/// Rows of the table that no recorded replacement named.
pub fn missing_rows() -> Vec<String> {
    let mut seen = BTreeSet::new();
    let dir = record_dir();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("binding-record-") || !name.ends_with(".jsonl") {
                continue;
            }
            let raw = fs::read_to_string(entry.path()).unwrap_or_default();
            for line in raw.lines() {
                let program = field(line, "program").unwrap_or("");
                let ix = field(line, "ix").unwrap_or("");
                let account = field(line, "account").unwrap_or("");
                let key = field(line, "key").unwrap_or("");
                if program.is_empty() || account == "—" {
                    continue;
                }
                seen.insert((
                    program.to_string(),
                    ix.to_string(),
                    account.to_string(),
                    key.to_string(),
                ));
            }
        }
    }
    let mut missing = Vec::new();
    for program in PROGRAMS {
        for row in adr_rows(program) {
            if row.proof == "none" || row.account == "—" {
                continue;
            }
            let key = (
                program.to_string(),
                row.ix.clone(),
                row.account.clone(),
                row.key.clone(),
            );
            if !seen.contains(&key) {
                missing.push(format!("{program} {} {} {}", row.ix, row.account, row.key));
            }
        }
    }
    missing.sort();
    missing.dedup();
    missing
}
