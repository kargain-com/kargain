//! ADR 0026 purchase-limit cargo tests: SOL, token, and USD lots.

#![cfg(test)]

use borsh::BorshSerialize;
use kargain_consignment_base::{
    config_pda, consignment_pda, passport_binding_pda, CommerceConfig, Compensation,
    ConsignmentRecord, Denomination, DenominationKind, PassportBinding, Phase,
    CONSIGNMENT_DISCRIMINATOR,
};
use kargain_errors::KargainError;
use kargain_price::{
    fiat_usd_1e8_to_token_amount, PriceReading, PRICE_UPDATE_V2_DISC, PRICE_UPDATE_V2_LEN,
};
use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    program_error::ProgramError,
    program_stubs::{set_syscall_stubs, SyscallStubs},
    pubkey::Pubkey,
    system_program,
};

struct HostClock;

impl SyscallStubs for HostClock {
    fn sol_get_clock_sysvar(&self, var_addr: *mut u8) -> u64 {
        let clock = Clock {
            unix_timestamp: 100,
            ..Clock::default()
        };
        unsafe {
            std::ptr::copy_nonoverlapping(
                &clock as *const Clock as *const u8,
                var_addr,
                std::mem::size_of::<Clock>(),
            );
        }
        0
    }
}

fn install_clock() {
    set_syscall_stubs(Box::new(HostClock));
}

use crate::ix::{
    payment_token_pda, process_instruction, require_purchase_limit, FixedPriceIx,
    PaymentTokenRecord, CURRENCY_USD, PAYMENT_TOKEN_DISC,
};

fn pid() -> Pubkey {
    Pubkey::new_from_array([9u8; 32])
}
fn buyer() -> Pubkey {
    Pubkey::new_from_array([1u8; 32])
}
fn passport() -> Pubkey {
    Pubkey::new_from_array([4u8; 32])
}
fn token() -> [u8; 32] {
    [7u8; 32]
}
fn spl_mint() -> [u8; 32] {
    [5u8; 32]
}

fn custom(e: KargainError) -> ProgramError {
    ProgramError::Custom(u32::from(e))
}

#[test]
fn purchase_limit_sol_token_usd_equal_charge_passes_one_lower_refuses() {
    let sol = [0u8; 32];
    require_purchase_limit(&sol, &sol, 10, 10).unwrap();
    assert_eq!(
        require_purchase_limit(&sol, &sol, 10, 9).unwrap_err(),
        KargainError::PurchaseLimitExceeded
    );
    require_purchase_limit(&spl_mint(), &spl_mint(), 10, 10).unwrap();
    assert_eq!(
        require_purchase_limit(&spl_mint(), &spl_mint(), 10, 9).unwrap_err(),
        KargainError::PurchaseLimitExceeded
    );
    let reading = PriceReading {
        feed_id: [8u8; 32],
        price: 100_000_000,
        conf: 1,
        expo: -8,
        publish_time: 1,
    };
    let charge = fiat_usd_1e8_to_token_amount(100_000_000, &reading, 6).unwrap();
    require_purchase_limit(&spl_mint(), &spl_mint(), charge, charge).unwrap();
    assert_eq!(
        require_purchase_limit(&spl_mint(), &spl_mint(), charge, charge - 1).unwrap_err(),
        KargainError::PurchaseLimitExceeded
    );
}

#[test]
fn wrong_settlement_asset_refused() {
    assert_eq!(
        require_purchase_limit(&[0u8; 32], &spl_mint(), 10, 10).unwrap_err(),
        KargainError::WrongSettlementAsset
    );
}

struct Slot {
    key: Pubkey,
    owner: Pubkey,
    lamports: u64,
    data: Vec<u8>,
}

fn infos(slots: &mut [Slot]) -> Vec<AccountInfo<'_>> {
    slots
        .iter_mut()
        .map(|s| {
            AccountInfo::new(
                &s.key,
                true,
                true,
                &mut s.lamports,
                s.data.as_mut_slice(),
                &s.owner,
                false,
                0,
            )
        })
        .collect()
}

fn cfg_bytes() -> (Pubkey, Vec<u8>) {
    let (key, bump) = config_pda(&pid());
    let cfg = CommerceConfig::new([1u8; 32], [3u8; 32], 100, [4u8; 32], bump).unwrap();
    (key, borsh::to_vec(&cfg).unwrap())
}

fn bind_bytes() -> (Pubkey, Vec<u8>) {
    let (key, bump) = passport_binding_pda(&pid());
    let rec = PassportBinding::new(passport(), bump);
    let mut data = vec![0u8; PassportBinding::SPACE];
    borsh::to_writer(&mut data[..], &rec).unwrap();
    (key, data)
}

fn passport_cfg_bytes() -> (Pubkey, Vec<u8>) {
    let (key, bump) = kar_passport::seeds::config_pda(&passport());
    let cfg = kar_passport::state::PassportConfig {
        discriminator: kar_passport::state::PASSPORT_CONFIG_DISCRIMINATOR,
        authority: [1u8; 32],
        namespace: 1,
        local_eid: 1,
        endpoint_program: [3u8; 32],
        dispute_deposit: 1,
        staking_program: [2u8; 32],
        bridge_gateway: [0u8; 32],
        forfeit_recipient: [5u8; 32],
        next_token_id: [0u8; 32],
        encumbrance_sources: vec![kargain_encumbrance::EncumbranceSourceEntry {
            program_id: pid().to_bytes(),
            seed_prefix: b"fp".to_vec(),
        }],
        bump,
    };
    (key, borsh::to_vec(&cfg).unwrap())
}

fn consignment_bytes(asset: [u8; 32], kind: u8, currency: [u8; 32], price: u64) -> (Pubkey, Vec<u8>) {
    let (key, bump) = consignment_pda(&pid(), &token());
    let rec = ConsignmentRecord {
        discriminator: CONSIGNMENT_DISCRIMINATOR,
        token_id: token(),
        seller: [2u8; 32],
        agent: [0u8; 32],
        asset,
        denomination: Denomination {
            kind,
            currency_code: currency,
        },
        floor: 1,
        compensation: Compensation {
            form: 0,
            commission_bps: 0,
        },
        platform_fee_bps: 100,
        price,
        opened_at: 1,
        phase: Phase::Offered as u8,
        committed_not_offered: false,
        bump,
    };
    (key, borsh::to_vec(&rec).unwrap())
}

fn run_buy(
    asset: [u8; 32],
    kind: u8,
    currency: [u8; 32],
    price: u64,
    settlement: [u8; 32],
    max_amount: u64,
    usd: bool,
) -> (Result<(), ProgramError>, u64) {
    let program_id = pid();
    let (cfg_key, cfg_data) = cfg_bytes();
    let (c_key, c_data) = consignment_bytes(asset, kind, currency, price);
    let (b_key, b_data) = bind_bytes();
    let (p_key, p_data) = passport_cfg_bytes();
    let dummy = Pubkey::new_from_array([11u8; 32]);
    let system = system_program::ID;
    let mint_pk = Pubkey::new_from_array(asset);
    let (pt_key, pt_bump) = payment_token_pda(&program_id, &asset);
    let pt = PaymentTokenRecord {
        discriminator: PAYMENT_TOKEN_DISC,
        mint: asset,
        enabled: true,
        decimals: 6,
        bump: pt_bump,
        price_program: [12u8; 32],
        feed_id: [8u8; 32],
        staleness_tolerance: 3600,
        max_confidence_bps: 100,
    };
    let pt_data = borsh::to_vec(&pt).unwrap();
    let price_program = Pubkey::new_from_array([12u8; 32]);
    let mut price_data = vec![0u8; PRICE_UPDATE_V2_LEN];
    price_data[0..8].copy_from_slice(&PRICE_UPDATE_V2_DISC);
    price_data[41..73].copy_from_slice(&[8u8; 32]);
    price_data[73..81].copy_from_slice(&100_000_000i64.to_le_bytes());
    price_data[81..89].copy_from_slice(&1u64.to_le_bytes());
    price_data[89..93].copy_from_slice(&(-8i32).to_le_bytes());
    price_data[93..101].copy_from_slice(&1i64.to_le_bytes());
    let price_key = Pubkey::new_from_array([13u8; 32]);
    let mut keys = vec![
        buyer(),
        cfg_key,
        c_key,
        b_key,
        p_key,
        dummy,
        dummy,
        dummy,
        dummy,
        dummy,
        dummy,
        system,
        buyer(),
        dummy,
        dummy,
        dummy,
        dummy,
        dummy,
    ];
    if usd {
        keys.push(pt_key);
        keys.push(price_key);
    } else if asset != [0u8; 32] {
        keys.push(mint_pk);
    }
    let mut slots: Vec<Slot> = keys
        .iter()
        .enumerate()
        .map(|(i, key)| Slot {
            key: *key,
            owner: if i == 1 || i == 2 || i == 3 {
                program_id
            } else if i == 4 {
                passport()
            } else if usd && i == 18 {
                program_id
            } else if usd && i == 19 {
                price_program
            } else if i == 11 {
                system
            } else {
                program_id
            },
            lamports: if i == 0 { 1_000 } else { 1 },
            data: match i {
                1 => cfg_data.clone(),
                2 => c_data.clone(),
                3 => b_data.clone(),
                4 => p_data.clone(),
                18 if usd => pt_data.clone(),
                19 if usd => price_data.clone(),
                _ => vec![],
            },
        })
        .collect();
    let before = slots[0].lamports;
    let data = borsh::to_vec(&FixedPriceIx::BuyWithLimit {
        token_id: token(),
        settlement_asset: settlement,
        max_amount,
    })
    .unwrap();
    let acc = infos(&mut slots);
    let result = process_instruction(&program_id, &acc, &data);
    drop(acc);
    (result, slots[0].lamports)
}

#[test]
fn buy_retired_ordinal_refuses_by_name() {
    let data = borsh::to_vec(&FixedPriceIx::Buy { token_id: token() }).unwrap();
    let err = process_instruction(&pid(), &[], &data).unwrap_err();
    assert_eq!(err, custom(KargainError::BuyRetired));
}

#[test]
fn enter_committed_refuses_by_name_without_loading_state() {
    let data = borsh::to_vec(&FixedPriceIx::EnterCommitted { token_id: token() }).unwrap();
    let err = process_instruction(&pid(), &[], &data).unwrap_err();
    assert_eq!(err, custom(KargainError::HarnessInstructionRetired));
}

#[test]
fn sol_purchase_limit_and_wrong_asset_move_no_money() {
    let sol = [0u8; 32];
    let (low, after_low) = run_buy(sol, DenominationKind::Asset as u8, [0u8; 32], 10, sol, 9, false);
    assert_eq!(low.unwrap_err(), custom(KargainError::PurchaseLimitExceeded));
    assert_eq!(after_low, 1_000);
    let (wrong, after_wrong) =
        run_buy(sol, DenominationKind::Asset as u8, [0u8; 32], 10, spl_mint(), 10, false);
    assert_eq!(wrong.unwrap_err(), custom(KargainError::WrongSettlementAsset));
    assert_eq!(after_wrong, 1_000);
    let (ok, _) = run_buy(sol, DenominationKind::Asset as u8, [0u8; 32], 10, sol, 10, false);
    assert_ne!(ok.as_ref().err(), Some(&custom(KargainError::PurchaseLimitExceeded)));
    assert_ne!(ok.as_ref().err(), Some(&custom(KargainError::WrongSettlementAsset)));
}

#[test]
fn token_purchase_limit_and_wrong_asset_move_no_money() {
    let mint = spl_mint();
    let (low, after_low) = run_buy(
        mint,
        DenominationKind::Asset as u8,
        [0u8; 32],
        10,
        mint,
        9,
        false,
    );
    assert_eq!(low.unwrap_err(), custom(KargainError::PurchaseLimitExceeded));
    assert_eq!(after_low, 1_000);
    let (wrong, after_wrong) = run_buy(
        mint,
        DenominationKind::Asset as u8,
        [0u8; 32],
        10,
        [0u8; 32],
        10,
        false,
    );
    assert_eq!(wrong.unwrap_err(), custom(KargainError::WrongSettlementAsset));
    assert_eq!(after_wrong, 1_000);
    let (ok, _) = run_buy(
        mint,
        DenominationKind::Asset as u8,
        [0u8; 32],
        10,
        mint,
        10,
        false,
    );
    assert_ne!(ok.as_ref().err(), Some(&custom(KargainError::PurchaseLimitExceeded)));
}

#[test]
fn usd_purchase_converts_then_applies_limit() {
    let mint = spl_mint();
    let reading = PriceReading {
        feed_id: [8u8; 32],
        price: 100_000_000,
        conf: 1,
        expo: -8,
        publish_time: 1,
    };
    let charge = fiat_usd_1e8_to_token_amount(100_000_000, &reading, 6).unwrap();
    install_clock();
    let (low, after_low) = run_buy(
        mint,
        DenominationKind::Fiat as u8,
        CURRENCY_USD,
        100_000_000,
        mint,
        charge.saturating_sub(1),
        true,
    );
    assert_eq!(low.unwrap_err(), custom(KargainError::PurchaseLimitExceeded));
    assert_eq!(after_low, 1_000);
    let (ok, _) = run_buy(
        mint,
        DenominationKind::Fiat as u8,
        CURRENCY_USD,
        100_000_000,
        mint,
        charge,
        true,
    );
    assert_ne!(ok.as_ref().err(), Some(&custom(KargainError::PurchaseLimitExceeded)));
    let (wrong, after_wrong) = run_buy(
        mint,
        DenominationKind::Fiat as u8,
        CURRENCY_USD,
        100_000_000,
        [0u8; 32],
        charge,
        true,
    );
    assert_eq!(wrong.unwrap_err(), custom(KargainError::WrongSettlementAsset));
    assert_eq!(after_wrong, 1_000);
}
