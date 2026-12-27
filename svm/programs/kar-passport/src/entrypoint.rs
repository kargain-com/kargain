//! BPF entrypoint — config + gateway-only bridge paths with Metaplex Core CPI.

use borsh::{BorshDeserialize, BorshSerialize};
use kargain_bonded_challenge::{ChallengeAccount, CHALLENGE_SEED};
use kargain_events::generated;
use kargain_events::ops_log;
use kargain_events::passport_terminal::{emit_verification_lapsed, emit_verification_stood};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint::ProgramResult,
    program::invoke,
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};

use crate::account::into_program_error;
use crate::bridge::{
    check_bridge_burn, check_bridge_mint, check_bridge_reset_on_unlock, check_set_bridge_gateway,
    check_set_custody_lock, is_bridge_gateway_signer,
};
use crate::challenge::{
    append_dispute_withdrawn_record, challenge_config_from_passport, challenge_pda_for,
    check_open_challenge, emit_challenge_event, run_conclude_challenge, run_judge_challenge, run_open_challenge,
    run_withdraw_challenge, PassportHooks,
};
use crate::claims::withdraw_claim_ix;
use crate::core_asset::{
    create_asset_with_freeze, is_live_core_asset, read_owner, read_uri, set_frozen, thaw_and_burn,
    transfer_asset, update_uri,
};
use crate::instruction::PassportIx;
use crate::may::process_may;
use crate::records::{
    check_append_attestation, check_append_record, check_report_discrepancy,
    append_record_checked, gate_and_read_owner, RECORD_TYPE_ATTESTATION, RECORD_TYPE_DISCREPANCY,
};
use crate::seeds::{asset_pda, config_pda, state_pda, CONFIG_SEED, STATE_SEED};
use crate::state::{
    PassportConfig, PassportState, Status, PASSPORT_CONFIG_DISCRIMINATOR, PASSPORT_STATE_SPACE,
};
use crate::uri::{check_mint_uri, check_set_uri};
use crate::verify::check_verify_passport;
use kargain_bonded_challenge::JudgeOutcome;

fn require_system_account(system: &AccountInfo) -> ProgramResult {
    kargain_account_load::require_system(system)
}

fn require_core_and_system(core: &AccountInfo, system: &AccountInfo) -> ProgramResult {
    kargain_account_load::require_exec(core, &kargain_account_load::CORE_PROGRAM_ID)?;
    kargain_account_load::require_system(system)
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let ix = PassportIx::try_from_slice(data).map_err(|_| ProgramError::InvalidInstructionData)?;
    match ix {
        PassportIx::Initialize {
            namespace,
            local_eid,
            endpoint_program,
            dispute_deposit,
            staking_program,
            forfeit_recipient,
        } => initialize(
            program_id,
            accounts,
            namespace,
            local_eid,
            endpoint_program,
            dispute_deposit,
            staking_program,
            forfeit_recipient,
        ),
        PassportIx::SetBridgeGateway { gateway } => set_bridge_gateway(program_id, accounts, gateway),
        PassportIx::MintPassport { uri } => mint_passport(program_id, accounts, uri),
        PassportIx::SetPassportUri { token_id, uri } => {
            set_passport_uri(program_id, accounts, token_id, uri)
        }
        PassportIx::May { token_id, intent } => process_may(program_id, accounts, token_id, intent),
        PassportIx::AppendRecord {
            token_id,
            record_type,
            description,
            evidence_cid,
        } => append_record(
            program_id,
            accounts,
            token_id,
            record_type,
            description,
            evidence_cid,
        ),
        PassportIx::SetCustodyLock { token_id, locked } => {
            set_custody_lock(program_id, accounts, token_id, locked)
        }
        PassportIx::BridgeMint {
            to,
            token_id,
            uri,
        } => bridge_mint(program_id, accounts, to, token_id, uri),
        PassportIx::BridgeBurn { token_id } => bridge_burn(program_id, accounts, token_id),
        PassportIx::BridgeResetOnUnlock { token_id, uri } => {
            bridge_reset_on_unlock(program_id, accounts, token_id, uri)
        }
        PassportIx::SetStakingProgram { staking_program } => {
            set_staking_program(program_id, accounts, staking_program)
        }
        PassportIx::VerifyPassport { token_id } => verify_passport(program_id, accounts, token_id),
        PassportIx::OpenChallenge { token_id } => open_challenge(program_id, accounts, token_id),
        PassportIx::WithdrawChallenge { token_id } => {
            withdraw_challenge(program_id, accounts, token_id)
        }
        PassportIx::JudgeChallenge {
            token_id,
            outcome,
        } => judge_challenge(program_id, accounts, token_id, outcome),
        PassportIx::ConcludeChallenge { token_id } => {
            conclude_challenge(program_id, accounts, token_id)
        }
        PassportIx::WithdrawClaim => withdraw_claim_ix(program_id, accounts),
        PassportIx::SetDisputeDeposit { dispute_deposit } => {
            set_dispute_deposit(program_id, accounts, dispute_deposit)
        }
        PassportIx::ReportDiscrepancy {
            token_id,
            description,
            evidence_cid,
        } => report_discrepancy(program_id, accounts, token_id, description, evidence_cid),
        PassportIx::AppendAttestation {
            token_id,
            description,
            evidence_cid,
        } => append_attestation(program_id, accounts, token_id, description, evidence_cid),
        PassportIx::TransferPassport { token_id } => {
            transfer_passport(program_id, accounts, token_id)
        }
        PassportIx::AddEncumbranceSource {
            program_id: source_program,
            seed_prefix,
        } => add_encumbrance_source(program_id, accounts, source_program, seed_prefix),
        PassportIx::RemoveEncumbranceSource { program_id: source_program } => {
            remove_encumbrance_source(program_id, accounts, source_program)
        }
    }
}

fn initialize(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    namespace: u128,
    local_eid: u32,
    endpoint_program: [u8; 32],
    dispute_deposit: u64,
    staking_program: [u8; 32],
    forfeit_recipient: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let authority = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    require_system_account(system)?;
    if !authority.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (expected, bump) = config_pda(program_id);
    if config.key != &expected {
        return Err(ProgramError::InvalidSeeds);
    }
    let next = crate::state::token_id_from_parts(namespace, 1);
    let record = PassportConfig {
        discriminator: PASSPORT_CONFIG_DISCRIMINATOR,
        authority: authority.key.to_bytes(),
        namespace,
        local_eid,
        endpoint_program,
        dispute_deposit,
        staking_program,
        bridge_gateway: [0u8; 32],
        forfeit_recipient,
        next_token_id: next,
        encumbrance_sources: vec![],
        bump,
    };
    let encoded = borsh::to_vec(&record).map_err(|_| ProgramError::InvalidAccountData)?;
    kargain_account_load::create_pda(
        program_id,
        authority,
        config,
        system,
        encoded.len(),
        &expected,
        &[CONFIG_SEED, &[bump]],
    )?;
    config.try_borrow_mut_data()?[..encoded.len()].copy_from_slice(&encoded);
    ops_log!("kar-passport Initialize ok");
    Ok(())
}

fn load_config(program_id: &Pubkey, config: &AccountInfo) -> Result<PassportConfig, ProgramError> {
    let (expected, _) = config_pda(program_id);
    kargain_account_load::load(
        config,
        program_id,
        &expected,
        &PASSPORT_CONFIG_DISCRIMINATOR,
        |_| true,
    )
}

fn save_config(config_ai: &AccountInfo, cfg: &PassportConfig) -> ProgramResult {
    let encoded = borsh::to_vec(cfg).map_err(|_| ProgramError::InvalidAccountData)?;
    let mut data = config_ai.try_borrow_mut_data()?;
    if data.len() != encoded.len() {
        // Grow/shrink path must realloc first so lengths match exactly (try_from_slice).
        return Err(ProgramError::AccountDataTooSmall);
    }
    data.copy_from_slice(&encoded);
    Ok(())
}

/// Realloc config to `new_len`, moving rent to/from `payer`. Growth capped at 10_240 B/ix.
fn resize_config_account<'a>(
    config: &AccountInfo<'a>,
    payer: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    new_len: usize,
) -> ProgramResult {
    const MAX_GROWTH: usize = 10_240;
    let old_len = config.data_len();
    if new_len > old_len {
        let growth = new_len - old_len;
        if growth > MAX_GROWTH {
            return Err(into_program_error(
                kargain_errors::KargainError::EncumbranceConfigGrowthTooLarge,
            ));
        }
    }
    if system.key != &system_program::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let rent = Rent::get()?;
    let new_minimum = rent.minimum_balance(new_len);
    let old_lamports = config.lamports();
    if new_minimum > old_lamports {
        let deficit = new_minimum - old_lamports;
        invoke(
            &system_instruction::transfer(payer.key, config.key, deficit),
            &[payer.clone(), config.clone(), system.clone()],
        )?;
    }
    config.resize(new_len)?;
    if new_len < old_len {
        let new_minimum_after = rent.minimum_balance(new_len);
        let current = config.lamports();
        if current > new_minimum_after {
            let excess = current - new_minimum_after;
            **config.try_borrow_mut_lamports()? -= excess;
            **payer.try_borrow_mut_lamports()? += excess;
        }
    }
    Ok(())
}

fn require_config_authority(
    program_id: &Pubkey,
    config: &AccountInfo,
    authority: &AccountInfo,
) -> Result<PassportConfig, ProgramError> {
    let cfg = load_config(program_id, config)?;
    kargain_config_authority::admit_config_authority(
        authority.is_signer,
        &authority.key.to_bytes(),
        &cfg.authority,
    )?;
    Ok(cfg)
}

fn add_encumbrance_source(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    source_program: [u8; 32],
    seed_prefix: Vec<u8>,
) -> ProgramResult {
    use kargain_encumbrance::{
        require_valid_seed_prefix, EncumbranceSourceEntry, MAX_ENCUMBRANCE_SOURCES,
    };

    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let authority = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_account(system)?;
    require_valid_seed_prefix(&seed_prefix).map_err(into_program_error)?;
    let mut cfg = require_config_authority(program_id, config, authority)?;
    if cfg.encumbrance_sources.len() >= MAX_ENCUMBRANCE_SOURCES {
        return Err(into_program_error(
            kargain_errors::KargainError::TooManyEncumbranceSources,
        ));
    }
    if cfg
        .encumbrance_sources
        .iter()
        .any(|e| e.program_id == source_program)
    {
        return Err(into_program_error(
            kargain_errors::KargainError::SourceAlreadyRegistered,
        ));
    }
    cfg.encumbrance_sources.push(EncumbranceSourceEntry {
        program_id: source_program,
        seed_prefix,
    });
    let encoded = borsh::to_vec(&cfg).map_err(|_| ProgramError::InvalidAccountData)?;
    resize_config_account(config, payer, system, encoded.len())?;
    save_config(config, &cfg)?;
    ops_log!("kar-passport AddEncumbranceSource ok");
    Ok(())
}

fn remove_encumbrance_source(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    source_program: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let authority = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_account(system)?;
    let mut cfg = require_config_authority(program_id, config, authority)?;
    let Some(idx) = cfg
        .encumbrance_sources
        .iter()
        .position(|e| e.program_id == source_program)
    else {
        return Err(into_program_error(
            kargain_errors::KargainError::SourceNotRegistered,
        ));
    };
    // Swap-remove — same as EVM removeEncumbranceSource.
    let last = cfg.encumbrance_sources.len() - 1;
    cfg.encumbrance_sources.swap(idx, last);
    cfg.encumbrance_sources.pop();
    let encoded = borsh::to_vec(&cfg).map_err(|_| ProgramError::InvalidAccountData)?;
    resize_config_account(config, payer, system, encoded.len())?;
    save_config(config, &cfg)?;
    ops_log!("kar-passport RemoveEncumbranceSource ok");
    Ok(())
}

fn load_state(
    program_id: &Pubkey,
    state: &AccountInfo,
    token_id: &[u8; 32],
) -> Result<PassportState, ProgramError> {
    let (expected, _) = state_pda(program_id, token_id);
    load_state_at(program_id, state, &expected, token_id)
}

fn load_state_at(
    program_id: &Pubkey,
    state: &AccountInfo,
    expected: &Pubkey,
    token_id: &[u8; 32],
) -> Result<PassportState, ProgramError> {
    kargain_account_load::load_padded(
        state,
        program_id,
        expected,
        &crate::state::PASSPORT_STATE_DISCRIMINATOR,
        |st: &PassportState| &st.token_id == token_id,
    )
}

fn save_state(state_ai: &AccountInfo, st: &PassportState) -> ProgramResult {
    let encoded = borsh::to_vec(st).map_err(|_| ProgramError::InvalidAccountData)?;
    let mut data = state_ai.try_borrow_mut_data()?;
    if data.len() < encoded.len() {
        return Err(ProgramError::AccountDataTooSmall);
    }
    for b in data.iter_mut() {
        *b = 0;
    }
    data[..encoded.len()].copy_from_slice(&encoded);
    Ok(())
}

fn require_gateway(cfg: &PassportConfig, gateway: &AccountInfo) -> ProgramResult {
    if !gateway.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !is_bridge_gateway_signer(&cfg.bridge_gateway, &gateway.key.to_bytes()) {
        return Err(into_program_error(
            kargain_errors::KargainError::NotBridgeGateway,
        ));
    }
    Ok(())
}

fn set_bridge_gateway(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    gateway: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let authority = next_account_info(iter)?;
    let mut cfg = require_config_authority(program_id, config, authority)?;
    check_set_bridge_gateway(cfg.bridge_gateway != [0u8; 32], gateway == [0u8; 32])
        .map_err(into_program_error)?;
    cfg.bridge_gateway = gateway;
    save_config(config, &cfg)?;
    ops_log!("kar-passport SetBridgeGateway ok");
    Ok(())
}

fn set_staking_program(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    staking_program: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let authority = next_account_info(iter)?;
    let mut cfg = require_config_authority(program_id, config, authority)?;
    if staking_program == [0u8; 32] {
        return Err(into_program_error(kargain_errors::KargainError::ZeroAddress));
    }
    cfg.staking_program = staking_program;
    save_config(config, &cfg)?;
    ops_log!("kar-passport SetStakingProgram ok");
    Ok(())
}

/// Accounts: config, asset, state, stake, verifier(signer)
fn verify_passport(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let stake = next_account_info(iter)?;
    let verifier = next_account_info(iter)?;

    if !verifier.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let cfg = load_config(program_id, config)?;
    let mut st = load_state(program_id, state, &token_id)?;
    kargain_account_load::bind_passport_asset(program_id, &token_id, asset)?;
    let live = is_live_core_asset(asset);
    let asset_owner = if live {
        read_owner(asset)?
    } else {
        Pubkey::default()
    };

    let staking_program = Pubkey::new_from_array(cfg.staking_program);
    kar_pro_staking::prove_active_verifier_account(stake, &verifier.key.to_bytes(), &staking_program)?;

    check_verify_passport(
        live,
        st.custody_locked,
        st.burned,
        st.status,
        &asset_owner,
        verifier.key,
    )
    .map_err(into_program_error)?;

    let now = Clock::get()?.unix_timestamp as u64;
    st.status = Status::Verified;
    st.verifier = verifier.key.to_bytes();
    st.verified_at = now;
    save_state(state, &st)?;
    generated::emit_kar_passport_passport_verified(token_id, verifier.key.to_bytes());
    ops_log!("kar-passport VerifyPassport ok");
    Ok(())
}

fn create_state_account<'info>(
    program_id: &Pubkey,
    state: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    token_id: &[u8; 32],
    state_key: &Pubkey,
    state_bump: u8,
) -> ProgramResult {
    if state.key != state_key {
        return Err(ProgramError::InvalidSeeds);
    }
    if system.key != &system_program::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    kargain_account_load::create_pda(
        program_id,
        payer,
        state,
        system,
        PASSPORT_STATE_SPACE,
        state_key,
        &[STATE_SEED, token_id, &[state_bump]],
    )
}

fn mint_passport(program_id: &Pubkey, accounts: &[AccountInfo], uri: String) -> ProgramResult {
    check_mint_uri(&uri).map_err(into_program_error)?;
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let owner = next_account_info(iter)?;
    let freeze_authority = next_account_info(iter)?;
    let gateway_config = next_account_info(iter)?;
    let core = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    require_core_and_system(core, system)?;

    let mut cfg = load_config(program_id, config)?;
    // Admission sole owner: crate::mint_admit::admit_mint_passport (L below).
    let plan = crate::mint_admit::admit_mint_passport(
        program_id,
        &cfg,
        payer.is_signer,
        owner.key,
        freeze_authority.key,
        gateway_config.key,
        gateway_config.owner,
        asset.key,
    )?;
    if is_live_core_asset(asset) {
        return Err(into_program_error(kargain_errors::KargainError::TokenExists));
    }
    let uri_for_event = uri.clone();

    create_asset_with_freeze(
        asset,
        payer,
        owner,
        config,
        &plan.freeze,
        core,
        system,
        &plan.token_id,
        uri,
        false,
        &plan.asset_key,
        plan.asset_bump,
        cfg.bump,
    )?;
    create_state_account(
        program_id,
        state,
        payer,
        system,
        &plan.token_id,
        &plan.state_key,
        plan.state_bump,
    )?;
    let st = PassportState::new_unverified(plan.token_id, plan.state_bump);
    save_state(state, &st)?;

    cfg.next_token_id = plan.next_token_id;
    save_config(config, &cfg)?;
    generated::emit_kar_passport_passport_minted(
        owner.key.to_bytes(),
        plan.token_id,
        uri_for_event,
    );
    ops_log!("kar-passport MintPassport ok");
    Ok(())
}

/// Derive the expected PermanentFreezeDelegate for a passport config.
///
/// `gateway_config` must be the bound config PDA; its runtime `owner` is the
/// gateway program id. Thin AccountInfo wrapper over
/// [`crate::mint_admit::admit_bound_gateway_freeze`]. Used by [`bridge_mint`].
fn require_bound_gateway_freeze(
    cfg: &PassportConfig,
    gateway_config: &AccountInfo,
) -> Result<Pubkey, ProgramError> {
    crate::mint_admit::admit_bound_gateway_freeze(cfg, gateway_config.key, gateway_config.owner)
        .map_err(Into::into)
}

fn set_passport_uri(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
    uri: String,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let owner = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let core = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    require_core_and_system(core, system)?;

    if !owner.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let cfg = load_config(program_id, config)?;
    let mut st = load_state(program_id, state, &token_id)?;
    kargain_account_load::bind_passport_asset(program_id, &token_id, asset)?;
    let current = read_uri(asset)?;
    let asset_owner = read_owner(asset)?;
    let outcome = check_set_uri(
        st.custody_locked,
        asset_owner == *owner.key,
        &uri,
        &current,
        st.status,
    )
    .map_err(into_program_error)?;
    let reset = matches!(
        outcome,
        crate::uri::UriSetOutcome::Applied {
            reset_verification: true
        }
    );
    let uri_for_event = uri.clone();

    let seeds: &[&[u8]] = &[CONFIG_SEED, &[cfg.bump]];
    update_uri(asset, payer, config, core, system, uri, seeds)?;
    if reset {
        st.status = Status::Unverified;
        st.verifier = [0u8; 32];
        st.verified_at = 0;
        save_state(state, &st)?;
        generated::emit_kar_passport_verification_reset(token_id, owner.key.to_bytes());
    }
    generated::emit_kar_passport_passport_uriupdated(
        token_id,
        uri_for_event,
        owner.key.to_bytes(),
    );
    ops_log!("kar-passport SetPassportUri ok");
    Ok(())
}

/// Accounts: config, gateway(signer), asset, state, payer, freeze(signer), core, system
fn set_custody_lock(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
    locked: bool,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let gateway = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let freeze = next_account_info(iter)?;
    let core = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    require_core_and_system(core, system)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let cfg = load_config(program_id, config)?;
    require_gateway(&cfg, gateway)?;
    kargain_account_load::bind_passport_asset(program_id, &token_id, asset)?;
    let live = is_live_core_asset(asset);
    check_set_custody_lock(true, &token_id, cfg.namespace, live).map_err(into_program_error)?;
    let mut st = load_state(program_id, state, &token_id)?;

    set_frozen(asset, payer, freeze, core, system, locked)?;
    st.custody_locked = locked;
    save_state(state, &st)?;
    generated::emit_kar_passport_custody_lock_set(token_id, u8::from(locked));
    ops_log!("kar-passport SetCustodyLock locked={}", locked);
    Ok(())
}

/// Accounts: config, gateway(signer), asset, state, payer, to, freeze_authority, core, system
fn bridge_mint(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    to: [u8; 32],
    token_id: [u8; 32],
    uri: String,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let gateway = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let owner = next_account_info(iter)?;
    let freeze_authority = next_account_info(iter)?;
    let core = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    require_core_and_system(core, system)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if owner.key.to_bytes() != to {
        return Err(ProgramError::InvalidArgument);
    }
    let cfg = load_config(program_id, config)?;
    require_gateway(&cfg, gateway)?;
    let expected_freeze = require_bound_gateway_freeze(&cfg, gateway)?;
    crate::mint_admit::admit_freeze_authority_key(&expected_freeze, freeze_authority.key)?;
    let (asset_key, asset_bump) = asset_pda(program_id, &token_id);
    if asset.key != &asset_key {
        return Err(ProgramError::InvalidSeeds);
    }
    let exists = is_live_core_asset(asset);
    check_bridge_mint(true, &token_id, cfg.namespace, exists, &uri).map_err(into_program_error)?;
    let (state_key, state_bump) = state_pda(program_id, &token_id);

    create_asset_with_freeze(
        asset,
        payer,
        owner,
        config,
        freeze_authority.key,
        core,
        system,
        &token_id,
        uri.clone(),
        false,
        &asset_key,
        asset_bump,
        cfg.bump,
    )?;

    // State PDA: create if nothing at the derived address, including a
    // prefunded nothing. After foreign burn, state may remain as tombstone —
    // reuse it (D-17).
    if kargain_account_load::is_nothing_at(state, &state_key) {
        create_state_account(
            program_id,
            state,
            payer,
            system,
            &token_id,
            &state_key,
            state_bump,
        )?;
        let st = PassportState::new_unverified(token_id, state_bump);
        save_state(state, &st)?;
    } else {
        let mut st = load_state_at(program_id, state, &state_key, &token_id)?;
        st.status = Status::Unverified;
        st.verifier = [0u8; 32];
        st.verified_at = 0;
        st.custody_locked = false;
        st.burned = false;
        save_state(state, &st)?;
    }
    generated::emit_kar_passport_passport_bridge_minted(to, token_id, uri);
    ops_log!("kar-passport BridgeMint ok");
    Ok(())
}

/// Accounts: config, gateway(signer), asset, state, payer, owner(signer), freeze(signer), core, system
fn bridge_burn(program_id: &Pubkey, accounts: &[AccountInfo], token_id: [u8; 32]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let gateway = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let owner = next_account_info(iter)?;
    let freeze = next_account_info(iter)?;
    let core = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    require_core_and_system(core, system)?;

    if !payer.is_signer || !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let cfg = load_config(program_id, config)?;
    require_gateway(&cfg, gateway)?;
    kargain_account_load::bind_passport_asset(program_id, &token_id, asset)?;
    let live = is_live_core_asset(asset);
    check_bridge_burn(true, &token_id, cfg.namespace, live).map_err(into_program_error)?;
    let asset_owner = read_owner(asset)?;
    if asset_owner != *owner.key {
        return Err(into_program_error(
            kargain_errors::KargainError::NotRepresentationOwner,
        ));
    }

    thaw_and_burn(asset, payer, owner, freeze, core, system)?;

    let mut st = load_state(program_id, state, &token_id)?;
    st.burned = true;
    st.custody_locked = false;
    st.status = Status::Unverified;
    st.verifier = [0u8; 32];
    st.verified_at = 0;
    save_state(state, &st)?;
    generated::emit_kar_passport_passport_bridge_burned(token_id);
    ops_log!("kar-passport BridgeBurn ok");
    Ok(())
}

/// Accounts: config, gateway(signer), asset, state, payer, freeze(signer), core, system
fn bridge_reset_on_unlock(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
    uri: String,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let gateway = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let freeze = next_account_info(iter)?;
    let core = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    require_core_and_system(core, system)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let cfg = load_config(program_id, config)?;
    require_gateway(&cfg, gateway)?;
    let (expected_asset, _) = asset_pda(program_id, &token_id);
    if asset.key != &expected_asset {
        return Err(ProgramError::InvalidSeeds);
    }
    if asset.owner != &kargain_account_load::CORE_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let live = is_live_core_asset(asset);
    let mut st = load_state(program_id, state, &token_id)?;
    let plan = check_bridge_reset_on_unlock(
        true,
        &token_id,
        cfg.namespace,
        live,
        st.status,
        &uri,
    )
    .map_err(into_program_error)?;

    // Thaw if frozen (home may have been frozen while abroad).
    set_frozen(asset, payer, freeze, core, system, false)?;

    if plan.adopt_uri {
        let seeds: &[&[u8]] = &[CONFIG_SEED, &[cfg.bump]];
        update_uri(asset, payer, config, core, system, uri, seeds)?;
    }

    st.status = Status::Unverified;
    st.verifier = [0u8; 32];
    st.verified_at = 0;
    st.custody_locked = false;
    save_state(state, &st)?;
    if plan.emit_verification_reset {
        generated::emit_kar_passport_verification_reset(token_id, gateway.key.to_bytes());
    }
    generated::emit_kar_passport_custody_lock_set(token_id, 0);
    ops_log!("kar-passport BridgeResetOnUnlock ok");
    Ok(())
}

// ---- Records ----

/// Accounts: config, asset, state, record, author(signer), payer, system
fn append_record(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
    record_type: String,
    description: String,
    evidence_cid: String,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let record = next_account_info(iter)?;
    let author = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let system = next_account_info(iter)?;

    if !author.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_account(system)?;
    let _cfg = load_config(program_id, config)?;
    let mut st = load_state(program_id, state, &token_id)?;
    let (live, owner) = gate_and_read_owner(program_id, &token_id, asset)?;
    check_append_record(
        live,
        st.burned,
        st.custody_locked,
        owner == *author.key,
        &record_type,
        &description,
    )
    .map_err(into_program_error)?;
    let now = Clock::get()?.unix_timestamp as u64;
    append_record_checked(
        program_id,
        asset,
        &mut st,
        record,
        payer,
        system,
        author.key.to_bytes(),
        record_type,
        description,
        evidence_cid,
        now,
    )?;
    save_state(state, &st)?;
    Ok(())
}

/// Accounts: config, asset, state, record, reporter(signer), payer, system
fn report_discrepancy(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
    description: String,
    evidence_cid: String,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let record = next_account_info(iter)?;
    let reporter = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let system = next_account_info(iter)?;

    if !reporter.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_account(system)?;
    let _cfg = load_config(program_id, config)?;
    let mut st = load_state(program_id, state, &token_id)?;
    let (live, _) = gate_and_read_owner(program_id, &token_id, asset)?;
    check_report_discrepancy(live, st.burned, st.custody_locked, &description)
        .map_err(into_program_error)?;
    let now = Clock::get()?.unix_timestamp as u64;
    append_record_checked(
        program_id,
        asset,
        &mut st,
        record,
        payer,
        system,
        reporter.key.to_bytes(),
        RECORD_TYPE_DISCREPANCY.to_string(),
        description,
        evidence_cid,
        now,
    )?;
    save_state(state, &st)?;
    Ok(())
}

/// Accounts: config, asset, state, record, attester(signer), stake, payer, system
fn append_attestation(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
    description: String,
    evidence_cid: String,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let record = next_account_info(iter)?;
    let attester = next_account_info(iter)?;
    let stake = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let system = next_account_info(iter)?;

    if !attester.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_account(system)?;
    let cfg = load_config(program_id, config)?;
    let mut st = load_state(program_id, state, &token_id)?;
    let (live, _) = gate_and_read_owner(program_id, &token_id, asset)?;
    let staking_program = Pubkey::new_from_array(cfg.staking_program);
    kar_pro_staking::prove_active_verifier_account(
        stake,
        &attester.key.to_bytes(),
        &staking_program,
    )?;
    check_append_attestation(
        live,
        st.burned,
        st.custody_locked,
        &description,
        attester.key,
    )
    .map_err(into_program_error)?;
    let now = Clock::get()?.unix_timestamp as u64;
    append_record_checked(
        program_id,
        asset,
        &mut st,
        record,
        payer,
        system,
        attester.key.to_bytes(),
        RECORD_TYPE_ATTESTATION.to_string(),
        description,
        evidence_cid,
        now,
    )?;
    save_state(state, &st)?;
    Ok(())
}

// ---- Challenge ----

fn create_pda<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    account: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    space: usize,
    seeds: &[&[u8]],
) -> ProgramResult {
    let derived = Pubkey::create_program_address(seeds, program_id)
        .map_err(|_| ProgramError::InvalidSeeds)?;
    kargain_account_load::create_pda(program_id, payer, account, system, space, &derived, seeds)
}

fn pay_native<'a>(
    from: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    amount: u64,
    system: &AccountInfo<'a>,
) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    invoke(
        &system_instruction::transfer(from.key, to.key, amount),
        &[from.clone(), to.clone(), system.clone()],
    )
}

fn load_challenge(
    program_id: &Pubkey,
    challenge: &AccountInfo,
    token_id: &[u8; 32],
) -> Result<ChallengeAccount, ProgramError> {
    let (expected, _) = challenge_pda_for(program_id, token_id);
    kargain_account_load::load(
        challenge,
        program_id,
        &expected,
        &kargain_bonded_challenge::CHALLENGE_ACCOUNT_DISCRIMINATOR,
        |c: &ChallengeAccount| &c.subject_id == token_id,
    )
}

fn save_challenge(challenge: &AccountInfo, account: &ChallengeAccount) -> ProgramResult {
    let mut data = challenge.try_borrow_mut_data()?;
    account
        .serialize(&mut &mut data[..])
        .map_err(|_| ProgramError::AccountDataTooSmall)
}

/// Accounts: challenger(signer), config, asset, state, challenge, system, payer(signer)
fn open_challenge(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let challenger = next_account_info(iter)?;
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let challenge_info = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    let payer = next_account_info(iter)?;

    if !challenger.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_account(system)?;
    let cfg = load_config(program_id, config)?;
    let mut st = load_state(program_id, state, &token_id)?;
    let (live, owner) = gate_and_read_owner(program_id, &token_id, asset)?;
    check_open_challenge(live, st.burned, st.custody_locked, st.status)
        .map_err(into_program_error)?;

    let (chkey, chbump) = challenge_pda_for(program_id, &token_id);
    if challenge_info.key != &chkey {
        return Err(ProgramError::InvalidSeeds);
    }
    match kargain_account_load::load_or_absent::<ChallengeAccount>(
        challenge_info,
        program_id,
        &chkey,
        &kargain_bonded_challenge::CHALLENGE_ACCOUNT_DISCRIMINATOR,
        |c| &c.subject_id == &token_id,
    )? {
        kargain_account_load::Loaded::Record(existing) => {
            if existing.is_active() {
                return Err(into_program_error(
                    kargain_errors::KargainError::DisputeActive,
                ));
            }
        }
        kargain_account_load::Loaded::Nothing => {
            create_pda(
                program_id,
                payer,
                challenge_info,
                system,
                ChallengeAccount::SPACE,
                &[CHALLENGE_SEED, &token_id, &[chbump]],
            )?;
        }
    }

    let now = Clock::get()?.unix_timestamp as u64;
    let hooks = PassportHooks {
        state: &mut st,
        asset_owner: owner.to_bytes(),
        dispute_deposit: cfg.dispute_deposit,
        judge_qualified: false,
        pending_withdraw_record: false,
    };
    let ch_cfg = challenge_config_from_passport(&cfg);
    let (account, ev) = run_open_challenge(
        &ch_cfg,
        &hooks,
        token_id,
        challenger.key.to_bytes(),
        cfg.dispute_deposit,
        now,
        chbump,
    )
    .map_err(into_program_error)?;
    pay_native(challenger, challenge_info, cfg.dispute_deposit, system)?;
    save_challenge(challenge_info, &account)?;
    st.status = Status::Disputed;
    save_state(state, &st)?;
    generated::emit_kar_passport_passport_disputed(token_id, challenger.key.to_bytes());
    emit_challenge_event(&ev);
    ops_log!("kar-passport OpenChallenge ok");
    Ok(())
}

/// Accounts: challenger(signer), config, asset, state, challenge, record, system, payer(signer)
fn withdraw_challenge(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let challenger = next_account_info(iter)?;
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let challenge_info = next_account_info(iter)?;
    let record = next_account_info(iter)?;
    let system = next_account_info(iter)?;
    let payer = next_account_info(iter)?;

    if !challenger.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_system_account(system)?;
    let cfg = load_config(program_id, config)?;
    let mut st = load_state(program_id, state, &token_id)?;
    let (_, owner) = gate_and_read_owner(program_id, &token_id, asset)?;
    let mut account = load_challenge(program_id, challenge_info, &token_id)?;
    let now = Clock::get()?.unix_timestamp as u64;
    let mut hooks = PassportHooks {
        state: &mut st,
        asset_owner: owner.to_bytes(),
        dispute_deposit: cfg.dispute_deposit,
        judge_qualified: false,
        pending_withdraw_record: false,
    };
    let ch_cfg = challenge_config_from_passport(&cfg);
    let (ev, disposition) = run_withdraw_challenge(
        &mut account,
        &mut hooks,
        challenger.key.to_bytes(),
        now,
    )
    .map_err(into_program_error)?;
    save_challenge(challenge_info, &account)?;
    if hooks.pending_withdraw_record {
        append_dispute_withdrawn_record(
            program_id,
            asset,
            &mut st,
            record,
            payer,
            system,
            challenger.key.to_bytes(),
            now,
        )?;
    }
    // Bond moves after the record create so a later system CPI cannot drop it.
    {
        let mut from = challenge_info.try_borrow_mut_lamports()?;
        let mut to = challenger.try_borrow_mut_lamports()?;
        crate::challenge::transfer_bond(&mut from, &mut to, disposition.amount)
            .map_err(into_program_error)?;
    }
    save_state(state, &st)?;
    emit_verification_stood(token_id);
    emit_challenge_event(&ev);
    ops_log!("kar-passport WithdrawChallenge ok");
    let _ = ch_cfg;
    Ok(())
}

/// Accounts: judge(signer), config, asset, state, challenge, bond_recipient, stake, staking_program, payer(signer)
fn judge_challenge(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
    outcome: u8,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let judge = next_account_info(iter)?;
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let challenge_info = next_account_info(iter)?;
    let bond_recipient = next_account_info(iter)?;
    let stake = next_account_info(iter)?;
    let staking_program = next_account_info(iter)?;
    let payer = next_account_info(iter)?;

    if !judge.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let outcome = match outcome {
        0 => JudgeOutcome::Upheld,
        1 => JudgeOutcome::Rejected,
        _ => return Err(ProgramError::InvalidInstructionData),
    };
    let cfg = load_config(program_id, config)?;
    kargain_account_load::require_exec(
        staking_program,
        &Pubkey::new_from_array(cfg.staking_program),
    )?;
    let mut st = load_state(program_id, state, &token_id)?;
    let (_, owner) = gate_and_read_owner(program_id, &token_id, asset)?;
    kar_pro_staking::prove_active_verifier_account(
        stake,
        &judge.key.to_bytes(),
        staking_program.key,
    )?;
    let judge_qualified = true;
    let mut account = load_challenge(program_id, challenge_info, &token_id)?;
    let now = Clock::get()?.unix_timestamp as u64;
    let mut hooks = PassportHooks {
        state: &mut st,
        asset_owner: owner.to_bytes(),
        dispute_deposit: cfg.dispute_deposit,
        judge_qualified,
        pending_withdraw_record: false,
    };
    let ch_cfg = challenge_config_from_passport(&cfg);
    let (ev, disposition) = run_judge_challenge(
        &mut account,
        &ch_cfg,
        &mut hooks,
        judge.key.to_bytes(),
        outcome,
        now,
    )
    .map_err(into_program_error)?;
    if bond_recipient.key.to_bytes() != disposition.recipient {
        return Err(ProgramError::InvalidAccountData);
    }
    {
        let mut from = challenge_info.try_borrow_mut_lamports()?;
        let mut to = bond_recipient.try_borrow_mut_lamports()?;
        crate::challenge::transfer_bond(&mut from, &mut to, disposition.amount)
            .map_err(into_program_error)?;
    }
    save_challenge(challenge_info, &account)?;
    save_state(state, &st)?;
    match outcome {
        JudgeOutcome::Upheld => emit_verification_lapsed(token_id),
        JudgeOutcome::Rejected => emit_verification_stood(token_id),
    }
    emit_challenge_event(&ev);
    ops_log!("kar-passport JudgeChallenge ok");
    Ok(())
}

/// Accounts: config, asset, state, challenge, bond_recipient, payer(signer)
fn conclude_challenge(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let challenge_info = next_account_info(iter)?;
    let bond_recipient = next_account_info(iter)?;
    let payer = next_account_info(iter)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let cfg = load_config(program_id, config)?;
    let mut st = load_state(program_id, state, &token_id)?;
    let (_, owner) = gate_and_read_owner(program_id, &token_id, asset)?;
    let mut account = load_challenge(program_id, challenge_info, &token_id)?;
    let now = Clock::get()?.unix_timestamp as u64;
    let mut hooks = PassportHooks {
        state: &mut st,
        asset_owner: owner.to_bytes(),
        dispute_deposit: cfg.dispute_deposit,
        judge_qualified: false,
        pending_withdraw_record: false,
    };
    let ch_cfg = challenge_config_from_passport(&cfg);
    let (ev, disposition) =
        run_conclude_challenge(&mut account, &ch_cfg, &mut hooks, now).map_err(into_program_error)?;
    if bond_recipient.key.to_bytes() != disposition.recipient {
        return Err(ProgramError::InvalidAccountData);
    }
    {
        let mut from = challenge_info.try_borrow_mut_lamports()?;
        let mut to = bond_recipient.try_borrow_mut_lamports()?;
        crate::challenge::transfer_bond(&mut from, &mut to, disposition.amount)
            .map_err(into_program_error)?;
    }
    save_challenge(challenge_info, &account)?;
    save_state(state, &st)?;
    emit_verification_lapsed(token_id);
    emit_challenge_event(&ev);
    ops_log!("kar-passport ConcludeChallenge ok");
    let _ = program_id;
    Ok(())
}

fn set_dispute_deposit(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    dispute_deposit: u64,
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let authority = next_account_info(iter)?;
    let mut cfg = require_config_authority(program_id, config, authority)?;
    if dispute_deposit == 0 {
        return Err(into_program_error(
            kargain_errors::KargainError::ZeroDisputeDeposit,
        ));
    }
    let previous = cfg.dispute_deposit;
    cfg.dispute_deposit = dispute_deposit;
    save_config(config, &cfg)?;
    generated::emit_kar_passport_dispute_deposit_updated(previous, dispute_deposit);
    ops_log!("kar-passport SetDisputeDeposit ok");
    Ok(())
}

/// Accounts: asset, state, owner(signer), new_owner, payer, core, system
fn transfer_passport(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    token_id: [u8; 32],
) -> ProgramResult {
    let iter = &mut accounts.iter();
    let asset = next_account_info(iter)?;
    let state = next_account_info(iter)?;
    let owner = next_account_info(iter)?;
    let new_owner = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let core = next_account_info(iter)?;
    let system = next_account_info(iter)?;

    if !owner.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    require_core_and_system(core, system)?;
    let _st = load_state(program_id, state, &token_id)?;
    kargain_account_load::bind_passport_asset(program_id, &token_id, asset)?;
    let asset_owner = read_owner(asset)?;
    if asset_owner != *owner.key {
        return Err(into_program_error(kargain_errors::KargainError::NotOwner));
    }
    let from_bytes = owner.key.to_bytes();
    transfer_asset(
        asset,
        payer,
        owner,
        new_owner,
        core,
        system,
        None,
    )?;
    generated::emit_kar_passport_transfer(
        from_bytes,
        new_owner.key.to_bytes(),
        token_id,
    );
    ops_log!("kar-passport TransferPassport ok");
    Ok(())
}

#[cfg(test)]
mod config_authority_tests {
    use super::*;
    use kargain_errors::KargainError;

    fn pid() -> Pubkey {
        Pubkey::new_from_array([9u8; 32])
    }
    fn auth() -> Pubkey {
        Pubkey::new_from_array([1u8; 32])
    }
    fn wrong() -> Pubkey {
        Pubkey::new_from_array([2u8; 32])
    }

    fn cfg_bytes(program_id: &Pubkey, authority: &Pubkey) -> (Pubkey, Vec<u8>) {
        let (key, bump) = config_pda(program_id);
        let cfg = PassportConfig {
            discriminator: PASSPORT_CONFIG_DISCRIMINATOR,
            authority: authority.to_bytes(),
            namespace: 1,
            local_eid: 1,
            endpoint_program: [3u8; 32],
            dispute_deposit: 1,
            staking_program: [4u8; 32],
            bridge_gateway: [0u8; 32],
            forfeit_recipient: [5u8; 32],
            next_token_id: [0u8; 32],
            encumbrance_sources: vec![],
            bump,
        };
        (key, borsh::to_vec(&cfg).unwrap())
    }

    #[test]
    fn require_config_authority_unsigned_wrong_correct() {
        let program_id = pid();
        let authority = auth();
        let (cfg_key, mut cfg_data) = cfg_bytes(&program_id, &authority);
        let mut al = 0u64;
        let mut cl = 0u64;
        {
            let a = AccountInfo::new(
                &authority,
                false,
                false,
                &mut al,
                &mut [],
                &program_id,
                false,
                0,
            );
            let c = AccountInfo::new(
                &cfg_key,
                false,
                false,
                &mut cl,
                &mut cfg_data,
                &program_id,
                false,
                0,
            );
            assert_eq!(
                require_config_authority(&program_id, &c, &a).unwrap_err(),
                ProgramError::MissingRequiredSignature,
            );
        }
        {
            let w = wrong();
            let a = AccountInfo::new(&w, true, false, &mut al, &mut [], &program_id, false, 0);
            let c = AccountInfo::new(
                &cfg_key,
                false,
                false,
                &mut cl,
                &mut cfg_data,
                &program_id,
                false,
                0,
            );
            assert_eq!(
                require_config_authority(&program_id, &c, &a).unwrap_err(),
                ProgramError::Custom(u32::from(KargainError::NotOwner)),
            );
        }
        {
            let a = AccountInfo::new(
                &authority,
                true,
                false,
                &mut al,
                &mut [],
                &program_id,
                false,
                0,
            );
            let c = AccountInfo::new(
                &cfg_key,
                false,
                false,
                &mut cl,
                &mut cfg_data,
                &program_id,
                false,
                0,
            );
            let cfg = require_config_authority(&program_id, &c, &a).unwrap();
            assert_eq!(cfg.authority, authority.to_bytes());
        }
    }

    fn ai<'a>(
        key: &'a Pubkey,
        is_signer: bool,
        writable: bool,
        lamports: &'a mut u64,
        data: &'a mut [u8],
        owner: &'a Pubkey,
    ) -> AccountInfo<'a> {
        AccountInfo::new(key, is_signer, writable, lamports, data, owner, false, 0)
    }

    fn not_owner() -> ProgramError {
        ProgramError::Custom(u32::from(KargainError::NotOwner))
    }

    #[test]
    fn set_bridge_gateway_unsigned_wrong_correct() {
        let program_id = pid();
        let authority = auth();
        let (cfg_key, mut cfg_data) = cfg_bytes(&program_id, &authority);
        let mut al = 0u64;
        let mut cl = 0u64;
        let gw = [7u8; 32];
        {
            let a = ai(&authority, false, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            assert_eq!(
                set_bridge_gateway(&program_id, &[c, a], gw).unwrap_err(),
                ProgramError::MissingRequiredSignature,
            );
        }
        {
            let w = wrong();
            let a = ai(&w, true, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            assert_eq!(
                set_bridge_gateway(&program_id, &[c, a], gw).unwrap_err(),
                not_owner(),
            );
        }
        {
            let a = ai(&authority, true, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            set_bridge_gateway(&program_id, &[c, a], gw).unwrap();
        }
    }

    #[test]
    fn set_staking_program_unsigned_wrong_correct() {
        let program_id = pid();
        let authority = auth();
        let (cfg_key, mut cfg_data) = cfg_bytes(&program_id, &authority);
        let mut al = 0u64;
        let mut cl = 0u64;
        let staking = [8u8; 32];
        {
            let a = ai(&authority, false, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            assert_eq!(
                set_staking_program(&program_id, &[c, a], staking).unwrap_err(),
                ProgramError::MissingRequiredSignature,
            );
        }
        {
            let w = wrong();
            let a = ai(&w, true, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            assert_eq!(
                set_staking_program(&program_id, &[c, a], staking).unwrap_err(),
                not_owner(),
            );
        }
        {
            let a = ai(&authority, true, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            set_staking_program(&program_id, &[c, a], staking).unwrap();
        }
    }

    #[test]
    fn set_dispute_deposit_unsigned_wrong_correct() {
        let program_id = pid();
        let authority = auth();
        let (cfg_key, mut cfg_data) = cfg_bytes(&program_id, &authority);
        let mut al = 0u64;
        let mut cl = 0u64;
        {
            let a = ai(&authority, false, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            assert_eq!(
                set_dispute_deposit(&program_id, &[c, a], 2).unwrap_err(),
                ProgramError::MissingRequiredSignature,
            );
        }
        {
            let w = wrong();
            let a = ai(&w, true, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            assert_eq!(
                set_dispute_deposit(&program_id, &[c, a], 2).unwrap_err(),
                not_owner(),
            );
        }
        {
            let a = ai(&authority, true, false, &mut al, &mut [], &program_id);
            let c = ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id);
            set_dispute_deposit(&program_id, &[c, a], 2).unwrap();
        }
    }

    fn mint_cfg(
        program_id: &Pubkey,
        authority: &Pubkey,
        bridge_gateway: [u8; 32],
        next_token_id: [u8; 32],
    ) -> (Pubkey, Vec<u8>) {
        let (key, bump) = config_pda(program_id);
        let cfg = PassportConfig {
            discriminator: PASSPORT_CONFIG_DISCRIMINATOR,
            authority: authority.to_bytes(),
            namespace: 1,
            local_eid: 1,
            endpoint_program: [3u8; 32],
            dispute_deposit: 1,
            staking_program: [4u8; 32],
            bridge_gateway,
            forfeit_recipient: [5u8; 32],
            next_token_id,
            encumbrance_sources: vec![],
            bump,
        };
        (key, borsh::to_vec(&cfg).unwrap())
    }

    fn custom(err: KargainError) -> ProgramError {
        ProgramError::Custom(u32::from(err))
    }

    /// Pure-admit fixture (replaces MintHarness InvalidSeeds family).
    /// Old names: mint_passport_permissionless_reaches_asset_check,
    /// mint_passport_foreign_freeze, mint_passport_gateway_owner_not_deriving_config,
    /// bridge_mint_foreign_freeze_refused — now typed MintAdmissionError cases.
    struct AdmitFixture {
        program_id: Pubkey,
        gw_cfg_key: Pubkey,
        freeze_key: Pubkey,
        freeze: Pubkey,
        gateway_key: Pubkey,
        gateway_owner: Pubkey,
        cfg: PassportConfig,
        owner: Pubkey,
        asset: Pubkey,
        payer_is_signer: bool,
    }

    impl AdmitFixture {
        fn bound(next_token_id: [u8; 32]) -> Self {
            let program_id = pid();
            let authority = auth();
            let gateway_program = Pubkey::new_from_array([20u8; 32]);
            let (gw_cfg_key, _) = config_pda(&gateway_program);
            let (freeze_key, _) = kargain_freeze_pda::freeze_pda(&gateway_program);
            let (_cfg_key, cfg_data) =
                mint_cfg(&program_id, &authority, gw_cfg_key.to_bytes(), next_token_id);
            let cfg = PassportConfig::try_from_slice(&cfg_data).unwrap();
            let (asset, _) = asset_pda(&program_id, &next_token_id);
            let payer = Pubkey::new_from_array([30u8; 32]);
            assert_ne!(payer, authority, "permissionless: payer ≠ config.authority");
            let _ = payer;
            Self {
                program_id,
                gw_cfg_key,
                freeze_key,
                freeze: freeze_key,
                gateway_key: gw_cfg_key,
                gateway_owner: gateway_program,
                cfg,
                owner: Pubkey::new_from_array([31u8; 32]),
                asset,
                payer_is_signer: true,
            }
        }

        fn unbound(next_token_id: [u8; 32]) -> Self {
            let mut f = Self::bound(next_token_id);
            let (_k, data) =
                mint_cfg(&f.program_id, &auth(), [0u8; 32], next_token_id);
            f.cfg = PassportConfig::try_from_slice(&data).unwrap();
            f
        }

        fn admit(
            &self,
        ) -> Result<crate::mint_admit::MintAdmissionPlan, crate::mint_admit::MintAdmissionError>
        {
            crate::mint_admit::admit_mint_passport(
                &self.program_id,
                &self.cfg,
                self.payer_is_signer,
                &self.owner,
                &self.freeze,
                &self.gateway_key,
                &self.gateway_owner,
                &self.asset,
            )
        }
    }

    /// Was: mint_passport_permissionless_reaches_asset_check (unfalsifiable InvalidSeeds).
    #[test]
    fn admit_mint_passport_ok_permissionless() {
        let next = crate::state::token_id_from_parts(1, 0);
        let f = AdmitFixture::bound(next);
        let plan = f.admit().expect("Ok plan");
        assert_eq!(plan.token_id, next);
        assert_eq!(
            plan.next_token_id,
            crate::state::token_id_from_parts(1, 1)
        );
        assert_eq!(plan.freeze, f.freeze_key);
        let (_, expected_asset_bump) = asset_pda(&f.program_id, &next);
        let (_, expected_state_bump) = state_pda(&f.program_id, &next);
        assert_eq!(plan.asset_bump, expected_asset_bump);
        assert_eq!(plan.state_bump, expected_state_bump);
    }

    #[test]
    fn admit_mint_passport_unsigned_payer() {
        let mut f = AdmitFixture::bound(crate::state::token_id_from_parts(1, 0));
        f.payer_is_signer = false;
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::MissingRequiredSignature,
        );
    }

    /// Thin processor smoke — admit unsigned is the falsifiable owner above.
    #[test]
    fn mint_passport_payer_unsigned() {
        let next = crate::state::token_id_from_parts(1, 0);
        let program_id = pid();
        let authority = auth();
        let gateway_program = Pubkey::new_from_array([20u8; 32]);
        let (gw_cfg_key, _) = config_pda(&gateway_program);
        let (freeze_key, _) = kargain_freeze_pda::freeze_pda(&gateway_program);
        let (cfg_key, mut cfg_data) =
            mint_cfg(&program_id, &authority, gw_cfg_key.to_bytes(), next);
        let (asset, _) = asset_pda(&program_id, &next);
        let (state, _) = state_pda(&program_id, &next);
        let payer = Pubkey::new_from_array([30u8; 32]);
        let owner = Pubkey::new_from_array([31u8; 32]);
        let core = kargain_account_load::CORE_PROGRAM_ID;
        let system = system_program::ID;
        let mut cl = 0u64;
        let mut al = 0u64;
        let mut sl = 0u64;
        let mut pl = 0u64;
        let mut ol = 0u64;
        let mut fl = 0u64;
        let mut gl = 0u64;
        let mut col = 0u64;
        let mut syl = 0u64;
        let mut d0 = [];
        let mut d1 = [];
        let mut d2 = [];
        let mut d3 = [];
        let mut d4 = [];
        let mut d5 = [];
        let mut d6 = [];
        let mut d7 = [];
        let accs = [
            ai(&cfg_key, false, true, &mut cl, &mut cfg_data, &program_id),
            ai(&asset, false, true, &mut al, &mut d0, &program_id),
            ai(&state, false, true, &mut sl, &mut d1, &program_id),
            ai(&payer, false, true, &mut pl, &mut d2, &program_id),
            ai(&owner, false, false, &mut ol, &mut d3, &program_id),
            ai(&freeze_key, false, false, &mut fl, &mut d4, &gateway_program),
            ai(&gw_cfg_key, false, false, &mut gl, &mut d5, &gateway_program),
            AccountInfo::new(&core, false, false, &mut col, &mut d6, &system, true, 0),
            ai(&system, false, false, &mut syl, &mut d7, &program_id),
        ];
        assert_eq!(
            mint_passport(&program_id, &accs, "ar://x".into()).unwrap_err(),
            ProgramError::MissingRequiredSignature,
        );
    }

    #[test]
    fn admit_mint_passport_unbound_gateway() {
        let f = AdmitFixture::unbound(crate::state::token_id_from_parts(1, 0));
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::BridgeGatewayUnbound,
        );
    }

    /// Was: mint_passport_foreign_freeze → ambiguous InvalidSeeds.
    #[test]
    fn admit_mint_passport_foreign_freeze() {
        let mut f = AdmitFixture::bound(crate::state::token_id_from_parts(1, 0));
        f.freeze = Pubkey::new_from_array([99u8; 32]);
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::ForeignFreeze,
        );
    }

    #[test]
    fn admit_mint_passport_wrong_gateway_account() {
        let mut f = AdmitFixture::bound(crate::state::token_id_from_parts(1, 0));
        f.gateway_key = Pubkey::new_from_array([77u8; 32]);
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::NotBridgeGateway,
        );
    }

    /// Was: mint_passport_gateway_owner_not_deriving_config → ambiguous InvalidSeeds.
    #[test]
    fn admit_mint_passport_gateway_config_not_derived() {
        let mut f = AdmitFixture::bound(crate::state::token_id_from_parts(1, 0));
        f.gateway_owner = Pubkey::new_from_array([21u8; 32]);
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::GatewayConfigNotDerived,
        );
    }

    #[test]
    fn admit_mint_passport_zero_owner() {
        let mut f = AdmitFixture::bound(crate::state::token_id_from_parts(1, 0));
        f.owner = Pubkey::default();
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::ZeroAddress,
        );
    }

    #[test]
    fn admit_mint_passport_owner_is_bound_gateway() {
        let mut f = AdmitFixture::bound(crate::state::token_id_from_parts(1, 0));
        f.owner = f.gw_cfg_key;
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::InvalidReceiver,
        );
    }

    #[test]
    fn admit_mint_passport_token_id_space_exhausted() {
        let exhausted = crate::state::token_id_from_parts(1, u128::MAX);
        let f = AdmitFixture::bound(exhausted);
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::TokenIdSpaceExhausted,
        );
    }

    #[test]
    fn admit_mint_passport_asset_mismatch() {
        let mut f = AdmitFixture::bound(crate::state::token_id_from_parts(1, 0));
        f.asset = Pubkey::new_from_array([32u8; 32]);
        assert_eq!(
            f.admit().unwrap_err(),
            crate::mint_admit::MintAdmissionError::AssetMismatch,
        );
    }

    /// Was: bridge_mint_foreign_freeze_refused → ambiguous InvalidSeeds.
    #[test]
    fn admit_bridge_mint_foreign_freeze() {
        let f = AdmitFixture::bound(crate::state::token_id_from_parts(1, 0));
        let expected = crate::mint_admit::admit_bound_gateway_freeze(
            &f.cfg,
            &f.gateway_key,
            &f.gateway_owner,
        )
        .unwrap();
        let foreign = Pubkey::new_from_array([99u8; 32]);
        assert_eq!(
            crate::mint_admit::admit_freeze_authority_key(&expected, &foreign).unwrap_err(),
            crate::mint_admit::MintAdmissionError::ForeignFreeze,
        );
    }

    #[test]
    fn mint_admission_error_seeds_map_to_invalid_seeds() {
        use crate::mint_admit::MintAdmissionError as E;
        for e in [
            E::GatewayConfigNotDerived,
            E::ForeignFreeze,
            E::AssetMismatch,
        ] {
            assert_eq!(ProgramError::from(e), ProgramError::InvalidSeeds);
        }
        assert_eq!(
            ProgramError::from(E::BridgeGatewayUnbound),
            custom(KargainError::BridgeGatewayUnbound),
        );
        assert_eq!(
            ProgramError::from(E::InvalidReceiver),
            custom(KargainError::InvalidReceiver),
        );
    }
}
