//! Shared consignment automaton (Mandate + Recall + ConsignmentBase).
//!
//! Name / ordinal / check-order parity with:
//! - `contracts/lib/Mandate.sol`
//! - `contracts/lib/Recall.sol`
//! - `contracts/lib/ConsignmentBase.sol`
//!
//! Split arithmetic: sole owner `kargain-agented-split`.
//! Payout / claims: caller wires `kargain-claimable-payouts` (not duplicated here).

pub mod emit;
pub mod core_custody;
pub mod passport_binding;

pub use core_custody::{
    core_asset_owner, has_transfer_delegate, is_live_core_asset, is_permanently_frozen,
    passport_asset_pda, require_not_frozen, require_passport_core_asset, require_transfer_delegate,
    transfer_custody_to_recipient, transfer_delegate_authority_is_owner,
    transfer_delegate_to_custody, transfer_owner_to_custody, transfer_owner_to_recipient,
    PASSPORT_ASSET_SEED,
};

pub use passport_binding::{
    passport_binding_pda, require_binding_uninitialised, require_bound_passport_program,
    PassportBinding, PASSPORT_BINDING_DISCRIMINATOR, PASSPORT_BINDING_SEED,
};

use borsh::{BorshDeserialize, BorshSerialize};
use kargain_agented_split::{
    compute_agented_split, compute_direct_split, AgentedSplit, CompensationForm as SplitForm,
    BPS_DENOM,
};
use kargain_config_authority::admit_config_authority;
use kargain_errors::KargainError;
use solana_program::account_info::AccountInfo;
use solana_program::program_error::ProgramError;
use solana_program::pubkey::Pubkey;

pub const RECALL_COOLDOWN_SECS: u64 = 7 * 24 * 60 * 60; // 7 days — Recall.sol

pub const CONFIG_SEED: &[u8] = b"consign-config";
pub const CONSIGNMENT_SEED: &[u8] = b"consignment";
pub const MANDATE_SEED: &[u8] = b"mandate";
pub const RECALL_SEED: &[u8] = b"recall";
pub const CUSTODY_SEED: &[u8] = b"custody";

pub const CONFIG_DISCRIMINATOR: [u8; 8] = *b"kp_cfg\0\0";
pub const CONSIGNMENT_DISCRIMINATOR: [u8; 8] = *b"kp_csg\0\0";
pub const MANDATE_DISCRIMINATOR: [u8; 8] = *b"kp_mdt\0\0";
pub const RECALL_DISCRIMINATOR: [u8; 8] = *b"kp_rcl\0\0";

/// Phase ordinals match Solidity `ConsignmentBase.Phase`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Phase {
    None = 0,
    Offered = 1,
    Closed = 2,
    Returned = 3,
}

impl Phase {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::None),
            1 => Some(Self::Offered),
            2 => Some(Self::Closed),
            3 => Some(Self::Returned),
            _ => None,
        }
    }
}

/// CloseReason ordinals match Solidity `ConsignmentBase.CloseReason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CloseReason {
    Returned = 0,
    Sold = 1,
    ExternalConfirmed = 2,
    HoldReleased = 3,
    Recalled = 4,
    ReversalCompleted = 5,
    ReversalAbandoned = 6,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum DenominationKind {
    Asset = 0,
    Fiat = 1,
}

impl DenominationKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Asset),
            1 => Some(Self::Fiat),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CompensationForm {
    Margin = 0,
    Commission = 1,
}

impl CompensationForm {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Margin),
            1 => Some(Self::Commission),
            _ => None,
        }
    }
}

impl From<CompensationForm> for SplitForm {
    fn from(f: CompensationForm) -> Self {
        match f {
            CompensationForm::Margin => SplitForm::Margin,
            CompensationForm::Commission => SplitForm::Commission,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct Denomination {
    pub kind: u8,
    pub currency_code: [u8; 32],
}

impl Denomination {
    pub fn kind_enum(&self) -> Option<DenominationKind> {
        DenominationKind::from_u8(self.kind)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct Compensation {
    pub form: u8,
    pub commission_bps: u16,
}

impl Compensation {
    pub fn form_enum(&self) -> Option<CompensationForm> {
        CompensationForm::from_u8(self.form)
    }

    pub fn margin() -> Self {
        Self {
            form: CompensationForm::Margin as u8,
            commission_bps: 0,
        }
    }

    pub fn commission(bps: u16) -> Self {
        Self {
            form: CompensationForm::Commission as u8,
            commission_bps: bps,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct CommerceConfig {
    pub discriminator: [u8; 8],
    pub authority: [u8; 32],
    pub platform_recipient: [u8; 32],
    pub platform_fee_bps: u16,
    pub guardian: [u8; 32],
    pub paused: bool,
    pub self_encumbrance_registered_retired: bool,
    pub bump: u8,
}

impl CommerceConfig {
    pub const SPACE: usize = 8 + 32 + 32 + 2 + 32 + 1 + 1 + 1;

    pub fn new(
        authority: [u8; 32],
        platform_recipient: [u8; 32],
        platform_fee_bps: u16,
        guardian: [u8; 32],
        bump: u8,
    ) -> Result<Self, KargainError> {
        if platform_recipient == [0u8; 32] || guardian == [0u8; 32] {
            return Err(KargainError::ZeroAddress);
        }
        if u64::from(platform_fee_bps) > BPS_DENOM {
            return Err(KargainError::FeeTooHigh);
        }
        Ok(Self {
            discriminator: CONFIG_DISCRIMINATOR,
            authority,
            platform_recipient,
            platform_fee_bps,
            guardian,
            paused: false,
            self_encumbrance_registered_retired: true,
            bump,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct ConsignmentRecord {
    pub discriminator: [u8; 8],
    pub token_id: [u8; 32],
    pub seller: [u8; 32],
    pub agent: [u8; 32],
    pub asset: [u8; 32],
    pub denomination: Denomination,
    pub floor: u64,
    pub compensation: Compensation,
    pub platform_fee_bps: u16,
    pub price: u64,
    pub opened_at: u64,
    pub phase: u8,
    pub committed_not_offered: bool,
    pub bump: u8,
}

impl ConsignmentRecord {
    pub const SPACE: usize = 8 + 32 * 4 + 1 + 32 + 8 + 1 + 2 + 2 + 8 + 8 + 1 + 1 + 1;

    pub fn phase_enum(&self) -> Option<Phase> {
        Phase::from_u8(self.phase)
    }

    pub fn is_live(&self) -> bool {
        self.phase == Phase::Offered as u8
    }

    pub fn is_offered_actionable(&self) -> bool {
        self.phase == Phase::Offered as u8 && !self.committed_not_offered
    }

    pub fn is_offered_agented(&self) -> bool {
        self.is_offered_actionable() && self.agent != [0u8; 32]
    }
}

/// Consignment liveness — nothing at the derived address is not live; a refusal
/// is never mapped onto that answer.
pub fn consignment_account_is_live(
    program_id: &Pubkey,
    info: &AccountInfo,
    token_id: &[u8; 32],
) -> Result<bool, ProgramError> {
    let (expected, _) = consignment_pda(program_id, token_id);
    match kargain_account_load::load_or_absent::<ConsignmentRecord>(
        info,
        program_id,
        &expected,
        &CONSIGNMENT_DISCRIMINATOR,
        |c| &c.token_id == token_id,
    )? {
        kargain_account_load::Loaded::Nothing => Ok(false),
        kargain_account_load::Loaded::Record(record) => Ok(record.is_live()),
    }
}

/// Recall request time — nothing at the derived address is not requested.
pub fn recall_account_requested_at(
    program_id: &Pubkey,
    info: &AccountInfo,
    token_id: &[u8; 32],
) -> Result<u64, ProgramError> {
    let (expected, _) = recall_pda(program_id, token_id);
    match kargain_account_load::load_or_absent::<RecallRecord>(
        info,
        program_id,
        &expected,
        &RECALL_DISCRIMINATOR,
        |r| &r.token_id == token_id,
    )? {
        kargain_account_load::Loaded::Nothing => Ok(0),
        kargain_account_load::Loaded::Record(record) => Ok(record.requested_at),
    }
}

/// Whether a recall account records a non-zero `requested_at`.
pub fn recall_account_is_requested(
    program_id: &Pubkey,
    info: &AccountInfo,
    token_id: &[u8; 32],
) -> Result<bool, ProgramError> {
    Ok(recall_account_requested_at(program_id, info, token_id)? != 0)
}

#[derive(Debug, Clone, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct MandateRecord {
    pub discriminator: [u8; 8],
    pub token_id: [u8; 32],
    pub agent: [u8; 32],
    pub expiry: u64,
    pub asset: [u8; 32],
    pub denomination: Denomination,
    pub floor: u64,
    pub compensation: Compensation,
    pub active: bool,
    pub bump: u8,
}

impl MandateRecord {
    pub const SPACE: usize = 8 + 32 + 32 + 8 + 32 + 1 + 32 + 8 + 1 + 2 + 1 + 1;
}

#[derive(Debug, Clone, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct RecallRecord {
    pub discriminator: [u8; 8],
    pub token_id: [u8; 32],
    pub requested_at: u64,
    pub bump: u8,
}

impl RecallRecord {
    pub const SPACE: usize = 8 + 32 + 8 + 1;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SplitResult {
    pub platform: u64,
    pub owner_amount: u64,
    pub agent_amount: u64,
}

pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[CONFIG_SEED], program_id)
}

pub fn consignment_pda(program_id: &Pubkey, token_id: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[CONSIGNMENT_SEED, token_id], program_id)
}

pub fn mandate_pda(program_id: &Pubkey, token_id: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[MANDATE_SEED, token_id], program_id)
}

pub fn recall_pda(program_id: &Pubkey, token_id: &[u8; 32]) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[RECALL_SEED, token_id], program_id)
}

pub fn custody_authority_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[CUSTODY_SEED], program_id)
}

/// Mode AccountInfo gate: config PDA then sole pure admit in `kargain-config-authority`.
///
/// Callers load their own config layout and pass `cfg.authority` bytes — this crate
/// does not deserialize AscendingConfig vs CommerceConfig. Admission refusals:
/// unsigned → `MissingRequiredSignature`; wrong key → `NotOwner`.
pub fn require_config_authority(
    authority: &AccountInfo,
    config: &AccountInfo,
    program_id: &Pubkey,
    expected_authority: &[u8; 32],
) -> Result<(), ProgramError> {
    let (expected_config, _) = config_pda(program_id);
    if config.key != &expected_config {
        return Err(ProgramError::InvalidSeeds);
    }
    admit_config_authority(
        authority.is_signer,
        &authority.key.to_bytes(),
        expected_authority,
    )
}

pub fn require_not_paused(cfg: &CommerceConfig) -> Result<(), KargainError> {
    if cfg.paused {
        return Err(KargainError::ContractPaused);
    }
    Ok(())
}

pub fn pause(cfg: &mut CommerceConfig, caller: &[u8; 32]) -> Result<(), KargainError> {
    if *caller != cfg.guardian {
        return Err(KargainError::NotGuardian);
    }
    cfg.paused = true;
    Ok(())
}

pub fn unpause(cfg: &mut CommerceConfig) {
    cfg.paused = false;
}

/// Owner-gated setGuardian — caller must be config authority (EVM onlyOwner).
pub fn set_guardian(
    cfg: &mut CommerceConfig,
    caller: &[u8; 32],
    new_guardian: [u8; 32],
) -> Result<[u8; 32], KargainError> {
    if *caller != cfg.authority {
        return Err(KargainError::NotGuardianOrOwner);
    }
    if new_guardian == [0u8; 32] {
        return Err(KargainError::ZeroAddress);
    }
    let previous = cfg.guardian;
    cfg.guardian = new_guardian;
    Ok(previous)
}

pub fn denomination_eq(a: &Denomination, b: &Denomination) -> bool {
    if a.kind != b.kind {
        return false;
    }
    if a.kind == DenominationKind::Asset as u8 {
        return true;
    }
    a.currency_code == b.currency_code
}

pub fn require_mandate_allows_open(
    m: &MandateRecord,
    open_denom: &Denomination,
    now: u64,
) -> Result<(), KargainError> {
    if !m.active {
        return Err(KargainError::NoMandate);
    }
    if m.expiry != 0 && now >= m.expiry {
        return Err(KargainError::MandateExpired);
    }
    if !denomination_eq(&m.denomination, open_denom) {
        return Err(KargainError::DenominationMismatch);
    }
    Ok(())
}

pub fn require_agented_price_meets_floor(
    price: u64,
    floor: u64,
    comp: Compensation,
    fee_bps: u16,
) -> Result<(), KargainError> {
    let form = comp.form_enum().ok_or(KargainError::InvalidStatus)?;
    let split = compute_agented_split(
        price,
        floor,
        SplitForm::from(form),
        comp.commission_bps,
        u64::from(fee_bps),
    )?;
    if !split.ok {
        return Err(KargainError::BelowFloor);
    }
    Ok(())
}

pub fn compute_split_for_lot(
    settled: u64,
    c: &ConsignmentRecord,
) -> Result<SplitResult, KargainError> {
    if c.agent == [0u8; 32] {
        let d = compute_direct_split(settled, u64::from(c.platform_fee_bps))?;
        return Ok(SplitResult {
            platform: d.platform,
            owner_amount: d.owner_amount,
            agent_amount: d.agent_amount,
        });
    }
    let form = c
        .compensation
        .form_enum()
        .ok_or(KargainError::InvalidStatus)?;
    let a: AgentedSplit = compute_agented_split(
        settled,
        c.floor,
        SplitForm::from(form),
        c.compensation.commission_bps,
        u64::from(c.platform_fee_bps),
    )?;
    if !a.ok {
        return Err(KargainError::BelowFloor);
    }
    Ok(SplitResult {
        platform: a.platform,
        owner_amount: a.owner_amount,
        agent_amount: a.agent_amount,
    })
}

pub fn write_open(
    token_id: [u8; 32],
    seller: [u8; 32],
    agent: [u8; 32],
    asset: [u8; 32],
    denomination: Denomination,
    floor: u64,
    compensation: Compensation,
    price: u64,
    fee_bps: u16,
    opened_at: u64,
    bump: u8,
) -> ConsignmentRecord {
    ConsignmentRecord {
        discriminator: CONSIGNMENT_DISCRIMINATOR,
        token_id,
        seller,
        agent,
        asset,
        denomination,
        floor,
        compensation,
        platform_fee_bps: fee_bps,
        price,
        opened_at,
        phase: Phase::Offered as u8,
        committed_not_offered: false,
        bump,
    }
}

pub fn require_offered_actionable(c: &ConsignmentRecord) -> Result<(), KargainError> {
    if !c.is_offered_actionable() {
        return Err(KargainError::NotOffered);
    }
    Ok(())
}

pub fn set_price(
    c: &mut ConsignmentRecord,
    caller: &[u8; 32],
    new_price: u64,
) -> Result<(), KargainError> {
    require_offered_actionable(c)?;
    if c.agent == [0u8; 32] {
        if c.seller != *caller {
            return Err(KargainError::NotConsignmentSeller);
        }
        c.price = new_price;
        return Ok(());
    }
    if c.agent != *caller {
        return Err(KargainError::NotConsignmentRunner);
    }
    require_agented_price_meets_floor(
        new_price,
        c.floor,
        c.compensation,
        c.platform_fee_bps,
    )?;
    c.price = new_price;
    Ok(())
}

pub fn lower_floor(
    c: &mut ConsignmentRecord,
    passport_owner: &[u8; 32],
    caller: &[u8; 32],
    new_floor: u64,
) -> Result<(), KargainError> {
    if passport_owner != caller {
        return Err(KargainError::NotPassportOwner);
    }
    if !c.is_live() {
        return Err(KargainError::NoLiveConsignment);
    }
    if new_floor >= c.floor {
        return Err(KargainError::CannotRaiseFloor);
    }
    c.floor = new_floor;
    Ok(())
}

/// Mode settle rewrite (e.g. FixedPrice fiat floor → asset units). Live only; no lower-only.
pub fn set_snapshot_floor(c: &mut ConsignmentRecord, floor: u64) -> Result<(), KargainError> {
    if !c.is_live() {
        return Err(KargainError::NoLiveConsignment);
    }
    c.floor = floor;
    Ok(())
}

pub fn lower_commission(
    c: &mut ConsignmentRecord,
    caller: &[u8; 32],
    new_bps: u16,
) -> Result<(), KargainError> {
    if !c.is_live() {
        return Err(KargainError::NoLiveConsignment);
    }
    if c.agent != *caller {
        return Err(KargainError::NotConsignmentAgent);
    }
    if c.compensation.form != CompensationForm::Commission as u8 {
        return Err(KargainError::NotCommissionForm);
    }
    if new_bps >= c.compensation.commission_bps {
        return Err(KargainError::CannotRaiseCommission);
    }
    c.compensation.commission_bps = new_bps;
    Ok(())
}

/// EVM `Mandate.grant` refuse order (SVM Core names the approval slot
/// `NotTransferDelegate` instead of `EscrowNotApproved`):
/// `NotPassportOwner` → `LiveConsignment` → `NotTransferDelegate` → `ZeroAddress`.
///
/// `transfer_delegate_ok` is a **measured** fact from the call site
/// (`has_transfer_delegate` / harness `is_escrow_approved`) — never a literal
/// in commercial handlers.
pub fn grant_mandate(
    token_id: [u8; 32],
    passport_owner: &[u8; 32],
    caller: &[u8; 32],
    is_live: bool,
    transfer_delegate_ok: bool,
    agent: [u8; 32],
    expiry: u64,
    asset: [u8; 32],
    denomination: Denomination,
    floor: u64,
    mut compensation: Compensation,
    bump: u8,
) -> Result<MandateRecord, KargainError> {
    if passport_owner != caller {
        return Err(KargainError::NotPassportOwner);
    }
    if is_live {
        return Err(KargainError::LiveConsignment);
    }
    if !transfer_delegate_ok {
        return Err(KargainError::NotTransferDelegate);
    }
    if agent == [0u8; 32] {
        return Err(KargainError::ZeroAddress);
    }
    if compensation.form == CompensationForm::Margin as u8 {
        compensation.commission_bps = 0;
    }
    Ok(MandateRecord {
        discriminator: MANDATE_DISCRIMINATOR,
        token_id,
        agent,
        expiry,
        asset,
        denomination,
        floor,
        compensation,
        active: true,
        bump,
    })
}

pub fn revoke_mandate(
    m: &MandateRecord,
    passport_owner: &[u8; 32],
    caller: &[u8; 32],
    is_live: bool,
) -> Result<[u8; 32], KargainError> {
    if passport_owner != caller {
        return Err(KargainError::NotPassportOwner);
    }
    if is_live {
        return Err(KargainError::LiveConsignment);
    }
    if !m.active {
        return Err(KargainError::NoMandate);
    }
    Ok(m.agent)
}

pub fn request_recall(
    c: &ConsignmentRecord,
    caller: &[u8; 32],
    already_requested: bool,
    now: u64,
) -> Result<u64, KargainError> {
    if !c.is_offered_agented() {
        return Err(KargainError::NotOfferedAgented);
    }
    if c.seller != *caller {
        return Err(KargainError::NotConsignmentSeller);
    }
    if already_requested {
        return Err(KargainError::ReturnAlreadyRequested);
    }
    Ok(now)
}

pub fn force_recall_ready(
    c: &ConsignmentRecord,
    caller: &[u8; 32],
    requested_at: u64,
    now: u64,
) -> Result<(), KargainError> {
    if !c.is_offered_agented() {
        return Err(KargainError::NotOfferedAgented);
    }
    if c.seller != *caller {
        return Err(KargainError::NotConsignmentSeller);
    }
    if requested_at == 0 {
        return Err(KargainError::ReturnNotRequested);
    }
    if now < requested_at.saturating_add(RECALL_COOLDOWN_SECS) {
        return Err(KargainError::ReturnCooldownPending);
    }
    Ok(())
}

pub fn owner_withdraw_ok(c: &ConsignmentRecord, caller: &[u8; 32]) -> Result<(), KargainError> {
    require_offered_actionable(c)?;
    if c.agent != [0u8; 32] {
        return Err(KargainError::NotDirectConsignment);
    }
    if c.seller != *caller {
        return Err(KargainError::NotConsignmentSeller);
    }
    Ok(())
}

pub fn agent_withdraw_ok(c: &ConsignmentRecord, caller: &[u8; 32]) -> Result<(), KargainError> {
    require_offered_actionable(c)?;
    if c.agent != *caller {
        return Err(KargainError::NotConsignmentAgent);
    }
    Ok(())
}

pub fn enter_committed_not_offered(c: &mut ConsignmentRecord) -> Result<(), KargainError> {
    require_offered_actionable(c)?;
    c.committed_not_offered = true;
    Ok(())
}

pub fn terminate_to_owner(c: &mut ConsignmentRecord, _reason: CloseReason) {
    c.committed_not_offered = false;
    c.phase = Phase::Returned as u8;
}

pub fn close_lot(c: &mut ConsignmentRecord, _reason: CloseReason) {
    c.committed_not_offered = false;
    c.phase = Phase::Closed as u8;
}

/// Mode boundary: shared open signature refused (Ascending). Modes expose this
/// as a dedicated instruction body; shared crate keeps the name for parity.
pub fn refuse_shared_open_path() -> KargainError {
    KargainError::AscendingOpenPath
}

/// Mode boundary: setPrice refused (Ascending C4).
pub fn refuse_set_price_terms_fixed() -> KargainError {
    KargainError::TermsFixed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pk(n: u8) -> [u8; 32] {
        [n; 32]
    }

    fn margin() -> Compensation {
        Compensation::margin()
    }

    fn commission(bps: u16) -> Compensation {
        Compensation::commission(bps)
    }

    fn asset_denom() -> Denomination {
        Denomination {
            kind: DenominationKind::Asset as u8,
            currency_code: [0u8; 32],
        }
    }

    #[test]
    fn phase_and_close_reason_ordinals() {
        assert_eq!(Phase::None as u8, 0);
        assert_eq!(Phase::Offered as u8, 1);
        assert_eq!(Phase::Closed as u8, 2);
        assert_eq!(Phase::Returned as u8, 3);
        assert_eq!(CloseReason::Returned as u8, 0);
        assert_eq!(CloseReason::Sold as u8, 1);
        assert_eq!(CloseReason::Recalled as u8, 4);
        assert_eq!(CloseReason::ReversalAbandoned as u8, 6);
    }

    #[test]
    fn fee_too_high_and_zero_address_on_config() {
        assert_eq!(
            CommerceConfig::new(pk(1), [0u8; 32], 10, pk(2), 0),
            Err(KargainError::ZeroAddress)
        );
        assert_eq!(
            CommerceConfig::new(pk(1), pk(3), 10_001, pk(2), 0),
            Err(KargainError::FeeTooHigh)
        );
    }

    #[test]
    fn concessions_refuse_wrong_direction() {
        let mut c = write_open(
            pk(9),
            pk(1),
            pk(2),
            pk(3),
            asset_denom(),
            500,
            commission(200),
            1000,
            250,
            1,
            0,
        );
        assert_eq!(
            lower_floor(&mut c, &pk(1), &pk(1), 500),
            Err(KargainError::CannotRaiseFloor)
        );
        assert_eq!(
            lower_floor(&mut c, &pk(1), &pk(1), 600),
            Err(KargainError::CannotRaiseFloor)
        );
        assert!(lower_floor(&mut c, &pk(1), &pk(1), 400).is_ok());
        assert_eq!(c.floor, 400);

        assert_eq!(
            lower_commission(&mut c, &pk(2), 200),
            Err(KargainError::CannotRaiseCommission)
        );
        assert!(lower_commission(&mut c, &pk(2), 100).is_ok());
        assert_eq!(
            lower_commission(&mut c, &pk(2), 50),
            Ok(())
        );

        // D-27 settle rewrite — may raise or rewrite freely while live
        assert!(set_snapshot_floor(&mut c, 900).is_ok());
        assert_eq!(c.floor, 900);
        close_lot(&mut c, CloseReason::Sold);
        assert_eq!(
            set_snapshot_floor(&mut c, 1),
            Err(KargainError::NoLiveConsignment)
        );

        let mut margin_lot = write_open(
            pk(8),
            pk(1),
            pk(2),
            pk(3),
            asset_denom(),
            500,
            margin(),
            1000,
            250,
            1,
            0,
        );
        assert_eq!(
            lower_commission(&mut margin_lot, &pk(2), 0),
            Err(KargainError::NotCommissionForm)
        );
    }

    #[test]
    fn set_price_agented_below_floor() {
        let mut c = write_open(
            pk(9),
            pk(1),
            pk(2),
            pk(3),
            asset_denom(),
            900,
            margin(),
            1000,
            250,
            1,
            0,
        );
        // platform = 25 on 1000; headroom 975; floor 900 ok at 1000
        assert!(set_price(&mut c, &pk(2), 1000).is_ok());
        // too low
        assert_eq!(
            set_price(&mut c, &pk(2), 100),
            Err(KargainError::BelowFloor)
        );
        assert_eq!(
            set_price(&mut c, &pk(1), 1000),
            Err(KargainError::NotConsignmentRunner)
        );
    }

    #[test]
    fn recall_cooldown_and_rc1() {
        let mut c = write_open(
            pk(9),
            pk(1),
            pk(2),
            pk(3),
            asset_denom(),
            500,
            margin(),
            1000,
            250,
            1,
            0,
        );
        let t0 = 1_000_000u64;
        let requested = request_recall(&c, &pk(1), false, t0).unwrap();
        assert_eq!(
            force_recall_ready(&c, &pk(1), requested, t0 + 1),
            Err(KargainError::ReturnCooldownPending)
        );
        assert!(force_recall_ready(&c, &pk(1), requested, t0 + RECALL_COOLDOWN_SECS).is_ok());

        enter_committed_not_offered(&mut c).unwrap();
        assert!(c.is_live());
        assert!(!c.is_offered_actionable());
        assert_eq!(
            request_recall(&c, &pk(1), false, t0),
            Err(KargainError::NotOfferedAgented)
        );
    }

    #[test]
    fn split_uses_lot_fee_snapshot() {
        let c = write_open(
            pk(9),
            pk(1),
            [0u8; 32],
            [0u8; 32],
            asset_denom(),
            0,
            margin(),
            1000,
            250, // snapshotted
            1,
            0,
        );
        let s = compute_split_for_lot(1000, &c).unwrap();
        assert_eq!(s.platform, 25);
        assert_eq!(s.owner_amount, 975);
        assert_eq!(s.agent_amount, 0);
    }

    #[test]
    fn mode_boundary_refusals_named() {
        assert_eq!(refuse_shared_open_path(), KargainError::AscendingOpenPath);
        assert_eq!(refuse_set_price_terms_fixed(), KargainError::TermsFixed);
    }

    #[test]
    fn withdraw_paths() {
        let direct = write_open(
            pk(9),
            pk(1),
            [0u8; 32],
            pk(3),
            asset_denom(),
            0,
            margin(),
            100,
            10,
            1,
            0,
        );
        assert!(owner_withdraw_ok(&direct, &pk(1)).is_ok());
        assert_eq!(
            owner_withdraw_ok(&direct, &pk(2)),
            Err(KargainError::NotConsignmentSeller)
        );

        let agented = write_open(
            pk(8),
            pk(1),
            pk(2),
            pk(3),
            asset_denom(),
            50,
            margin(),
            100,
            10,
            1,
            0,
        );
        assert_eq!(
            owner_withdraw_ok(&agented, &pk(1)),
            Err(KargainError::NotDirectConsignment)
        );
        assert!(agent_withdraw_ok(&agented, &pk(2)).is_ok());
    }

    #[test]
    fn require_config_authority_wrong_config_pda_refused() {
        let program_id = Pubkey::new_from_array(pk(7));
        let authority_key = Pubkey::new_from_array(pk(1));
        let wrong = Pubkey::new_from_array(pk(9));
        let mut al = 0u64;
        let mut cl = 0u64;
        let mut a_data: [u8; 0] = [];
        let mut c_data: [u8; 0] = [];
        let authority = AccountInfo::new(
            &authority_key,
            true,
            false,
            &mut al,
            &mut a_data,
            &program_id,
            false,
            0,
        );
        let config = AccountInfo::new(
            &wrong,
            false,
            false,
            &mut cl,
            &mut c_data,
            &program_id,
            false,
            0,
        );
        let err = require_config_authority(&authority, &config, &program_id, &pk(1))
            .expect_err("wrong pda");
        assert_eq!(err, ProgramError::InvalidSeeds);
    }

    #[test]
    fn require_config_authority_unsigned_refused() {
        let program_id = Pubkey::new_from_array(pk(7));
        let authority_key = Pubkey::new_from_array(pk(1));
        let (config_key, _) = config_pda(&program_id);
        let mut al = 0u64;
        let mut cl = 0u64;
        let mut a_data: [u8; 0] = [];
        let mut c_data: [u8; 0] = [];
        let authority = AccountInfo::new(
            &authority_key,
            false,
            false,
            &mut al,
            &mut a_data,
            &program_id,
            false,
            0,
        );
        let config = AccountInfo::new(
            &config_key,
            false,
            false,
            &mut cl,
            &mut c_data,
            &program_id,
            false,
            0,
        );
        let err = require_config_authority(&authority, &config, &program_id, &pk(1))
            .expect_err("unsigned");
        assert_eq!(err, ProgramError::MissingRequiredSignature);
    }

    #[test]
    fn require_config_authority_wrong_key_refused_not_owner() {
        let program_id = Pubkey::new_from_array(pk(7));
        let wrong_key = Pubkey::new_from_array(pk(2));
        let (config_key, _) = config_pda(&program_id);
        let mut al = 0u64;
        let mut cl = 0u64;
        let mut a_data: [u8; 0] = [];
        let mut c_data: [u8; 0] = [];
        let authority = AccountInfo::new(
            &wrong_key,
            true,
            false,
            &mut al,
            &mut a_data,
            &program_id,
            false,
            0,
        );
        let config = AccountInfo::new(
            &config_key,
            false,
            false,
            &mut cl,
            &mut c_data,
            &program_id,
            false,
            0,
        );
        let err = require_config_authority(&authority, &config, &program_id, &pk(1))
            .expect_err("wrong key");
        assert_eq!(
            err,
            ProgramError::Custom(u32::from(KargainError::NotOwner))
        );
    }

    #[test]
    fn require_config_authority_correct_accepted() {
        let program_id = Pubkey::new_from_array(pk(7));
        let authority_key = Pubkey::new_from_array(pk(1));
        let (config_key, _) = config_pda(&program_id);
        let mut al = 0u64;
        let mut cl = 0u64;
        let mut a_data: [u8; 0] = [];
        let mut c_data: [u8; 0] = [];
        let authority = AccountInfo::new(
            &authority_key,
            true,
            false,
            &mut al,
            &mut a_data,
            &program_id,
            false,
            0,
        );
        let config = AccountInfo::new(
            &config_key,
            false,
            false,
            &mut cl,
            &mut c_data,
            &program_id,
            false,
            0,
        );
        assert!(require_config_authority(&authority, &config, &program_id, &pk(1)).is_ok());
    }

    #[test]
    fn consignment_account_is_live_empty_is_false() {
        let program_id = Pubkey::new_from_array(pk(7));
        let token_id = pk(2);
        let (key, _) = consignment_pda(&program_id, &token_id);
        let owner = solana_program::system_program::ID;
        let mut lamports = 0u64;
        let mut data: Vec<u8> = vec![];
        let info = AccountInfo::new(&key, false, false, &mut lamports, &mut data, &owner, false, 0);
        assert_eq!(
            consignment_account_is_live(&program_id, &info, &token_id).unwrap(),
            false
        );
    }

    #[test]
    fn consignment_account_is_live_undecodable_is_invalid_account_data() {
        let program_id = Pubkey::new_from_array(pk(7));
        let token_id = pk(2);
        let (key, _) = consignment_pda(&program_id, &token_id);
        let mut lamports = 1u64;
        let mut data = vec![0xABu8; 16]; // non-empty, not a ConsignmentRecord
        // Old soft pattern would invent false; fail-closed refuses.
        let soft = ConsignmentRecord::try_from_slice(&data)
            .map(|c| c.is_live())
            .unwrap_or(false);
        assert!(!soft, "soft unwrap_or(false) invents not-live (red control)");
        let info = AccountInfo::new(
            &key,
            false,
            false,
            &mut lamports,
            &mut data,
            &program_id,
            false,
            0,
        );
        assert_eq!(
            consignment_account_is_live(&program_id, &info, &token_id).unwrap_err(),
            ProgramError::InvalidAccountData,
        );
    }

    #[test]
    fn recall_account_is_requested_empty_is_false() {
        let program_id = Pubkey::new_from_array(pk(7));
        let token_id = pk(2);
        let (key, _) = recall_pda(&program_id, &token_id);
        let owner = solana_program::system_program::ID;
        let mut lamports = 0u64;
        let mut data: Vec<u8> = vec![];
        let info = AccountInfo::new(&key, false, false, &mut lamports, &mut data, &owner, false, 0);
        assert_eq!(
            recall_account_is_requested(&program_id, &info, &token_id).unwrap(),
            false
        );
        assert_eq!(
            recall_account_requested_at(&program_id, &info, &token_id).unwrap(),
            0
        );
    }

    #[test]
    fn recall_account_is_requested_undecodable_is_invalid_account_data() {
        let program_id = Pubkey::new_from_array(pk(7));
        let token_id = pk(2);
        let (key, _) = recall_pda(&program_id, &token_id);
        let mut lamports = 1u64;
        let mut data = vec![0xABu8; 16]; // non-empty, not a RecallRecord
        let soft = RecallRecord::try_from_slice(&data)
            .map(|r| r.requested_at != 0)
            .unwrap_or(false);
        assert!(!soft, "soft unwrap_or(false) invents not-requested (red control)");
        let info = AccountInfo::new(
            &key,
            false,
            false,
            &mut lamports,
            &mut data,
            &program_id,
            false,
            0,
        );
        assert_eq!(
            recall_account_is_requested(&program_id, &info, &token_id).unwrap_err(),
            ProgramError::InvalidAccountData,
        );
        assert_eq!(
            recall_account_requested_at(&program_id, &info, &token_id).unwrap_err(),
            ProgramError::InvalidAccountData,
        );
    }

    fn grant_ok(
        owner: [u8; 32],
        caller: [u8; 32],
        is_live: bool,
        transfer_delegate_ok: bool,
        agent: [u8; 32],
    ) -> Result<MandateRecord, KargainError> {
        grant_mandate(
            pk(9),
            &owner,
            &caller,
            is_live,
            transfer_delegate_ok,
            agent,
            1,
            pk(8),
            asset_denom(),
            100,
            margin(),
            1,
        )
    }

    /// EVM Mandate.grant order: owner → live → approval → zero agent.
    #[test]
    fn grant_mandate_refuse_order() {
        let owner = pk(1);
        let agent = pk(2);

        // Non-owner (approval also false) → NotPassportOwner first
        assert_eq!(
            grant_ok(owner, pk(3), false, false, agent).unwrap_err(),
            KargainError::NotPassportOwner,
        );
        // Owner+delegate both fail → still NotPassportOwner (order pin)
        assert_eq!(
            grant_ok(owner, pk(99), false, false, agent).unwrap_err(),
            KargainError::NotPassportOwner,
        );
        // Live (owner ok, delegate ok)
        assert_eq!(
            grant_ok(owner, owner, true, true, agent).unwrap_err(),
            KargainError::LiveConsignment,
        );
        // No delegate (owner ok, not live)
        assert_eq!(
            grant_ok(owner, owner, false, false, agent).unwrap_err(),
            KargainError::NotTransferDelegate,
        );
        // Zero agent (all prior ok)
        assert_eq!(
            grant_ok(owner, owner, false, true, [0u8; 32]).unwrap_err(),
            KargainError::ZeroAddress,
        );
        // Happy path
        assert!(grant_ok(owner, owner, false, true, agent).is_ok());
    }
}
