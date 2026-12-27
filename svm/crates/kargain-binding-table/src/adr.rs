//! Parse ADR 0026 §g tables from the crate copy. The always-on policy compares
//! that copy with the ADR.

use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdrRow {
    pub ix: String,
    pub account: String,
    pub key: String,
    pub owner: String,
    pub proof: String,
}

impl AdrRow {
    /// `any` wallets accept every address; a different key is still the valid list.
    pub fn any_key(&self) -> bool {
        self.key.starts_with("any")
    }

    /// The handler neither reads this account nor passes it on.
    pub fn unread(&self) -> bool {
        self.proof == "unread"
    }

    /// Derived payout address; at that address a bad account becomes a claim.
    pub fn payout(&self) -> bool {
        self.proof == "payout"
    }

    /// The gateway passes this account to the endpoint; the endpoint proves it.
    pub fn endpoint_proves(&self) -> bool {
        self.owner == "endpoint proves"
    }

    /// Named owner program: a wrong-program case is required unless the table
    /// gives the reason.
    pub fn named_owner(&self) -> bool {
        !self.owner.is_empty() && self.owner != "—"
    }

    /// The table states why this named-owner row has no wrong-program case.
    pub fn wrong_program_reason(&self) -> bool {
        self.proof.contains("no wrong-program:")
    }
}

fn table_source() -> &'static str {
    include_str!("../adr-0026-g.txt")
}

fn parse_table_row(line: &str) -> Option<Vec<String>> {
    if !line.starts_with('|') || line.contains("| Ix |") || line.contains("| Account |") || line.contains("|---|")
    {
        return None;
    }
    let cols: Vec<String> = line
        .split('|')
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .collect();
    if cols.len() < 4 {
        None
    } else {
        Some(cols)
    }
}

fn named_tails() -> BTreeMap<String, Vec<AdrRow>> {
    let mut tails = BTreeMap::new();
    let mut current: Option<String> = None;
    for line in table_source().lines() {
        if let Some(name) = tail_name(line) {
            current = Some(name);
            tails.entry(current.clone().unwrap()).or_insert_with(Vec::new);
            continue;
        }
        if line.starts_with("#### ") || line.starts_with("### ") {
            current = None;
            continue;
        }
        let Some(name) = current.as_ref() else {
            continue;
        };
        let Some(cols) = parse_table_row(line) else {
            continue;
        };
        if cols.len() < 4 {
            continue;
        }
        tails.get_mut(name).unwrap().push(AdrRow {
            ix: String::new(),
            account: cols[0].clone(),
            key: cols[1].clone(),
            owner: cols[2].clone(),
            proof: cols[3].clone(),
        });
    }
    tails
}

fn tail_name(line: &str) -> Option<String> {
    let start = line.find("(`")?;
    let rest = &line[start + 2..];
    let end = rest.find("`)")?;
    let name = &rest[..end];
    if name.starts_with("T-") {
        Some(name.to_string())
    } else {
        None
    }
}

fn row(ix: &str, account: &str, key: &str, owner: &str, proof: &str) -> AdrRow {
    AdrRow {
        ix: ix.to_string(),
        account: account.to_string(),
        key: key.to_string(),
        owner: owner.to_string(),
        proof: proof.to_string(),
    }
}

fn leg_rows(ix: &str, leg: &str, tails: &BTreeMap<String, Vec<AdrRow>>) -> Vec<AdrRow> {
    tails
        .get("T-leg")
        .into_iter()
        .flatten()
        .map(|r| {
            let account = match r.account.as_str() {
                "recipient_ata" => format!("{leg}_ata"),
                "claim" => format!("{leg}_claim"),
                "claim_ata" => format!("{leg}_claim_ata"),
                other => other.to_string(),
            };
            row(ix, &account, &r.key, &r.owner, &r.proof)
        })
        .collect()
}

fn expand_tail(r: AdrRow, tails: &BTreeMap<String, Vec<AdrRow>>) -> Vec<AdrRow> {
    let ix = r.ix.as_str();
    match r.account.as_str() {
        "T-buy-payout" => ["platform", "seller", "agent"]
            .into_iter()
            .flat_map(|leg| leg_rows(ix, leg, tails))
            .collect(),
        "T-auction-payout" => {
            let mut out = tails
                .get("T-auction-payout")
                .into_iter()
                .flatten()
                .filter(|t| !t.account.contains("[i]"))
                .map(|t| row(ix, &t.account, &t.key, &t.owner, &t.proof))
                .collect::<Vec<_>>();
            for leg in ["platform", "seller", "agent"] {
                out.extend(leg_rows(ix, leg, tails));
            }
            out
        }
        name if name.starts_with("T-") => tails
            .get(name)
            .into_iter()
            .flatten()
            .filter(|t| !t.account.contains("[i]"))
                .map(|t| row(ix, &t.account, &t.key, &t.owner, &t.proof))
            .collect(),
        _ => vec![r],
    }
}

fn adr_rows_raw(program_heading: &str) -> Vec<AdrRow> {
    let mut rows = Vec::new();
    let mut in_section = false;
    for line in table_source().lines() {
        if line.starts_with("#### ") {
            in_section = line.contains(program_heading);
            continue;
        }
        if line.starts_with("### ") {
            in_section = false;
            continue;
        }
        if !in_section {
            continue;
        }
        let Some(cols) = parse_table_row(line) else {
            continue;
        };
        if cols.len() < 5 {
            continue;
        }
        rows.push(AdrRow {
            ix: cols[0].clone(),
            account: cols[1].clone(),
            key: cols[2].clone(),
            owner: cols[3].clone(),
            proof: cols[4].clone(),
        });
    }
    rows
}

pub fn adr_rows(program_heading: &str) -> Vec<AdrRow> {
    let tails = named_tails();
    adr_rows_raw(program_heading)
        .into_iter()
        .flat_map(|r| {
            let form = r.key.clone();
            expand_tail(r, &tails)
                .into_iter()
                .map(|mut expanded| {
                    if form.contains("token lots only")
                        || form.contains("USD lots only")
                        || form.contains("omitted on a native lot")
                        || form.contains("outbid only")
                    {
                        expanded.key = format!("{}; {form}", expanded.key);
                    }
                    expanded
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

impl AdrRow {
    pub fn production_only(&self) -> bool {
        if self.key.contains("production endpoint only") {
            return true;
        }
        self.ix == "Send"
            && matches!(
                self.account.as_str(),
                "T-send"
                    | "send_library"
                    | "send_library_config"
                    | "default_send_library_config"
                    | "message_lib_info"
                    | "endpoint_settings"
                    | "send_nonce"
                    | "event_authority"
                    | "endpoint_program"
            )
    }

    pub fn omitted_on_native(&self) -> bool {
        self.key.contains("omitted on a native lot")
            || self.key.contains("token lots only")
            || self.key.contains("USD lots only")
    }
}

pub fn adr_instructions(program_heading: &str) -> BTreeSet<String> {
    adr_rows(program_heading)
        .into_iter()
        .map(|r| borsh_ix_name(&r.ix))
        .filter(|n| {
            !matches!(
                n.as_str(),
                "lz_receive mock (Anchor)"
                    | "lz_receive production (Anchor)"
                    | "lz_receive_types_info"
                    | "lz_receive_types_v2"
            )
        })
        .collect()
}

fn borsh_ix_name(ix: &str) -> String {
    if ix.starts_with("LzReceive ") {
        "LzReceive".to_string()
    } else {
        ix.to_string()
    }
}

pub fn manifest_instructions(program: &str) -> BTreeSet<String> {
    let raw = include_str!("../../kargain-ix-wire/ix.manifest.json");
    let mut names = BTreeSet::new();
    let mut current = "";
    for line in raw.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("\"program\": \"") {
            current = rest.trim_end_matches("\",").trim_end_matches('"');
        }
        if current == program && line.starts_with("      \"name\": \"") {
            if let Some(rest) = t.strip_prefix("\"name\": \"") {
                let name = rest.trim_end_matches("\",").trim_end_matches('"');
                names.insert(name.to_string());
            }
        }
    }
    names
}
