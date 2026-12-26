//! Parse ADR 0026 §g tables. The tested rows are compared with this parse.

use std::collections::BTreeSet;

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
}

pub fn adr_rows(program_heading: &str) -> Vec<AdrRow> {
    adr_rows_raw(program_heading)
        .into_iter()
        .flat_map(|r| {
            let form = r.key.clone();
            expand_tail(r)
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

fn adr_rows_raw(program_heading: &str) -> Vec<AdrRow> {
    let raw = include_str!("../../../../docs/adr/0026-svm-account-loading.md");
    let mut rows = Vec::new();
    let mut in_section = false;
    for line in raw.lines() {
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
        if !line.starts_with('|') || line.contains("| Ix |") || line.contains("|---|") {
            continue;
        }
        let cols: Vec<&str> = line
            .split('|')
            .map(|c| c.trim())
            .filter(|c| !c.is_empty())
            .collect();
        if cols.len() < 5 {
            continue;
        }
        rows.push(AdrRow {
            ix: cols[0].to_string(),
            account: cols[1].to_string(),
            key: cols[2].to_string(),
            owner: cols[3].to_string(),
            proof: cols[4].to_string(),
        });
    }
    rows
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

fn expand_tail(r: AdrRow) -> Vec<AdrRow> {
    let ix = r.ix.as_str();
    match r.account.as_str() {
        "T-open-answers" | "T-settle-answers" => vec![
            row(ix, "answer_leave", "token_id + LeaveChain", &r.owner, "create"),
            row(
                ix,
                "answer_open",
                "token_id + OpenConsignment",
                &r.owner,
                "create",
            ),
        ],
        "T-close-answers" => vec![
            row(ix, "answer_leave", "token_id + LeaveChain", &r.owner, "answer"),
            row(
                ix,
                "answer_open",
                "token_id + OpenConsignment",
                &r.owner,
                "answer",
            ),
            row(ix, "answer_funder", "recorded funder of both answers", "—", "wallet"),
        ],
        "T-send" => vec![
            row(ix, "send_library", "send-library program of this OApp", "—", "exec"),
            row(
                ix,
                "send_library_config",
                "[SendLibraryConfig, gateway config, dst_eid]",
                "endpoint",
                "foreign",
            ),
            row(
                ix,
                "default_send_library_config",
                "[SendLibraryConfig, dst_eid]",
                "endpoint",
                "foreign",
            ),
            row(
                ix,
                "message_lib_info",
                "[MessageLib, send library]",
                "endpoint",
                "foreign",
            ),
            row(ix, "endpoint_settings", "[Endpoint]", "endpoint", "foreign"),
            row(
                ix,
                "send_nonce",
                "[Nonce, gateway config, dst_eid, peer]",
                "endpoint",
                "foreign",
            ),
            row(
                ix,
                "event_authority",
                "[__event_authority]",
                "endpoint",
                "foreign",
            ),
            row(ix, "endpoint_program", "config.endpoint_program", "—", "exec"),
        ],
        "T-clear" => vec![
            row(ix, "clear_endpoint_program", "config.endpoint_program", "—", "exec"),
            row(ix, "clear_receiver", "gateway config", "kar-gateway", "wallet"),
            row(ix, "clear_oapp_registry", "[OApp, gateway config]", "endpoint", "foreign"),
            row(
                ix,
                "clear_nonce",
                "[Nonce, gateway config, src_eid, sender]",
                "endpoint",
                "foreign",
            ),
            row(
                ix,
                "clear_payload_hash",
                "[PayloadHash, gateway config, src_eid, sender, nonce]",
                "endpoint",
                "foreign",
            ),
            row(ix, "clear_endpoint_settings", "[Endpoint]", "endpoint", "foreign"),
            row(
                ix,
                "clear_event_authority",
                "[__event_authority]",
                "endpoint",
                "foreign",
            ),
            row(
                ix,
                "clear_endpoint_program_event",
                "config.endpoint_program",
                "—",
                "exec",
            ),
        ],
        "T-buy-pull" => vec![
            row(ix, "buyer_ata", "buyer + lot mint", "mint’s token program", "token"),
            row(ix, "escrow_ata", "escrow PDA + lot mint", "mint’s token program", "escrow-token"),
            row(ix, "mint", "lot mint", "Token or Token-2022", "mint"),
            row(ix, "token_program", "mint.owner", "—", "exec"),
        ],
        "T-buy-payout" | "T-auction-payout" => {
            let mut out = Vec::new();
            if r.account == "T-auction-payout" {
                out.push(row(
                    ix,
                    "escrow_ata",
                    "escrow PDA + lot mint",
                    "mint’s token program",
                    "escrow-token",
                ));
                out.push(row(ix, "mint", "lot mint", "Token or Token-2022", "mint"));
                out.push(row(ix, "token_program", "mint.owner", "—", "exec"));
            }
            for leg in ["platform", "seller", "agent"] {
                out.push(row(
                    ix,
                    &format!("{leg}_ata"),
                    "recipient + lot mint",
                    "mint’s token program",
                    "payout",
                ));
                out.push(row(
                    ix,
                    &format!("{leg}_claim"),
                    "[claim, recipient, mint]",
                    "this mode",
                    "load-or-absent / create",
                ));
                out.push(row(
                    ix,
                    &format!("{leg}_claim_ata"),
                    "[claim-ata, recipient, mint]",
                    "mint’s token program",
                    "load-or-absent / create",
                ));
            }
            out
        }
        "T-bid-refund" => vec![
            row(ix, "prev_bidder", "auction.highest_bidder", "—", "wallet"),
            row(ix, "prev_ata", "previous bidder + lot mint", "mint’s token program", "payout"),
            row(ix, "prev_claim", "[claim, previous bidder, mint]", "kar-ascending", "load-or-absent / create"),
            row(
                ix,
                "prev_claim_ata",
                "[claim-ata, previous bidder, mint]",
                "mint’s token program",
                "load-or-absent / create",
            ),
        ],
        "T-reversal-refund" => vec![
            row(ix, "buyer_ata", "hold.buyer + lot mint", "mint’s token program", "payout"),
            row(ix, "escrow_ata", "escrow PDA + lot mint", "mint’s token program", "escrow-token"),
            row(ix, "mint", "lot mint", "Token or Token-2022", "mint"),
            row(ix, "token_program", "mint.owner", "—", "exec"),
            row(ix, "claim", "[claim, hold.buyer, mint]", "kar-ascending", "load-or-absent / create"),
            row(
                ix,
                "claim_ata",
                "[claim-ata, hold.buyer, mint]",
                "mint’s token program",
                "load-or-absent / create",
            ),
        ],
        _ => vec![r],
    }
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
