use kargain_binding_table::record::missing_rows;

#[test]
#[ignore]
fn recorded_replacements_cover_every_table_row() {
    let missing = missing_rows();
    assert!(
        missing.is_empty(),
        "binding-table rows with no recorded replacement:\n{}",
        missing.join("\n")
    );
}
