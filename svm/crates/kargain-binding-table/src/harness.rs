//! Program-test helpers for binding-table proofs.

use solana_account::{Account, AccountSharedData};
use solana_program::instruction::{AccountMeta, Instruction};
use solana_program::pubkey::Pubkey;
use solana_program::system_program;
use solana_program_test::{ProgramTest, ProgramTestContext};
use solana_sdk_ids::bpf_loader;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::convert::TryFrom;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

/// Which optional rows of the binding table belong to this valid list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ListForm {
    /// Every expanded ADR row of the instruction.
    Full,
    /// Mock endpoint: production-only rows are absent.
    MockEndpoint,
    /// Native lot: token-only and USD-only rows are absent.
    NativeLot,
    /// Token lot: USD-only rows are absent; agent payout legs omitted when the
    /// agent amount is zero.
    TokenLot { agent: bool },
    /// USD lot: payment-token and price rows stay; token pull/payout stay.
    UsdLot { agent: bool },
    /// First bid: refund rows are absent.
    FirstBid,
    /// Native first bid.
    NativeFirstBid,
    /// Token first bid: token pull stays; refund rows are absent.
    TokenFirstBid,
    /// Native outbid: previous bidder stays; token refund rows are absent.
    NativeOutbid,
    /// Token outbid: token pull and refund rows stay.
    TokenOutbid,
    /// Judgment or expiry that does not pay.
    NoPayout,
}

pub fn add_spl_token(pt: &mut ProgramTest) {
    let bytes = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../lab/fixtures/spl_token-3.5.0.so"
    ))
    .expect("spl token fixture");
    pt.add_account(
        kargain_account_load_token_id(),
        Account {
            lamports: 1_000_000_000,
            data: bytes,
            owner: bpf_loader::ID,
            executable: true,
            rent_epoch: 0,
        },
    );
}

fn kargain_account_load_token_id() -> Pubkey {
    Pubkey::new_from_array([
        6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133,
        237, 95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169,
    ])
}

pub fn add_core(pt: &mut ProgramTest) {
    let core_bytes = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../lab/fixtures/mpl_core_release_0.15.1.so"
    ))
    .expect("mpl core fixture");
    pt.add_account(
        mpl_core::ID,
        Account {
            lamports: 1_000_000_000,
            data: core_bytes,
            owner: bpf_loader::ID,
            executable: true,
            rent_epoch: 0,
        },
    );
}

pub async fn send(
    ctx: &mut ProgramTestContext,
    ix: Instruction,
    extra_signers: &[&solana_keypair::Keypair],
) -> Result<(), String> {
    let blockhash = ctx
        .get_new_latest_blockhash()
        .await
        .map_err(|e| format!("{e:?}"))?;
    let mut signers: Vec<&solana_keypair::Keypair> = vec![&ctx.payer];
    signers.extend_from_slice(extra_signers);
    let mut tx = Transaction::new_with_payer(&[ix], Some(&ctx.payer.pubkey()));
    tx.try_sign(&signers, blockhash)
        .map_err(|e| format!("{e:?}"))?;
    ctx.banks_client
        .process_transaction(tx)
        .await
        .map_err(|e| format!("{e:?}"))
}

pub fn meta(key: Pubkey, signer: bool, writable: bool) -> AccountMeta {
    if writable {
        if signer {
            AccountMeta::new(key, true)
        } else {
            AccountMeta::new(key, false)
        }
    } else if signer {
        AccountMeta::new_readonly(key, true)
    } else {
        AccountMeta::new_readonly(key, false)
    }
}

pub fn system_meta() -> AccountMeta {
    AccountMeta::new_readonly(system_program::ID, false)
}

fn expand_custom(err: &str) -> String {
    let mut out = err.to_string();
    if let Some(start) = err.find("Custom(") {
        let rest = &err[start + 7..];
        if let Some(end) = rest.find(')') {
            if let Ok(code) = rest[..end].parse::<u32>() {
                if let Some(name) = kargain_error_name(code) {
                    out.push(' ');
                    out.push_str(name);
                }
            }
        }
    }
    out
}

fn kargain_error_name(code: u32) -> Option<&'static str> {
    // Ordinals are append-only; names come from the error owner.
    (0..512).find_map(|i| {
        let e = <kargain_errors::KargainError as TryFrom<u32>>::try_from(i).ok()?;
        if u32::from(e) == code {
            Some(e.name())
        } else {
            None
        }
    })
}

static RECORD_LOCK: Mutex<()> = Mutex::new(());

/// Record one replacement the harness ran. The comparison at the end of the
/// run reads this file against the binding table.
fn record_file_for_process() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("binding"));
    let stem = exe
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("binding");
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("../../target/binding-record-{stem}.jsonl"))
}

pub fn record_replacement(program: &str, ix: &str, account: &str, key: &str, kind: &str) {
    let _guard = RECORD_LOCK.lock().unwrap();
    let path = record_file_for_process();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .unwrap_or_else(|e| panic!("binding record {}: {e}", path.display()));
    writeln!(
        file,
        "{{\"program\":{},\"ix\":{},\"account\":{},\"key\":{},\"kind\":{}}}",
        json_str(program),
        json_str(ix),
        json_str(account),
        json_str(key),
        json_str(kind),
    )
    .unwrap();
}

fn require_row_needles(
    name: &str,
    row: &crate::adr::AdrRow,
    key_needle: &str,
    program_needle: Option<&str>,
) {
    if row.unread() || row.endpoint_proves() {
        return;
    }
    if row.any_key() {
        if !row.proof.contains("signer") {
            assert!(
                key_needle.is_empty(),
                "{name} {} is any; a different key is still valid",
                row.account
            );
        }
        return;
    }
    assert!(
        !key_needle.is_empty(),
        "{name} {} has an empty expected name",
        row.account
    );
    if row.named_owner() && !row.payout() && program_needle.is_none() && !row.wrong_program_reason() {
        panic!(
            "{name} {} names owner {} and has no wrong-program case",
            row.account, row.owner
        );
    }
}

fn json_str(value: &str) -> String {
    let mut out = String::from("\"");
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

pub fn assert_err_contains(result: Result<(), String>, needle: &str, label: &str) {
    match result {
        Ok(()) => panic!("{label}: expected refusal containing {needle}, got Ok"),
        Err(e) => {
            let expanded = expand_custom(&e);
            assert!(
                expanded.contains(needle),
                "{label}: expected refusal containing {needle}, got {e}"
            );
        }
    }
}

pub async fn expect_wrong_key(
    ctx: &mut ProgramTestContext,
    mut ix: Instruction,
    index: usize,
    extra: &[&solana_keypair::Keypair],
    needle: &str,
    label: &str,
) {
    let writable = ix.accounts[index].is_writable;
    let signer = ix.accounts[index].is_signer;
    let original = ix.accounts[index].pubkey;
    let other = Pubkey::new_unique();
    ix.accounts[index] = meta(other, signer, writable);
    let remaining: Vec<&solana_keypair::Keypair> = extra
        .iter()
        .copied()
        .filter(|k| !(signer && k.pubkey() == original))
        .collect();
    // A signer meta whose key did not sign is refused by the runtime.
    assert_err_contains(send(ctx, ix, &remaining).await, needle, label);
}

fn agent_payout_row(row: &crate::adr::AdrRow) -> bool {
    row.account.starts_with("agent_")
}

fn usd_only(row: &crate::adr::AdrRow) -> bool {
    row.key.contains("USD lots only")
}

fn token_only(row: &crate::adr::AdrRow) -> bool {
    row.key.contains("token lots only")
        || row.key.contains("omitted on a native lot")
        || row.key.contains("omitted when mandate.asset is zero")
        || row.account.starts_with("T-buy-")
        || row.account.starts_with("T-auction-")
        || row.account.starts_with("T-reversal")
}

fn refund_row(row: &crate::adr::AdrRow) -> bool {
    row.ix == "Bid"
        && matches!(
            row.account.as_str(),
            "prev_bidder" | "prev_ata" | "claim" | "claim_ata"
        )
        || row.account.starts_with("T-bid-refund")
}

fn spl_refund_row(row: &crate::adr::AdrRow) -> bool {
    row.ix == "Bid" && matches!(row.account.as_str(), "prev_ata" | "claim" | "claim_ata")
}

fn payout_row(row: &crate::adr::AdrRow) -> bool {
    row.account == "escrow_ata"
        || row.account == "mint"
        || row.account == "token_program"
        || row.account.ends_with("_ata")
        || row.account.ends_with("_claim")
        || row.account.ends_with("_claim_ata")
}

pub fn rows_for_form<'a>(
    rows: impl IntoIterator<Item = crate::adr::AdrRow>,
    form: ListForm,
) -> Vec<crate::adr::AdrRow> {
    rows.into_iter()
        .filter(|r| match form {
            ListForm::Full => true,
            ListForm::MockEndpoint => !r.production_only(),
            ListForm::NativeLot => !token_only(r) && !usd_only(r),
            ListForm::TokenLot { agent } => !usd_only(r) && (agent || !agent_payout_row(r)),
            ListForm::UsdLot { agent } => agent || !agent_payout_row(r),
            ListForm::FirstBid => !refund_row(r) && !token_only(r) && !usd_only(r),
            ListForm::NativeFirstBid => !refund_row(r) && !token_only(r) && !usd_only(r),
            ListForm::TokenFirstBid => !refund_row(r) && !usd_only(r),
            ListForm::NativeOutbid => !spl_refund_row(r) && !token_only(r) && !usd_only(r),
            ListForm::TokenOutbid => !usd_only(r),
            ListForm::NoPayout => !payout_row(r),
        })
        .collect()
}

pub async fn prove_rows(
    ctx: &mut ProgramTestContext,
    program_heading: &str,
    name: &str,
    ix: &solana_program::instruction::Instruction,
    extra: &[&solana_keypair::Keypair],
    key_needles: &[&str],
    program_needles: &[Option<&str>],
) {
    prove_rows_form(
        ctx,
        program_heading,
        name,
        ix,
        extra,
        key_needles,
        program_needles,
        ListForm::Full,
    )
    .await
}

pub async fn prove_rows_form(
    ctx: &mut ProgramTestContext,
    program_heading: &str,
    name: &str,
    ix: &solana_program::instruction::Instruction,
    extra: &[&solana_keypair::Keypair],
    key_needles: &[&str],
    program_needles: &[Option<&str>],
    form: ListForm,
) {
    let rows = rows_for_form(
        crate::adr::adr_rows(program_heading)
            .into_iter()
            .filter(|r| r.ix == name),
        form,
    );
    assert_eq!(rows.len(), ix.accounts.len(), "{name} row count");
    assert_eq!(key_needles.len(), rows.len(), "{name} key needles");
    assert_eq!(program_needles.len(), rows.len(), "{name} program needles");
    for (i, row) in rows.iter().enumerate() {
        require_row_needles(name, row, key_needles[i], program_needles[i]);
        if row.unread() {
            expect_unread(ctx, ix.clone(), i, extra, &format!("{name} {} unread", row.account))
                .await;
            record_replacement(program_heading, name, &row.account, &row.key, "unread");
            continue;
        }
        if row.endpoint_proves() {
            expect_endpoint_passes(ctx, ix.clone(), i, extra, &format!("{name} {}", row.account))
                .await;
            record_replacement(program_heading, name, &row.account, &row.key, "endpoint");
            continue;
        }
        if row.any_key() && !row.proof.contains("signer") {
            record_replacement(program_heading, name, &row.account, &row.key, "any");
        } else {
            expect_wrong_key(
                ctx,
                ix.clone(),
                i,
                extra,
                key_needles[i],
                &format!("{name} {} wrong key ({})", row.account, row.proof),
            )
            .await;
            record_replacement(program_heading, name, &row.account, &row.key, "wrong_key");
        }
        if row.payout() {
            expect_payout_unreceivable(
                ctx,
                ix.clone(),
                ix.accounts[i].pubkey,
                extra,
                &format!("{name} {} unreceivable at the derived address", row.account),
            )
            .await;
            record_replacement(program_heading, name, &row.account, &row.key, "payout");
        } else if let Some(needle) = program_needles[i] {
            expect_wrong_program(
                ctx,
                ix.clone(),
                ix.accounts[i].pubkey,
                extra,
                needle,
                &format!("{name} {} wrong program ({})", row.account, row.proof),
            )
            .await;
            record_replacement(program_heading, name, &row.account, &row.key, "wrong_program");
        }
    }
}

pub async fn expect_wrong_program(
    ctx: &mut ProgramTestContext,
    ix: Instruction,
    key: Pubkey,
    extra: &[&solana_keypair::Keypair],
    needle: &str,
    label: &str,
) {
    let saved = ctx.banks_client.get_account(key).await.unwrap();
    let current = saved.clone().unwrap_or(Account {
        lamports: 1,
        data: vec![],
        owner: system_program::ID,
        executable: false,
        rent_epoch: 0,
    });
    let mut foreign = current;
    foreign.owner = Pubkey::new_from_array([0xee; 32]);
    ctx.set_account(&key, &AccountSharedData::from(foreign));
    let result = send(ctx, ix, extra).await;
    match saved {
        Some(account) => ctx.set_account(&key, &AccountSharedData::from(account)),
        None => ctx.set_account(
            &key,
            &AccountSharedData::from(Account {
                lamports: 0,
                data: vec![],
                owner: system_program::ID,
                executable: false,
                rent_epoch: 0,
            }),
        ),
    }
    assert_err_contains(result, needle, label);
}

/// Prove ADR rows of `name` by replacing the mapped account of `outer`.
/// Used when the instruction returns Ok only as a CPI of `outer`.
pub async fn prove_mapped_rows(
    ctx: &mut ProgramTestContext,
    program_heading: &str,
    name: &str,
    outer: &Instruction,
    extra: &[&solana_keypair::Keypair],
    index_map: &[usize],
    key_needles: &[&str],
    program_needles: &[Option<&str>],
) {
    let rows: Vec<_> = crate::adr::adr_rows(program_heading)
        .into_iter()
        .filter(|r| r.ix == name)
        .collect();
    assert_eq!(rows.len(), index_map.len(), "{name} mapped row count");
    assert_eq!(key_needles.len(), rows.len(), "{name} key needles");
    assert_eq!(program_needles.len(), rows.len(), "{name} program needles");
    for (i, row) in rows.iter().enumerate() {
        let index = index_map[i];
        require_row_needles(name, row, key_needles[i], program_needles[i]);
        if row.any_key() && !row.proof.contains("signer") {
            record_replacement(program_heading, name, &row.account, &row.key, "any");
        } else {
            expect_wrong_key(
                ctx,
                outer.clone(),
                index,
                extra,
                key_needles[i],
                &format!("{name} {} wrong key ({})", row.account, row.proof),
            )
            .await;
            record_replacement(program_heading, name, &row.account, &row.key, "wrong_key");
        }
        if let Some(needle) = program_needles[i] {
            expect_wrong_program(
                ctx,
                outer.clone(),
                outer.accounts[index].pubkey,
                extra,
                needle,
                &format!("{name} {} wrong program ({})", row.account, row.proof),
            )
            .await;
            record_replacement(program_heading, name, &row.account, &row.key, "wrong_program");
        }
    }
}

/// Retired instruction: the complete list returns the named refusal.
pub async fn prove_retired(
    ctx: &mut ProgramTestContext,
    ix: Instruction,
    extra: &[&solana_keypair::Keypair],
    needle: &str,
    label: &str,
) {
    assert_err_contains(send(ctx, ix, extra).await, needle, label);
    record_replacement("", label, "—", "", "retired");
}

/// Another signer in the named role is refused, from the same valid list.
pub async fn refuse_other_signer(
    ctx: &mut ProgramTestContext,
    mut ix: Instruction,
    role_index: usize,
    stranger: &solana_keypair::Keypair,
    extra: &[&solana_keypair::Keypair],
    needle: &str,
    label: &str,
) {
    let writable = ix.accounts[role_index].is_writable;
    let original = ix.accounts[role_index].pubkey;
    ix.accounts[role_index] = meta(stranger.pubkey(), true, writable);
    let mut remaining: Vec<&solana_keypair::Keypair> = extra
        .iter()
        .copied()
        .filter(|k| k.pubkey() != original)
        .collect();
    remaining.push(stranger);
    assert_err_contains(send(ctx, ix, &remaining).await, needle, label);
}

/// Another signer in the named role is refused. The valid list is otherwise unchanged.
pub async fn refuse_stranger(
    ctx: &mut ProgramTestContext,
    ix: Instruction,
    role_index: usize,
    stranger: &solana_keypair::Keypair,
    extra: &[&solana_keypair::Keypair],
    label: &str,
) {
    let mut ix = ix;
    let writable = ix.accounts[role_index].is_writable;
    let original = ix.accounts[role_index].pubkey;
    ix.accounts[role_index] = meta(stranger.pubkey(), true, writable);
    let mut remaining: Vec<&solana_keypair::Keypair> = extra
        .iter()
        .copied()
        .filter(|k| k.pubkey() != original)
        .collect();
    remaining.push(stranger);
    match send(ctx, ix, &remaining).await {
        Ok(()) => panic!("{label}: stranger succeeded"),
        Err(_) => {}
    }
}

fn account_state_eq(a: &Option<Account>, b: &Option<Account>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.lamports == b.lamports && a.data == b.data && a.owner == b.owner && a.executable == b.executable
        }
        _ => false,
    }
}

async fn snapshot_eq(
    ctx: &mut ProgramTestContext,
    left: &[(Pubkey, Option<Account>)],
    label: &str,
) {
    for (key, expected) in left {
        let got = ctx.banks_client.get_account(*key).await.unwrap();
        assert!(
            account_state_eq(expected, &got),
            "{label}: state of {key} changed"
        );
    }
}

/// Endpoint-proven row: the gateway passes the account on. Another key still reaches the endpoint.
pub async fn expect_endpoint_passes(
    ctx: &mut ProgramTestContext,
    mut ix: Instruction,
    index: usize,
    extra: &[&solana_keypair::Keypair],
    label: &str,
) {
    let before = snapshot_writables(ctx, &ix).await;
    let writable = ix.accounts[index].is_writable;
    let signer = ix.accounts[index].is_signer;
    ix.accounts[index] = meta(Pubkey::new_unique(), signer, writable);
    send(ctx, ix, extra)
        .await
        .unwrap_or_else(|e| panic!("{label}: the gateway must pass this account to the endpoint, got {e}"));
    restore_writables(ctx, &before).await;
}

/// Unread row: another key and another program leave the result and the state unchanged.
pub async fn expect_unread(
    ctx: &mut ProgramTestContext,
    ix: Instruction,
    index: usize,
    extra: &[&solana_keypair::Keypair],
    label: &str,
) {
    let before = snapshot_writables(ctx, &ix).await;
    send(ctx, ix.clone(), extra)
        .await
        .unwrap_or_else(|e| panic!("{label}: valid list must succeed, got {e}"));
    let after_valid = snapshot_writables(ctx, &ix).await;
    restore_writables(ctx, &before).await;

    let mut wrong_key = ix.clone();
    wrong_key.accounts[index] = meta(Pubkey::new_unique(), false, ix.accounts[index].is_writable);
    match send(ctx, wrong_key, extra).await {
        Ok(()) => {}
        Err(e) => panic!("{label}: another key must still succeed, got {e}"),
    }
    snapshot_eq(ctx, &after_valid, &format!("{label}: another key")).await;
    restore_writables(ctx, &before).await;

    let key = ix.accounts[index].pubkey;
    let original = ctx.banks_client.get_account(key).await.unwrap();
    if let Some(account) = original.clone() {
        let mut foreign = account;
        foreign.owner = Pubkey::new_from_array([0xee; 32]);
        ctx.set_account(&key, &AccountSharedData::from(foreign));
    }
    match send(ctx, ix.clone(), extra).await {
        Ok(()) => {}
        Err(e) => panic!("{label}: another program must still succeed, got {e}"),
    }
    snapshot_eq(ctx, &after_valid, &format!("{label}: another program")).await;
    if let Some(account) = original {
        ctx.set_account(&key, &AccountSharedData::from(account));
    }
    restore_writables(ctx, &before).await;
}

async fn snapshot_writables(
    ctx: &mut ProgramTestContext,
    ix: &Instruction,
) -> Vec<(Pubkey, Option<Account>)> {
    let mut out = Vec::new();
    for meta in &ix.accounts {
        if meta.is_writable {
            out.push((meta.pubkey, ctx.banks_client.get_account(meta.pubkey).await.unwrap()));
        }
    }
    out
}

async fn restore_writables(ctx: &mut ProgramTestContext, saved: &[(Pubkey, Option<Account>)]) {
    for (key, account) in saved {
        match account {
            Some(account) => ctx.set_account(key, &AccountSharedData::from(account.clone())),
            None => ctx.set_account(
                key,
                &AccountSharedData::from(Account {
                    lamports: 0,
                    data: vec![],
                    owner: system_program::ID,
                    executable: false,
                    rent_epoch: 0,
                }),
            ),
        }
    }
}

/// Payout account at the derived address whose owner is not the token program: claim, Ok.
pub async fn expect_payout_unreceivable(
    ctx: &mut ProgramTestContext,
    ix: Instruction,
    key: Pubkey,
    extra: &[&solana_keypair::Keypair],
    label: &str,
) {
    let saved_ix = snapshot_writables(ctx, &ix).await;
    let saved = ctx.banks_client.get_account(key).await.unwrap();
    let current = saved.clone().unwrap_or(Account {
        lamports: 1,
        data: vec![],
        owner: system_program::ID,
        executable: false,
        rent_epoch: 0,
    });
    let mut foreign = current;
    foreign.owner = Pubkey::new_from_array([0xee; 32]);
    ctx.set_account(&key, &AccountSharedData::from(foreign));
    match send(ctx, ix, extra).await {
        Ok(()) => {}
        Err(e) => panic!("{label}: expected Ok with a claim, got {e}"),
    }
    match saved {
        Some(account) => ctx.set_account(&key, &AccountSharedData::from(account)),
        None => ctx.set_account(
            &key,
            &AccountSharedData::from(Account {
                lamports: 0,
                data: vec![],
                owner: system_program::ID,
                executable: false,
                rent_epoch: 0,
            }),
        ),
    }
    restore_writables(ctx, &saved_ix).await;
}

/// Classic SPL associated token address of `wallet` and `mint`.
pub fn associated_token_address(wallet: &Pubkey, mint: &Pubkey) -> Pubkey {
    kargain_account_load::associated_token_address(
        wallet,
        mint,
        &kargain_account_load::spl_token_program_id(),
    )
}

/// Plant an initialized classic token account at `key`.
pub async fn plant_token_account(
    ctx: &mut ProgramTestContext,
    key: Pubkey,
    mint: Pubkey,
    owner: Pubkey,
    amount: u64,
) {
    let mut data = vec![0u8; 165];
    data[0..32].copy_from_slice(mint.as_ref());
    data[32..64].copy_from_slice(owner.as_ref());
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1;
    let rent = ctx
        .banks_client
        .get_rent()
        .await
        .unwrap()
        .minimum_balance(165);
    ctx.set_account(
        &key,
        &AccountSharedData::from(Account {
            lamports: rent,
            data,
            owner: kargain_account_load::spl_token_program_id(),
            executable: false,
            rent_epoch: 0,
        }),
    );
}
