//! LayerZero EndpointV2 (Solana) — production clear CPI + PDA seeds.
//!
//! Pin: LayerZero-v2 `9c741e7f9790639537b1710a203bcdfd73b0b9ac` (RESULTS.md S4a-1).
//! Seeds and `get_accounts_for_clear` order must stay identical to that commit.

use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    msg,
    program::invoke_signed,
    program_error::ProgramError,
    pubkey::Pubkey,
};

/// Runtime production Endpoint id (LZ snapshot EID 40168 / Devnet).
pub fn production_endpoint_v2() -> Pubkey {
    "76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6"
        .parse()
        .expect("PRODUCTION_ENDPOINT_V2 base58")
}

pub fn is_production_endpoint(endpoint: &Pubkey) -> bool {
    *endpoint == production_endpoint_v2()
}

/// Endpoint program seeds (LZ `endpoint/src/lib.rs`).
pub const ENDPOINT_SEED: &[u8] = b"Endpoint";
pub const OAPP_SEED: &[u8] = b"OApp";
pub const NONCE_SEED: &[u8] = b"Nonce";
pub const PAYLOAD_HASH_SEED: &[u8] = b"PayloadHash";
pub const EVENT_SEED: &[u8] = b"__event_authority";
pub const SEND_LIBRARY_CONFIG_SEED: &[u8] = b"SendLibraryConfig";
pub const MESSAGE_LIB_SEED: &[u8] = b"MessageLib";

/// Anchor sighash `global:clear` — sha256[0..8].
pub const CLEAR_IX_DISCRIMINATOR: [u8; 8] = [250, 39, 28, 213, 123, 163, 133, 5];
/// Anchor sighash `global:register_oapp`.
pub const REGISTER_OAPP_IX_DISCRIMINATOR: [u8; 8] = [129, 89, 71, 68, 11, 82, 210, 125];
/// Anchor sighash `global:send`.
pub const SEND_IX_DISCRIMINATOR: [u8; 8] = [102, 251, 20, 187, 65, 75, 12, 69];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClearParams {
    pub receiver: Pubkey,
    pub src_eid: u32,
    pub sender: [u8; 32],
    pub nonce: u64,
    pub guid: [u8; 32],
    pub message: Vec<u8>,
}

impl ClearParams {
    pub fn encode_ix_data(&self) -> Vec<u8> {
        let mut data = Vec::with_capacity(8 + 32 + 4 + 32 + 8 + 32 + 4 + self.message.len());
        data.extend_from_slice(&CLEAR_IX_DISCRIMINATOR);
        data.extend_from_slice(self.receiver.as_ref());
        data.extend_from_slice(&self.src_eid.to_le_bytes());
        data.extend_from_slice(&self.sender);
        data.extend_from_slice(&self.nonce.to_le_bytes());
        data.extend_from_slice(&self.guid);
        data.extend_from_slice(&(self.message.len() as u32).to_le_bytes());
        data.extend_from_slice(&self.message);
        data
    }
}

/// Eight clear metas from `get_accounts_for_clear` (program id + 7 Clear/event accounts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProductionClearAccounts {
    pub endpoint_program: Pubkey,
    pub receiver: Pubkey,
    pub oapp_registry: Pubkey,
    pub nonce: Pubkey,
    pub payload_hash: Pubkey,
    pub endpoint_settings: Pubkey,
    pub event_authority: Pubkey,
}

/// Named production send PDAs (minimum T-send, no ULN tail).
pub struct ProductionSendAccounts {
    pub send_library_config: Pubkey,
    pub default_send_library_config: Pubkey,
    pub message_lib_info: Pubkey,
    pub endpoint_settings: Pubkey,
    pub send_nonce: Pubkey,
    pub event_authority: Pubkey,
}

pub fn production_send_accounts(
    endpoint_program: &Pubkey,
    oapp: &Pubkey,
    dst_eid: u32,
    peer: &[u8; 32],
    send_library: &Pubkey,
) -> ProductionSendAccounts {
    let dst = dst_eid.to_be_bytes();
    let (send_library_config, _) = Pubkey::find_program_address(
        &[SEND_LIBRARY_CONFIG_SEED, oapp.as_ref(), &dst],
        endpoint_program,
    );
    let (default_send_library_config, _) =
        Pubkey::find_program_address(&[SEND_LIBRARY_CONFIG_SEED, &dst], endpoint_program);
    let (message_lib_info, _) = Pubkey::find_program_address(
        &[MESSAGE_LIB_SEED, send_library.as_ref()],
        endpoint_program,
    );
    let (endpoint_settings, _) =
        Pubkey::find_program_address(&[ENDPOINT_SEED], endpoint_program);
    let (send_nonce, _) = Pubkey::find_program_address(
        &[NONCE_SEED, oapp.as_ref(), &dst, peer],
        endpoint_program,
    );
    let (event_authority, _) =
        Pubkey::find_program_address(&[EVENT_SEED], endpoint_program);
    ProductionSendAccounts {
        send_library_config,
        default_send_library_config,
        message_lib_info,
        endpoint_settings,
        send_nonce,
        event_authority,
    }
}

pub fn production_clear_accounts(
    endpoint_program: &Pubkey,
    receiver: &Pubkey,
    src_eid: u32,
    sender: &[u8; 32],
    nonce: u64,
) -> ProductionClearAccounts {
    let (oapp_registry, _) =
        Pubkey::find_program_address(&[OAPP_SEED, receiver.as_ref()], endpoint_program);
    let (nonce_pda, _) = Pubkey::find_program_address(
        &[
            NONCE_SEED,
            receiver.as_ref(),
            &src_eid.to_be_bytes(),
            sender,
        ],
        endpoint_program,
    );
    let (payload_hash, _) = Pubkey::find_program_address(
        &[
            PAYLOAD_HASH_SEED,
            receiver.as_ref(),
            &src_eid.to_be_bytes(),
            sender,
            &nonce.to_be_bytes(),
        ],
        endpoint_program,
    );
    let (endpoint_settings, _) =
        Pubkey::find_program_address(&[ENDPOINT_SEED], endpoint_program);
    let (event_authority, _) = Pubkey::find_program_address(&[EVENT_SEED], endpoint_program);
    ProductionClearAccounts {
        endpoint_program: *endpoint_program,
        receiver: *receiver,
        oapp_registry,
        nonce: nonce_pda,
        payload_hash,
        endpoint_settings,
        event_authority,
    }
}

/// CPI EndpointV2 `clear` — must run before any Kargain state mutation.
pub fn cpi_clear_production<'info>(
    endpoint_program: &AccountInfo<'info>,
    receiver: &AccountInfo<'info>,
    oapp_registry: &AccountInfo<'info>,
    nonce: &AccountInfo<'info>,
    payload_hash: &AccountInfo<'info>,
    endpoint_settings: &AccountInfo<'info>,
    event_authority: &AccountInfo<'info>,
    params: &ClearParams,
    gateway_config_seeds: &[&[u8]],
) -> ProgramResult {
    if !is_production_endpoint(endpoint_program.key) {
        return Err(ProgramError::IncorrectProgramId);
    }
    if receiver.key != &params.receiver {
        return Err(ProgramError::InvalidArgument);
    }
    // Instruction accounts = Clear fields + event_cpi (event_authority, program).
    // Do NOT prepend the endpoint program — that index-0 slot is only for
    // Anchor `construct_context` remaining_accounts, not the on-wire ix.
    let data = params.encode_ix_data();
    let ix = Instruction {
        program_id: *endpoint_program.key,
        accounts: vec![
            AccountMeta::new_readonly(*receiver.key, true),
            AccountMeta::new_readonly(*oapp_registry.key, false),
            AccountMeta::new(*nonce.key, false),
            AccountMeta::new(*payload_hash.key, false),
            AccountMeta::new(*endpoint_settings.key, false),
            AccountMeta::new_readonly(*event_authority.key, false),
            AccountMeta::new_readonly(*endpoint_program.key, false),
        ],
        data,
    };
    invoke_signed(
        &ix,
        &[
            receiver.clone(),
            oapp_registry.clone(),
            nonce.clone(),
            payload_hash.clone(),
            endpoint_settings.clone(),
            event_authority.clone(),
            endpoint_program.clone(),
        ],
        &[gateway_config_seeds],
    )?;
    msg!(
        "kar-gateway endpointv2 clear ok src_eid={} nonce={}",
        params.src_eid,
        params.nonce
    );
    Ok(())
}

/// CPI EndpointV2 `register_oapp` — OApp identity = gateway_config PDA.
/// Account order matches `oapp::endpoint_cpi::register_oapp` (oapp at index 2).
pub fn cpi_register_oapp<'info>(
    endpoint_program: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    oapp: &AccountInfo<'info>,
    oapp_registry: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    event_authority: &AccountInfo<'info>,
    delegate: [u8; 32],
    gateway_config_seeds: &[&[u8]],
) -> ProgramResult {
    if !is_production_endpoint(endpoint_program.key) {
        return Err(ProgramError::IncorrectProgramId);
    }
    // Instruction accounts = RegisterOApp fields + event_cpi trailing program.
    // Leading endpoint is construct_context-only (see clear CPI note above).
    let mut data = Vec::with_capacity(8 + 32);
    data.extend_from_slice(&REGISTER_OAPP_IX_DISCRIMINATOR);
    data.extend_from_slice(&delegate);
    let ix = Instruction {
        program_id: *endpoint_program.key,
        accounts: vec![
            AccountMeta::new(*payer.key, true),
            AccountMeta::new_readonly(*oapp.key, true),
            AccountMeta::new(*oapp_registry.key, false),
            AccountMeta::new_readonly(*system_program.key, false),
            AccountMeta::new_readonly(*event_authority.key, false),
            AccountMeta::new_readonly(*endpoint_program.key, false),
        ],
        data,
    };
    invoke_signed(
        &ix,
        &[
            payer.clone(),
            oapp.clone(),
            oapp_registry.clone(),
            system_program.clone(),
            event_authority.clone(),
            endpoint_program.clone(),
        ],
        &[gateway_config_seeds],
    )?;
    msg!("kar-gateway endpointv2 register_oapp ok");
    Ok(())
}

/// EndpointV2 `SendParams` (native fee path; `lz_token_fee` fixed 0).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendParams {
    pub dst_eid: u32,
    pub receiver: [u8; 32],
    pub message: Vec<u8>,
    pub options: Vec<u8>,
    pub native_fee: u64,
}

impl SendParams {
    pub fn encode_ix_data(&self) -> Vec<u8> {
        let mut data = Vec::with_capacity(
            8 + 4 + 32 + 4 + self.message.len() + 4 + self.options.len() + 8 + 8,
        );
        data.extend_from_slice(&SEND_IX_DISCRIMINATOR);
        data.extend_from_slice(&self.dst_eid.to_le_bytes());
        data.extend_from_slice(&self.receiver);
        data.extend_from_slice(&(self.message.len() as u32).to_le_bytes());
        data.extend_from_slice(&self.message);
        data.extend_from_slice(&(self.options.len() as u32).to_le_bytes());
        data.extend_from_slice(&self.options);
        data.extend_from_slice(&self.native_fee.to_le_bytes());
        data.extend_from_slice(&0u64.to_le_bytes()); // lz_token_fee
        data
    }
}

/// CPI EndpointV2 `send` — sender = gateway_config PDA (must appear once).
///
/// `endpoint_accounts` = wire AccountInfos after sender:
/// send_library_program … nonce … event_authority … endpoint_program … ULN remaining.
/// Do **not** prepend endpoint program or re-include sender (Y4 + LZ duplicate-sender ban).
pub fn cpi_send_production<'info>(
    endpoint_program: &AccountInfo<'info>,
    sender: &AccountInfo<'info>,
    endpoint_accounts: &[AccountInfo<'info>],
    params: &SendParams,
    gateway_config_seeds: &[&[u8]],
) -> ProgramResult {
    if !is_production_endpoint(endpoint_program.key) {
        return Err(ProgramError::IncorrectProgramId);
    }
    // Minimum: send_lib, oapp_cfg, default_cfg, msg_lib_info, endpoint, nonce, event, program
    if endpoint_accounts.len() < 8 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    if endpoint_accounts.iter().any(|a| a.key == sender.key) {
        return Err(ProgramError::InvalidArgument);
    }
    let data = params.encode_ix_data();
    let mut metas = Vec::with_capacity(1 + endpoint_accounts.len());
    metas.push(AccountMeta::new_readonly(*sender.key, true));
    for a in endpoint_accounts {
        metas.push(if a.is_writable {
            AccountMeta::new(*a.key, a.is_signer)
        } else {
            AccountMeta::new_readonly(*a.key, a.is_signer)
        });
    }
    let ix = Instruction {
        program_id: *endpoint_program.key,
        accounts: metas,
        data,
    };
    let mut infos = Vec::with_capacity(1 + endpoint_accounts.len());
    infos.push(sender.clone());
    infos.extend_from_slice(endpoint_accounts);
    invoke_signed(&ix, &infos, &[gateway_config_seeds])?;
    msg!(
        "kar-gateway endpointv2 send ok dst_eid={} msg_len={}",
        params.dst_eid,
        params.message.len()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_endpoint_parses() {
        let p = production_endpoint_v2();
        assert!(is_production_endpoint(&p));
        assert!(!is_production_endpoint(&Pubkey::new_unique()));
    }

    #[test]
    fn clear_discriminator_is_anchor_sighash() {
        let h = solana_program::hash::hash(b"global:clear");
        assert_eq!(&h.to_bytes()[..8], &CLEAR_IX_DISCRIMINATOR);
    }

    #[test]
    fn register_oapp_discriminator_is_anchor_sighash() {
        let h = solana_program::hash::hash(b"global:register_oapp");
        assert_eq!(&h.to_bytes()[..8], &REGISTER_OAPP_IX_DISCRIMINATOR);
    }

    #[test]
    fn send_discriminator_is_anchor_sighash() {
        let h = solana_program::hash::hash(b"global:send");
        assert_eq!(&h.to_bytes()[..8], &SEND_IX_DISCRIMINATOR);
    }

    #[test]
    fn clear_accounts_stable_seeds() {
        let endpoint = production_endpoint_v2();
        let receiver = Pubkey::new_unique();
        let sender = [0xABu8; 32];
        let a = production_clear_accounts(&endpoint, &receiver, 40245, &sender, 7);
        let b = production_clear_accounts(&endpoint, &receiver, 40245, &sender, 7);
        assert_eq!(a, b);
        assert_eq!(a.endpoint_program, endpoint);
        assert_eq!(a.receiver, receiver);
        let (expected_oapp, _) =
            Pubkey::find_program_address(&[OAPP_SEED, receiver.as_ref()], &endpoint);
        assert_eq!(a.oapp_registry, expected_oapp);
    }

    #[test]
    fn clear_ix_data_prefix() {
        let receiver = Pubkey::new_unique();
        let params = ClearParams {
            receiver,
            src_eid: 40245,
            sender: [1u8; 32],
            nonce: 9,
            guid: [2u8; 32],
            message: vec![0xde, 0xad],
        };
        let data = params.encode_ix_data();
        assert_eq!(&data[..8], &CLEAR_IX_DISCRIMINATOR);
        assert_eq!(&data[8..40], receiver.as_ref());
    }
}
