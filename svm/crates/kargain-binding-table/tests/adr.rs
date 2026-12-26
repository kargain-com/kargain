use kargain_binding_table::adr::{adr_instructions, adr_rows, manifest_instructions};

#[test]
fn staking_rows_match_manifest() {
    let manifest = manifest_instructions("kar-pro-staking");
    let adr = adr_instructions("kar-pro-staking");
    assert_eq!(manifest.len(), 7);
    assert_eq!(adr, manifest);
    assert_eq!(adr_rows("kar-pro-staking").len(), 35);
}

#[test]
fn pass_rows_match_manifest() {
    let manifest = manifest_instructions("kar-pro-pass");
    let adr = adr_instructions("kar-pro-pass");
    assert_eq!(manifest.len(), 3);
    assert_eq!(adr, manifest);
}

#[test]
fn six_program_manifest_has_105_instructions() {
    let mut n = 0;
    for p in [
        "kar-passport",
        "kar-gateway",
        "kar-pro-staking",
        "kar-pro-pass",
        "kar-fixed-price",
        "kar-ascending",
    ] {
        n += manifest_instructions(p).len();
    }
    assert_eq!(n, 105);
}

#[test]
fn every_adr_instruction_is_proven() {
    let sources = [
        include_str!("staking.rs"),
        include_str!("pass.rs"),
        include_str!("passport.rs"),
        include_str!("passport_challenge.rs"),
        include_str!("passport_bridge.rs"),
        include_str!("gateway.rs"),
        include_str!("fixed_price.rs"),
        include_str!("ascending.rs"),
    ]
    .join("\n");
    for program in [
        "kar-passport",
        "kar-gateway",
        "kar-pro-staking",
        "kar-pro-pass",
        "kar-fixed-price",
        "kar-ascending",
    ] {
        let mut names: Vec<String> = adr_rows(program)
            .into_iter()
            .map(|r| r.ix)
            .collect();
        names.sort();
        names.dedup();
        for name in names {
            let quoted = format!("\"{name}\"");
            assert!(
                sources.contains(&quoted),
                "{program} {name} has no binding-table proof"
            );
        }
    }
}
