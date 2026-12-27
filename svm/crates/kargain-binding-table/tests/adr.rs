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

