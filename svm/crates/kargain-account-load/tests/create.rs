//! ADR 0026 §c — every created account kind at an empty address and at a
//! prefunded nothing address; the prefund returns to the payer.

use kargain_account_load::{create_pda, create_token_account, prepare_core_create};
use mpl_core::instructions::CreateV1CpiBuilder;
use mpl_core::types::DataState;
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};
use solana_account::Account;
use solana_keypair::Keypair;
use solana_program_test::{processor, tokio, BanksClient, ProgramTest};
use solana_sdk_ids::bpf_loader;
use solana_signer::Signer;
use solana_transaction::Transaction;

const TOKEN_PROGRAM: Pubkey = Pubkey::new_from_array([7u8; 32]);
const PREFUND: u64 = 2_000_000;
const KINDS: &[(&str, usize)] = &[
    ("commerce-config", 8 + 32 + 32 + 2 + 32 + 1 + 1 + 1),
    ("ascending-config", 8 + 32 + 32 + 2 + 32 + 1 + 1 + 32 + 32 + 8 + 8 + 1 + 1),
    ("passport-binding", 8 + 32 + 1),
    ("lot", 8 + 32 * 4 + 1 + 32 + 8 + 1 + 2 + 2 + 8 + 8 + 1 + 1 + 1),
    ("mandate", 8 + 32 + 32 + 8 + 32 + 1 + 32 + 8 + 1 + 2 + 1 + 1),
    ("recall", 8 + 32 + 8 + 1),
    ("settlement-note", 8 + 32 + 4 + 256 + 1),
    ("fp-payment-token", 8 + 32 + 1 + 1 + 1 + 32 + 32 + 4 + 4),
    ("asc-payment-token", 8 + 32 + 1 + 1 + 1),
    ("auction", 8 + 32 + 8 * 5 + 2 + 32 + 8 + 1),
    ("hold", 8 + 32 + 32 + 8 + 8 + 8 + 1 + 8 + 8 + 1),
    ("challenge", 8 + 32 + 8 + 8 + 32 + 8 + 1),
    ("passport-state", 256),
    ("passport-record", 128),
    ("passport-config", 256),
    ("encumbrance-answer", 8 + 32 + 1 + 1 + 32),
    ("stake", 128),
    ("staking-config", 8 + 32 + 32 + 8 + 8 + 8 + 1),
    ("peer-config", 8 + 32 + 1),
    ("gateway-config", 128),
    ("receive-types", 8 + 32 + 32 + 1),
    ("pass-config", 8 + 32 + 32 + 1),
    ("pass-meta", 128),
    ("claim-record", 8 + 32 + 32 + 8 + 1),
];

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let kind = data[0];
    if kind == 100 {
        let iter = &mut accounts.iter();
        let payer = next_account_info(iter)?;
        let token_account = next_account_info(iter)?;
        let mint = next_account_info(iter)?;
        let authority = next_account_info(iter)?;
        let system = next_account_info(iter)?;
        let token_program = next_account_info(iter)?;
        let (derived, bump) = Pubkey::find_program_address(&[b"claim-ata"], program_id);
        let rent = Rent::get()?.minimum_balance(165);
        let mut init = vec![18u8];
        init.extend_from_slice(authority.key.as_ref());
        let initialize = Instruction {
            program_id: *token_program.key,
            accounts: vec![
                AccountMeta::new(*token_account.key, false),
                AccountMeta::new_readonly(*mint.key, false),
            ],
            data: init,
        };
        return create_token_account(
            payer,
            token_account,
            mint,
            authority,
            system,
            token_program,
            &derived,
            &[b"claim-ata", &[bump]],
            rent,
            initialize,
        );
    }
    if kind == 101 {
        let iter = &mut accounts.iter();
        let payer = next_account_info(iter)?;
        let asset = next_account_info(iter)?;
        let owner = next_account_info(iter)?;
        let core = next_account_info(iter)?;
        let system = next_account_info(iter)?;
        let (derived, bump) = Pubkey::find_program_address(&[b"core-asset"], program_id);
        prepare_core_create(asset, &derived, payer, system, &[b"core-asset", &[bump]])?;
        CreateV1CpiBuilder::new(core)
            .asset(asset)
            .payer(payer)
            .owner(Some(owner))
            .system_program(system)
            .data_state(DataState::AccountState)
            .name("KarPassport".to_string())
            .uri("u".to_string())
            .invoke_signed(&[&[b"core-asset", &[bump]]])?;
        return Ok(());
    }
    let space = u16::from_le_bytes([data[1], data[2]]) as usize;
    let iter = &mut accounts.iter();
    let payer = next_account_info(iter)?;
    let account = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    let (derived, bump) = Pubkey::find_program_address(&[b"kind", &[kind]], program_id);
    create_pda(
        program_id,
        payer,
        account,
        system,
        space,
        &derived,
        &[b"kind", &[kind], &[bump]],
    )?;
    Ok(())
}

fn token_process(_program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.first() != Some(&18) || data.len() != 33 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let iter = &mut accounts.iter();
    let token_account = next_account_info(iter)?;
    let mint = next_account_info(iter)?;
    let mut bytes = token_account.try_borrow_mut_data()?;
    if bytes.len() != 165 {
        return Err(ProgramError::InvalidAccountData);
    }
    bytes[0..32].copy_from_slice(mint.key.as_ref());
    bytes[32..64].copy_from_slice(&data[1..33]);
    bytes[108] = 1;
    Ok(())
}

async fn setup() -> (BanksClient, Keypair, Pubkey) {
    let program_id = Pubkey::new_unique();
    let mut pt = ProgramTest::new("kargain_account_load", program_id, processor!(process));
    pt.prefer_bpf(false);
    pt.add_program("token_mock", TOKEN_PROGRAM, processor!(token_process));
    let core_bytes = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../lab/fixtures/mpl_core_release_0.15.1.so"
    ))
    .expect("mpl core fixture");
    pt.add_account(
        mpl_core::ID,
        Account {
            lamports: Rent::default().minimum_balance(core_bytes.len()).max(1),
            data: core_bytes,
            owner: bpf_loader::ID,
            executable: true,
            rent_epoch: 0,
        },
    );
    let (banks, payer, _) = pt.start().await;
    (banks, payer, program_id)
}

async fn create_kind(
    banks: &mut BanksClient,
    payer: &Keypair,
    program_id: Pubkey,
    kind: u8,
    space: usize,
    prefund: u64,
) {
    let (derived, _) = Pubkey::find_program_address(&[b"kind", &[kind]], &program_id);
    if prefund > 0 {
        let blockhash = banks.get_latest_blockhash().await.unwrap();
        let tx = Transaction::new_signed_with_payer(
            &[system_instruction::transfer(&payer.pubkey(), &derived, prefund)],
            Some(&payer.pubkey()),
            &[payer],
            blockhash,
        );
        banks.process_transaction(tx).await.unwrap();
    }
    let rent = banks
        .get_rent()
        .await
        .unwrap()
        .minimum_balance(space);
    let payer_before = banks.get_balance(payer.pubkey()).await.unwrap();
    let mut data = vec![kind];
    data.extend_from_slice(&(space as u16).to_le_bytes());
    let ix = Instruction {
        program_id,
        accounts: vec![
            AccountMeta::new(payer.pubkey(), true),
            AccountMeta::new(derived, false),
            AccountMeta::new_readonly(system_program::ID, false),
        ],
        data,
    };
    let blockhash = banks.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(&[ix], Some(&payer.pubkey()), &[payer], blockhash);
    banks.process_transaction(tx).await.unwrap();
    let created = banks.get_account(derived).await.unwrap().expect("created");
    assert_eq!(created.owner, program_id);
    assert_eq!(created.data.len(), space);
    assert_eq!(created.lamports, rent);
    let payer_after = banks.get_balance(payer.pubkey()).await.unwrap();
    assert_eq!(payer_before + prefund - payer_after, rent + 5_000);
}

#[tokio::test]
async fn every_created_kind_empty_and_prefunded_returns_balance_to_payer() {
    let (mut banks, payer, program_id) = setup().await;
    for (i, (_name, space)) in KINDS.iter().enumerate() {
        create_kind(&mut banks, &payer, program_id, i as u8, *space, 0).await;
    }
    let (mut banks, payer, program_id) = setup().await;
    for (i, (_name, space)) in KINDS.iter().enumerate() {
        create_kind(&mut banks, &payer, program_id, i as u8, *space, PREFUND).await;
    }
}

#[tokio::test]
async fn claim_token_account_empty_and_prefunded_returns_balance_to_payer() {
    for prefund in [0u64, PREFUND] {
        let (banks, payer, program_id) = setup().await;
        let (derived, _) = Pubkey::find_program_address(&[b"claim-ata"], &program_id);
        let mint = Keypair::new();
        let authority = Keypair::new();
        if prefund > 0 {
            let blockhash = banks.get_latest_blockhash().await.unwrap();
            let tx = Transaction::new_signed_with_payer(
                &[system_instruction::transfer(
                    &payer.pubkey(),
                    &derived,
                    prefund,
                )],
                Some(&payer.pubkey()),
                &[&payer],
                blockhash,
            );
            banks.process_transaction(tx).await.unwrap();
        }
        let rent = banks.get_rent().await.unwrap().minimum_balance(165);
        let payer_before = banks.get_balance(payer.pubkey()).await.unwrap();
        let ix = Instruction {
            program_id,
            accounts: vec![
                AccountMeta::new(payer.pubkey(), true),
                AccountMeta::new(derived, false),
                AccountMeta::new_readonly(mint.pubkey(), false),
                AccountMeta::new_readonly(authority.pubkey(), false),
                AccountMeta::new_readonly(system_program::ID, false),
                AccountMeta::new_readonly(TOKEN_PROGRAM, false),
            ],
            data: vec![100],
        };
        let blockhash = banks.get_latest_blockhash().await.unwrap();
        let tx =
            Transaction::new_signed_with_payer(&[ix], Some(&payer.pubkey()), &[&payer], blockhash);
        banks.process_transaction(tx).await.unwrap();
        let created = banks.get_account(derived).await.unwrap().expect("ata");
        assert_eq!(created.owner, TOKEN_PROGRAM);
        assert_eq!(&created.data[0..32], mint.pubkey().as_ref());
        assert_eq!(&created.data[32..64], authority.pubkey().as_ref());
        assert_eq!(created.lamports, rent);
        let payer_after = banks.get_balance(payer.pubkey()).await.unwrap();
        assert_eq!(payer_before + prefund - payer_after, rent + 5_000);
    }
}

#[tokio::test]
async fn core_asset_empty_and_prefunded_returns_balance_to_payer() {
    let mut empty_lamports = 0u64;
    for prefund in [0u64, PREFUND] {
        let (banks, payer, program_id) = setup().await;
        let (derived, _) = Pubkey::find_program_address(&[b"core-asset"], &program_id);
        let owner = Keypair::new();
        if prefund > 0 {
            let blockhash = banks.get_latest_blockhash().await.unwrap();
            let tx = Transaction::new_signed_with_payer(
                &[system_instruction::transfer(
                    &payer.pubkey(),
                    &derived,
                    prefund,
                )],
                Some(&payer.pubkey()),
                &[&payer],
                blockhash,
            );
            banks.process_transaction(tx).await.unwrap();
        }
        let payer_before = banks.get_balance(payer.pubkey()).await.unwrap();
        let ix = Instruction {
            program_id,
            accounts: vec![
                AccountMeta::new(payer.pubkey(), true),
                AccountMeta::new(derived, false),
                AccountMeta::new_readonly(owner.pubkey(), false),
                AccountMeta::new_readonly(mpl_core::ID, false),
                AccountMeta::new_readonly(system_program::ID, false),
            ],
            data: vec![101],
        };
        let blockhash = banks.get_latest_blockhash().await.unwrap();
        let tx =
            Transaction::new_signed_with_payer(&[ix], Some(&payer.pubkey()), &[&payer], blockhash);
        banks.process_transaction(tx).await.unwrap();
        let created = banks.get_account(derived).await.unwrap().expect("core");
        assert_eq!(created.owner, mpl_core::ID);
        assert!(created.data.len() > 1);
        let rent = banks
            .get_rent()
            .await
            .unwrap()
            .minimum_balance(created.data.len());
        assert!(created.lamports >= rent);
        if prefund == 0 {
            empty_lamports = created.lamports;
        } else {
            assert_eq!(created.lamports, empty_lamports);
        }
        let payer_after = banks.get_balance(payer.pubkey()).await.unwrap();
        assert_eq!(
            payer_before + prefund - payer_after,
            created.lamports + 5_000
        );
    }
}
