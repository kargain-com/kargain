//! Sole owner of commercial SVM account loading, Core/token binding, and creation.
//!
//! ADR 0026: a caller cannot obtain a record without naming the program and the
//! key. The owner checks the derived address, the owner program, and the
//! discriminator, and returns three different answers: the record, nothing at
//! this address, or a named refusal.
//!
//! Nothing at the derived address is: owned by the System program, with no data,
//! whatever its lamport balance. Nothing is an answer only for that derived
//! address. An empty account, a System-owned account, or a foreign program's
//! account at another address is a named refusal, never nothing.
//!
//! A Metaplex Core burn remainder (one byte, still owned by Core) is neither a
//! record nor nothing.
//!
//! The three answers stay three different values: [`Loaded::Record`],
//! [`Loaded::Nothing`], and `Err` (refusal). Mapping a refusal onto nothing is
//! not expressible through this API.

use borsh::BorshDeserialize;
use kargain_core_liveness::is_live_core_asset;
use kargain_errors::KargainError;
use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};

/// Metaplex Core program id. Programs that only check `exec` do not parse Core.
pub const CORE_PROGRAM_ID: Pubkey = mpl_core::ID;

/// Record at the derived address, or nothing at that same derived address.
/// Refusal is never a variant of this type.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Loaded<T> {
    Record(T),
    Nothing,
}

impl<T> Loaded<T> {
    pub fn record(self) -> Option<T> {
        match self {
            Self::Record(v) => Some(v),
            Self::Nothing => None,
        }
    }

    pub fn is_nothing(&self) -> bool {
        matches!(self, Self::Nothing)
    }
}

fn into_pe(e: KargainError) -> ProgramError {
    ProgramError::Custom(u32::from(e))
}

/// System-owned, no data, at `derived`. Lamports do not matter.
pub fn is_nothing_at(account: &AccountInfo, derived: &Pubkey) -> bool {
    account.key == derived
        && account.owner == &system_program::ID
        && account.data_is_empty()
}

/// Core burn remainder: owned by Core, one byte of data.
pub fn is_core_burn_remainder(account: &AccountInfo) -> bool {
    account.owner == &mpl_core::ID && account.data_len() == 1
}

fn require_derived(account: &AccountInfo, derived: &Pubkey) -> ProgramResult {
    if account.key != derived {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(())
}

fn require_owner(account: &AccountInfo, owner_program: &Pubkey) -> ProgramResult {
    if account.owner != owner_program {
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(())
}

fn require_discriminator(data: &[u8], discriminator: &[u8]) -> ProgramResult {
    if data.len() < discriminator.len() || &data[..discriminator.len()] != discriminator {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

/// Decode exact-length Borsh (no trailing padding). Not a public API.
fn decode_exact<T: BorshDeserialize>(data: &[u8]) -> Result<T, ProgramError> {
    T::try_from_slice(data).map_err(|_| ProgramError::InvalidAccountData)
}

/// Decode Borsh from a cursor; trailing padding is allowed. Not a public API.
fn decode_padded<T: BorshDeserialize>(data: &[u8]) -> Result<T, ProgramError> {
    let mut cursor = data;
    T::deserialize(&mut cursor).map_err(|_| ProgramError::InvalidAccountData)
}

/// `load`: derived address, owner program, discriminator; decoded key equals the named key.
pub fn load<T: BorshDeserialize>(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
    discriminator: &[u8],
    key_matches: impl FnOnce(&T) -> bool,
) -> Result<T, ProgramError> {
    load_with(account, owner_program, derived, discriminator, decode_exact, key_matches)
}

/// `load` with padded Borsh (cursor).
pub fn load_padded<T: BorshDeserialize>(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
    discriminator: &[u8],
    key_matches: impl FnOnce(&T) -> bool,
) -> Result<T, ProgramError> {
    load_with(account, owner_program, derived, discriminator, decode_padded, key_matches)
}

fn load_with<T: BorshDeserialize>(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
    discriminator: &[u8],
    decode: impl FnOnce(&[u8]) -> Result<T, ProgramError>,
    key_matches: impl FnOnce(&T) -> bool,
) -> Result<T, ProgramError> {
    require_derived(account, derived)?;
    if is_core_burn_remainder(account) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    if is_nothing_at(account, derived) {
        return Err(ProgramError::UninitializedAccount);
    }
    require_owner(account, owner_program)?;
    let data = account.try_borrow_data()?;
    if data.is_empty() {
        return Err(ProgramError::InvalidAccountData);
    }
    require_discriminator(&data, discriminator)?;
    let record = decode(&data)?;
    if !key_matches(&record) {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(record)
}

/// `load-or-absent`: `load`, or nothing at that same derived address.
pub fn load_or_absent<T: BorshDeserialize>(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
    discriminator: &[u8],
    key_matches: impl FnOnce(&T) -> bool,
) -> Result<Loaded<T>, ProgramError> {
    load_or_absent_with(
        account,
        owner_program,
        derived,
        discriminator,
        decode_exact,
        key_matches,
    )
}

pub fn load_or_absent_padded<T: BorshDeserialize>(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
    discriminator: &[u8],
    key_matches: impl FnOnce(&T) -> bool,
) -> Result<Loaded<T>, ProgramError> {
    load_or_absent_with(
        account,
        owner_program,
        derived,
        discriminator,
        decode_padded,
        key_matches,
    )
}

fn load_or_absent_with<T: BorshDeserialize>(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
    discriminator: &[u8],
    decode: impl FnOnce(&[u8]) -> Result<T, ProgramError>,
    key_matches: impl FnOnce(&T) -> bool,
) -> Result<Loaded<T>, ProgramError> {
    require_derived(account, derived)?;
    if is_nothing_at(account, derived) {
        return Ok(Loaded::Nothing);
    }
    if is_core_burn_remainder(account) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    require_owner(account, owner_program)?;
    let data = account.try_borrow_data()?;
    if data.is_empty() {
        return Err(ProgramError::InvalidAccountData);
    }
    require_discriminator(&data, discriminator)?;
    let record = decode(&data)?;
    if !key_matches(&record) {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(Loaded::Record(record))
}

/// Decode the first `space` bytes as exact Borsh (accounts allocated at SPACE).
fn decode_space<T: BorshDeserialize>(data: &[u8], space: usize) -> Result<T, ProgramError> {
    if data.len() < space {
        return Err(ProgramError::InvalidAccountData);
    }
    decode_exact(&data[..space])
}

/// `load` of a SPACE-padded record.
pub fn load_space<T: BorshDeserialize>(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
    discriminator: &[u8],
    space: usize,
    key_matches: impl FnOnce(&T) -> bool,
) -> Result<T, ProgramError> {
    load_with(
        account,
        owner_program,
        derived,
        discriminator,
        |data| decode_space(data, space),
        key_matches,
    )
}

pub fn load_or_absent_space<T: BorshDeserialize>(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
    discriminator: &[u8],
    space: usize,
    key_matches: impl FnOnce(&T) -> bool,
) -> Result<Loaded<T>, ProgramError> {
    load_or_absent_with(
        account,
        owner_program,
        derived,
        discriminator,
        |data| decode_space(data, space),
        key_matches,
    )
}

/// Load a non-Borsh program account: derived address and owner program.
pub fn load_pda_owned(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
) -> ProgramResult {
    require_derived(account, derived)?;
    if is_nothing_at(account, derived) {
        return Err(ProgramError::UninitializedAccount);
    }
    require_owner(account, owner_program)?;
    Ok(())
}

pub fn load_pda_owned_or_absent(
    account: &AccountInfo,
    owner_program: &Pubkey,
    derived: &Pubkey,
) -> Result<Loaded<()>, ProgramError> {
    require_derived(account, derived)?;
    if is_nothing_at(account, derived) {
        return Ok(Loaded::Nothing);
    }
    require_owner(account, owner_program)?;
    Ok(Loaded::Record(()))
}

/// Required signature.
pub fn require_signer(account: &AccountInfo) -> ProgramResult {
    if !account.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    Ok(())
}

/// Account key equals the named key.
pub fn require_wallet(account: &AccountInfo, named: &Pubkey) -> ProgramResult {
    if account.key != named {
        return Err(ProgramError::InvalidArgument);
    }
    Ok(())
}

pub fn require_system(account: &AccountInfo) -> ProgramResult {
    if account.key != &system_program::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(())
}

/// Executable program whose key equals the bound program id.
pub fn require_exec(account: &AccountInfo, bound: &Pubkey) -> ProgramResult {
    if account.key != bound {
        return Err(ProgramError::IncorrectProgramId);
    }
    if !account.executable {
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(())
}

/// Foreign LayerZero / endpoint account whose key is the named PDA or program.
pub fn require_foreign_key(account: &AccountInfo, named: &Pubkey) -> ProgramResult {
    if account.key != named {
        return Err(ProgramError::InvalidArgument);
    }
    Ok(())
}

/// Price-update account owned by the admitted price program.
pub fn require_price_account(
    account: &AccountInfo,
    admitted_price_program: &Pubkey,
) -> ProgramResult {
    if account.owner != admitted_price_program {
        return Err(into_pe(KargainError::InvalidFeed));
    }
    Ok(())
}

/// Metaplex Core asset whose key is `asset_pda(token_id)` under the passport program.
pub fn bind_passport_asset(
    passport_program: &Pubkey,
    token_id: &[u8; 32],
    asset: &AccountInfo,
) -> ProgramResult {
    let (expected, _) = kargain_passport_asset::asset_pda(passport_program, token_id);
    require_derived(asset, &expected)?;
    if asset.owner != &mpl_core::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if is_core_burn_remainder(asset) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    if !is_live_core_asset(asset) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    Ok(())
}

/// Account the handler neither reads nor passes on. Another key is still valid.
pub fn unread_account(_account: &AccountInfo) {}

/// Live Core asset at `derived` (pass PDA of the holder).
pub fn bind_core_asset_at(asset: &AccountInfo, derived: &Pubkey) -> ProgramResult {
    require_derived(asset, derived)?;
    if asset.owner != &mpl_core::ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if is_core_burn_remainder(asset) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    if !is_live_core_asset(asset) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    Ok(())
}

/// Prepare a Core create address: derived key, and if lamports are present drain
/// them to the payer signed by the address itself.
pub fn prepare_core_create<'a>(
    derived_account: &AccountInfo<'a>,
    derived: &Pubkey,
    payer: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_derived(derived_account, derived)?;
    require_system(system)?;
    if is_live_core_asset(derived_account) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    drain_nothing_to_payer(derived_account, derived, payer, system, signer_seeds)
}

/// Read the Core asset owner from the base record. The asset must already be bound as live.
pub fn core_asset_owner(asset: &AccountInfo) -> Result<Pubkey, ProgramError> {
    if !is_live_core_asset(asset) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    let data = asset.try_borrow_data()?;
    let base = mpl_core::accounts::BaseAssetV1::from_bytes(&data)
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(base.owner)
}

pub fn core_asset_uri(asset: &AccountInfo) -> Result<String, ProgramError> {
    if !is_live_core_asset(asset) {
        return Err(ProgramError::UninitializedAccount);
    }
    let data = asset.try_borrow_data()?;
    let base = mpl_core::accounts::BaseAssetV1::from_bytes(&data)
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(base.uri)
}

#[cfg(feature = "core-plugin")]
mod core_plugin;
#[cfg(feature = "core-plugin")]
pub use core_plugin::{
    core_asset_frozen, core_has_transfer_delegate, has_transfer_delegate_bytes,
    is_permanently_frozen_bytes, transfer_delegate_authority_is_owner_bytes,
};

/// Classic SPL Token account size.
pub const SPL_TOKEN_ACCOUNT_LEN: usize = 165;
const SPL_MINT_OFFSET: usize = 0;
const SPL_OWNER_OFFSET: usize = 32;
const SPL_AMOUNT_OFFSET: usize = 64;
const SPL_STATE_OFFSET: usize = 108;
const SPL_STATE_INITIALIZED: u8 = 1;
const SPL_STATE_FROZEN: u8 = 2;

pub fn spl_token_program_id() -> Pubkey {
    Pubkey::new_from_array([
        6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133,
        237, 95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169,
    ])
}

pub fn spl_token_2022_program_id() -> Pubkey {
    Pubkey::new_from_array([
        6, 221, 246, 225, 238, 117, 143, 222, 24, 66, 93, 188, 228, 108, 205, 218, 182, 26, 252, 77,
        131, 185, 13, 39, 254, 189, 249, 40, 216, 161, 139, 252,
    ])
}

pub fn associated_token_program_id() -> Pubkey {
    Pubkey::new_from_array([
        140, 151, 37, 143, 78, 36, 137, 241, 187, 61, 16, 41, 20, 142, 13, 131, 11, 90, 19, 153, 218,
        255, 16, 132, 4, 142, 123, 216, 219, 233, 248, 89,
    ])
}

/// Associated token address of `wallet`, `mint`, and the mint's token program.
pub fn associated_token_address(
    wallet: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> Pubkey {
    Pubkey::find_program_address(
        &[wallet.as_ref(), token_program.as_ref(), mint.as_ref()],
        &associated_token_program_id(),
    )
    .0
}

fn require_associated_token_address(
    account: &AccountInfo,
    wallet: &Pubkey,
    mint: &Pubkey,
    token_program: &Pubkey,
) -> ProgramResult {
    if account.key != &associated_token_address(wallet, mint, token_program) {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(())
}

/// Mint account whose owner is Token or Token-2022.
pub fn bind_mint(mint: &AccountInfo, mint_key: &Pubkey) -> Result<Pubkey, ProgramError> {
    require_derived(mint, mint_key)?;
    let owner = mint.owner;
    if owner != &spl_token_program_id() && owner != &spl_token_2022_program_id() {
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(*owner)
}

/// Signer's own token account at any address: token program, mint, authority.
pub fn bind_token_account_receive(
    token_account: &AccountInfo,
    token_program: &Pubkey,
    mint: &Pubkey,
    authority: &Pubkey,
) -> ProgramResult {
    bind_token_account(token_account, token_program, mint, authority)?;
    if token_account_is_frozen(token_account)? {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

/// Signer's own token account. Any address. Token program, mint, authority.
pub fn bind_token_account(
    token_account: &AccountInfo,
    token_program: &Pubkey,
    mint: &Pubkey,
    authority: &Pubkey,
) -> ProgramResult {
    if token_account.owner != token_program {
        return Err(ProgramError::IncorrectProgramId);
    }
    let data = token_account.try_borrow_data()?;
    if data.len() < SPL_TOKEN_ACCOUNT_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    let state = data[SPL_STATE_OFFSET];
    if state != SPL_STATE_INITIALIZED && state != SPL_STATE_FROZEN {
        return Err(ProgramError::UninitializedAccount);
    }
    if &data[SPL_MINT_OFFSET..SPL_MINT_OFFSET + 32] != mint.as_ref() {
        return Err(ProgramError::InvalidAccountData);
    }
    if &data[SPL_OWNER_OFFSET..SPL_OWNER_OFFSET + 32] != authority.as_ref() {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

pub fn token_account_amount(token_account: &AccountInfo) -> Result<u64, ProgramError> {
    let data = token_account.try_borrow_data()?;
    token_account_amount_bytes(&data)
}

/// Amount from token-account layout bytes. Production callers bind first.
pub fn token_account_amount_bytes(data: &[u8]) -> Result<u64, ProgramError> {
    if data.len() < SPL_TOKEN_ACCOUNT_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut buf = [0u8; 8];
    buf.copy_from_slice(&data[SPL_AMOUNT_OFFSET..SPL_AMOUNT_OFFSET + 8]);
    Ok(u64::from_le_bytes(buf))
}

/// Escrow token account: associated token address of the escrow PDA, lot mint
/// and the mint's token program. Another address is refused. At that address
/// the account must be good.
pub fn bind_escrow_token_account(
    token_account: &AccountInfo,
    token_program: &Pubkey,
    mint: &Pubkey,
    escrow: &Pubkey,
) -> ProgramResult {
    require_associated_token_address(token_account, escrow, mint, token_program)?;
    bind_token_account_receive(token_account, token_program, mint, escrow)
}

/// Escrow token account when the mint account is not in the instruction list.
/// The key must be the associated token address under Token or Token-2022.
pub fn bind_escrow_token_account_unlisted_mint(
    token_account: &AccountInfo,
    mint: &Pubkey,
    escrow: &Pubkey,
) -> ProgramResult {
    let token = spl_token_program_id();
    let token_2022 = spl_token_2022_program_id();
    let token_program = if token_account.key == &associated_token_address(escrow, mint, &token) {
        token
    } else if token_account.key == &associated_token_address(escrow, mint, &token_2022) {
        token_2022
    } else {
        return Err(ProgramError::InvalidSeeds);
    };
    bind_token_account_receive(token_account, &token_program, mint, escrow)
}

/// Payout token account at the associated token address of the recipient.
/// Another address is refused. At the right address, `Ok(false)` means the
/// account cannot receive and the full share is claimed.
pub fn prove_payout_token_account(
    token_account: &AccountInfo,
    token_program: &Pubkey,
    mint: &Pubkey,
    recipient: &Pubkey,
) -> Result<bool, ProgramError> {
    require_associated_token_address(token_account, recipient, mint, token_program)?;
    Ok(bind_token_account_receive(token_account, token_program, mint, recipient).is_ok())
}

/// Named reason a token-account layout is unreachable for a payout receive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenReceiveRefusal {
    BadLayout,
    Uninitialized,
    Frozen,
    WrongMint,
    WrongAuthority,
}

/// Classify token-account layout bytes for a payout receive. `None` means reachable.
pub fn token_receive_refusal(
    data: &[u8],
    mint: &Pubkey,
    authority: &Pubkey,
) -> Option<TokenReceiveRefusal> {
    if data.len() < SPL_TOKEN_ACCOUNT_LEN {
        return Some(TokenReceiveRefusal::BadLayout);
    }
    let state = data[SPL_STATE_OFFSET];
    if state == 0 {
        return Some(TokenReceiveRefusal::Uninitialized);
    }
    if state == SPL_STATE_FROZEN {
        return Some(TokenReceiveRefusal::Frozen);
    }
    if state != SPL_STATE_INITIALIZED {
        return Some(TokenReceiveRefusal::BadLayout);
    }
    if &data[SPL_MINT_OFFSET..SPL_MINT_OFFSET + 32] != mint.as_ref() {
        return Some(TokenReceiveRefusal::WrongMint);
    }
    if &data[SPL_OWNER_OFFSET..SPL_OWNER_OFFSET + 32] != authority.as_ref() {
        return Some(TokenReceiveRefusal::WrongAuthority);
    }
    None
}

pub fn token_account_is_frozen(token_account: &AccountInfo) -> Result<bool, ProgramError> {
    let data = token_account.try_borrow_data()?;
    if data.len() < SPL_TOKEN_ACCOUNT_LEN {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(data[SPL_STATE_OFFSET] == SPL_STATE_FROZEN)
}

/// Drain a nothing-at-derived address that already holds lamports to the payer,
/// signed by the address itself.
pub fn drain_nothing_to_payer<'a>(
    account: &AccountInfo<'a>,
    derived: &Pubkey,
    payer: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_derived(account, derived)?;
    require_system(system)?;
    if !is_nothing_at(account, derived) {
        if account.owner != &system_program::ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let amount = account.lamports();
    if amount == 0 {
        return Ok(());
    }
    invoke_signed(
        &system_instruction::transfer(account.key, payer.key, amount),
        &[account.clone(), payer.clone(), system.clone()],
        &[signer_seeds],
    )
}

/// Create a program-owned account at the derived address. When that address
/// already holds lamports, first move the balance to the instruction payer.
pub fn create_pda<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    account: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    space: usize,
    derived: &Pubkey,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    require_derived(account, derived)?;
    require_system(system)?;
    require_signer(payer)?;
    if !is_nothing_at(account, derived) {
        if account.owner != program_id {
            return Err(ProgramError::IncorrectProgramId);
        }
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    drain_nothing_to_payer(account, derived, payer, system, signer_seeds)?;
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(space);
    invoke_signed(
        &system_instruction::create_account(
            payer.key,
            account.key,
            lamports,
            space as u64,
            program_id,
        ),
        &[payer.clone(), account.clone(), system.clone()],
        &[signer_seeds],
    )
}

/// Create a token account via the mint's token program, after draining a
/// prefunded nothing-at-derived address.
pub fn create_token_account<'a>(
    payer: &AccountInfo<'a>,
    token_account: &AccountInfo<'a>,
    mint: &AccountInfo<'a>,
    authority: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    token_program: &AccountInfo<'a>,
    derived: &Pubkey,
    signer_seeds: &[&[u8]],
    rent_lamports: u64,
    initialize_ix: solana_program::instruction::Instruction,
) -> ProgramResult {
    require_derived(token_account, derived)?;
    require_system(system)?;
    if !is_nothing_at(token_account, derived) {
        if token_account.owner != token_program.key {
            return Err(ProgramError::IncorrectProgramId);
        }
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    drain_nothing_to_payer(token_account, derived, payer, system, signer_seeds)?;
    invoke_signed(
        &system_instruction::create_account(
            payer.key,
            token_account.key,
            rent_lamports,
            SPL_TOKEN_ACCOUNT_LEN as u64,
            token_program.key,
        ),
        &[payer.clone(), token_account.clone(), system.clone()],
        &[signer_seeds],
    )?;
    invoke(
        &initialize_ix,
        &[
            token_account.clone(),
            mint.clone(),
            authority.clone(),
            token_program.clone(),
        ],
    )
}

/// Config PDA of `program_id`.
pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    kargain_config_pda::config_pda(program_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use borsh::{BorshDeserialize, BorshSerialize};

    #[derive(Debug, Clone, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
    struct Rec {
        discriminator: [u8; 8],
        key: [u8; 32],
    }

    const DISC: [u8; 8] = *b"kp_test\0";

    fn pk(b: u8) -> Pubkey {
        Pubkey::new_from_array([b; 32])
    }

    fn info<'a>(
        key: &'a Pubkey,
        owner: &'a Pubkey,
        lamports: &'a mut u64,
        data: &'a mut [u8],
        signer: bool,
    ) -> AccountInfo<'a> {
        AccountInfo::new(key, signer, false, lamports, data, owner, false, 0)
    }

    fn encoded(key: u8) -> Vec<u8> {
        let rec = Rec {
            discriminator: DISC,
            key: [key; 32],
        };
        borsh::to_vec(&rec).unwrap()
    }

    #[test]
    fn nothing_is_system_owned_empty_at_derived_regardless_of_lamports() {
        let derived = pk(1);
        let system = system_program::ID;
        let mut lamports = 99;
        let mut data: [u8; 0] = [];
        let acc = info(&derived, &system, &mut lamports, &mut data, false);
        assert!(is_nothing_at(&acc, &derived));
    }

    #[test]
    fn empty_at_another_address_is_not_nothing() {
        let derived = pk(1);
        let other = pk(2);
        let system = system_program::ID;
        let mut lamports = 0;
        let mut data: [u8; 0] = [];
        let acc = info(&other, &system, &mut lamports, &mut data, false);
        assert!(!is_nothing_at(&acc, &derived));
    }

    #[test]
    fn load_right_account_passes() {
        let program = pk(9);
        let derived = pk(1);
        let mut lamports = 1;
        let mut data = encoded(7);
        let acc = info(&derived, &program, &mut lamports, &mut data, false);
        let rec = load::<Rec>(&acc, &program, &derived, &DISC, |r| r.key == [7u8; 32]).unwrap();
        assert_eq!(rec.key, [7u8; 32]);
    }

    #[test]
    fn load_wrong_key_refused() {
        let program = pk(9);
        let derived = pk(1);
        let other = pk(2);
        let mut lamports = 1;
        let mut data = encoded(7);
        let acc = info(&other, &program, &mut lamports, &mut data, false);
        let err = load::<Rec>(&acc, &program, &derived, &DISC, |_| true).unwrap_err();
        assert_eq!(err, ProgramError::InvalidSeeds);
    }

    #[test]
    fn load_wrong_program_refused() {
        let program = pk(9);
        let foreign = pk(8);
        let derived = pk(1);
        let mut lamports = 1;
        let mut data = encoded(7);
        let acc = info(&derived, &foreign, &mut lamports, &mut data, false);
        let err = load::<Rec>(&acc, &program, &derived, &DISC, |_| true).unwrap_err();
        assert_eq!(err, ProgramError::IncorrectProgramId);
    }

    #[test]
    fn load_or_absent_nothing_is_nothing() {
        let program = pk(9);
        let derived = pk(1);
        let system = system_program::ID;
        let mut lamports = 5;
        let mut data: [u8; 0] = [];
        let acc = info(&derived, &system, &mut lamports, &mut data, false);
        let loaded = load_or_absent::<Rec>(&acc, &program, &derived, &DISC, |_| true).unwrap();
        assert_eq!(loaded, Loaded::Nothing);
    }

    #[test]
    fn load_or_absent_wrong_key_is_refusal_not_nothing() {
        let program = pk(9);
        let derived = pk(1);
        let other = pk(2);
        let system = system_program::ID;
        let mut lamports = 0;
        let mut data: [u8; 0] = [];
        let acc = info(&other, &system, &mut lamports, &mut data, false);
        let err = load_or_absent::<Rec>(&acc, &program, &derived, &DISC, |_| true).unwrap_err();
        assert_eq!(err, ProgramError::InvalidSeeds);
    }

    #[test]
    fn decoded_key_must_equal_named_key() {
        let program = pk(9);
        let derived = pk(1);
        let mut lamports = 1;
        let mut data = encoded(7);
        let acc = info(&derived, &program, &mut lamports, &mut data, false);
        let err = load::<Rec>(&acc, &program, &derived, &DISC, |r| r.key == [8u8; 32]).unwrap_err();
        assert_eq!(err, ProgramError::InvalidAccountData);
    }

    #[test]
    fn core_burn_remainder_is_neither_record_nor_nothing() {
        let derived = pk(1);
        let core = mpl_core::ID;
        let mut lamports = 1;
        let mut data = [0u8; 1];
        let acc = info(&derived, &core, &mut lamports, &mut data, false);
        assert!(is_core_burn_remainder(&acc));
        assert!(!is_nothing_at(&acc, &derived));
        let err = load_or_absent::<Rec>(&acc, &pk(9), &derived, &DISC, |_| true).unwrap_err();
        assert_eq!(err, into_pe(KargainError::NotLiveCoreAsset));
    }

    #[test]
    fn loaded_nothing_and_record_are_distinct() {
        let nothing: Loaded<Rec> = Loaded::Nothing;
        let record = Loaded::Record(Rec {
            discriminator: DISC,
            key: [1; 32],
        });
        assert!(nothing.is_nothing());
        assert!(!record.is_nothing());
        assert!(nothing.record().is_none());
        assert!(record.record().is_some());
    }

    #[test]
    fn signer_required() {
        let key = pk(1);
        let owner = pk(2);
        let mut lamports = 0;
        let mut data: [u8; 0] = [];
        let unsigned = info(&key, &owner, &mut lamports, &mut data, false);
        assert_eq!(
            require_signer(&unsigned).unwrap_err(),
            ProgramError::MissingRequiredSignature
        );
    }

    #[test]
    fn prefunded_nothing_is_nothing_empty_other_address_is_not() {
        let derived = pk(1);
        let system = system_program::ID;
        let mut lamports = 42;
        let mut data: [u8; 0] = [];
        let prefunded = info(&derived, &system, &mut lamports, &mut data, false);
        assert!(is_nothing_at(&prefunded, &derived));
        let other = pk(2);
        let mut lamports_other = 42;
        let mut data_other: [u8; 0] = [];
        let elsewhere = info(&other, &system, &mut lamports_other, &mut data_other, false);
        assert!(!is_nothing_at(&elsewhere, &derived));
        let mut owned_lamports = 42;
        let mut owned_data: [u8; 0] = [];
        let program = pk(9);
        let owned = info(&derived, &program, &mut owned_lamports, &mut owned_data, false);
        assert!(!is_nothing_at(&owned, &derived));
    }

    #[test]
    fn drain_refuses_when_address_is_not_nothing() {
        let derived = pk(1);
        let payer_key = pk(3);
        let system = system_program::ID;
        let program = pk(9);
        let mut lamports = 42;
        let mut data: [u8; 0] = [];
        let occupied = info(&derived, &program, &mut lamports, &mut data, false);
        let mut payer_lamports = 100;
        let mut payer_data: [u8; 0] = [];
        let payer = info(&payer_key, &system, &mut payer_lamports, &mut payer_data, true);
        let mut sys_lamports = 0;
        let mut sys_data: [u8; 0] = [];
        let sys = info(&system, &system, &mut sys_lamports, &mut sys_data, false);
        let err = drain_nothing_to_payer(&occupied, &derived, &payer, &sys, &[b"x"]).unwrap_err();
        assert_eq!(err, ProgramError::IncorrectProgramId);
        assert_eq!(lamports, 42);
        assert_eq!(payer_lamports, 100);
    }

    fn token_bind_requires_mint_and_authority() {
        let token_program = spl_token_program_id();
        let mint = pk(3);
        let authority = pk(4);
        let key = pk(5);
        let mut data = [0u8; SPL_TOKEN_ACCOUNT_LEN];
        data[SPL_MINT_OFFSET..SPL_MINT_OFFSET + 32].copy_from_slice(mint.as_ref());
        data[SPL_OWNER_OFFSET..SPL_OWNER_OFFSET + 32].copy_from_slice(authority.as_ref());
        data[SPL_STATE_OFFSET] = SPL_STATE_INITIALIZED;
        let mut lamports = 1;
        let acc = info(&key, &token_program, &mut lamports, &mut data, false);
        bind_token_account(&acc, &token_program, &mint, &authority).unwrap();
        let err = bind_token_account(&acc, &token_program, &pk(9), &authority).unwrap_err();
        assert_eq!(err, ProgramError::InvalidAccountData);
        let err = bind_token_account(&acc, &token_program, &mint, &pk(9)).unwrap_err();
        assert_eq!(err, ProgramError::InvalidAccountData);
    }
}
