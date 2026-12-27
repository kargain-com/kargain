//! Answer-account proof for active-verifier status (passport consume).
//!
//! Four checks: owner program, discriminator+length, PDA re-derive from signer,
//! `active == true`. Mismatch on 1–3 → SourceUnanswerable; inactive → NotActiveVerifier.

use kargain_errors::KargainError;
use solana_program::{account_info::AccountInfo, program_error::ProgramError, pubkey::Pubkey};

use crate::seeds::stake_pda;
use crate::state::{StakeAccount, STAKE_DISCRIMINATOR};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StakeAnswerView {
    Active,
    Inactive,
    Unanswerable,
}

/// Host/unit helper — same predicate passport uses on-chain.
pub fn classify_stake_answer(
    stake: &AccountInfo,
    expected_wallet: &[u8; 32],
    staking_program: &Pubkey,
) -> StakeAnswerView {
    let (expected, _) = stake_pda(staking_program, expected_wallet);
    match kargain_account_load::load_padded::<StakeAccount>(
        stake,
        staking_program,
        &expected,
        &STAKE_DISCRIMINATOR,
        |s| &s.wallet == expected_wallet,
    ) {
        Ok(loaded) if loaded.active => StakeAnswerView::Active,
        Ok(_) => StakeAnswerView::Inactive,
        Err(_) => StakeAnswerView::Unanswerable,
    }
}

pub fn prove_active_verifier(
    stake: &AccountInfo,
    expected_wallet: &[u8; 32],
    staking_program: &Pubkey,
) -> Result<(), KargainError> {
    match classify_stake_answer(stake, expected_wallet, staking_program) {
        StakeAnswerView::Active => Ok(()),
        StakeAnswerView::Inactive => Err(KargainError::NotActiveVerifier),
        StakeAnswerView::Unanswerable => Err(KargainError::SourceUnanswerable),
    }
}

/// On-chain §13.7a proof: load the stake through the account-load owner.
/// Failures of owner, discriminator, or derived key are `SourceUnanswerable`.
pub fn prove_active_verifier_account(
    stake: &AccountInfo,
    expected_wallet: &[u8; 32],
    staking_program: &Pubkey,
) -> Result<(), ProgramError> {
    prove_active_verifier(stake, expected_wallet, staking_program)
        .map_err(|e| ProgramError::Custom(u32::from(e)))
}

pub fn is_active_verifier_record(stake: Option<&StakeAccount>) -> bool {
    matches!(stake, Some(s) if s.discriminator == STAKE_DISCRIMINATOR && s.active)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::STAKE_ACCOUNT_SPACE;
    use solana_program::system_program;

    fn sample_active(wallet: [u8; 32]) -> StakeAccount {
        StakeAccount {
            discriminator: STAKE_DISCRIMINATOR,
            wallet,
            amount: 1,
            staked_at: 1,
            active: true,
            unlock_at: 0,
            verification_fee: 0,
            bump: 255,
        }
    }

    struct StakeSlot {
        key: Pubkey,
        owner: Pubkey,
        lamports: u64,
        data: Vec<u8>,
    }

    fn info<'a>(slot: &'a mut StakeSlot) -> AccountInfo<'a> {
        AccountInfo::new(
            &slot.key,
            false,
            false,
            &mut slot.lamports,
            slot.data.as_mut_slice(),
            &slot.owner,
            false,
            0,
        )
    }

    #[test]
    fn stake_account_space_sole_allocation() {
        assert_eq!(STAKE_ACCOUNT_SPACE, 128);
        let packed = borsh::to_vec(&sample_active([0u8; 32])).unwrap().len();
        assert!(
            packed <= STAKE_ACCOUNT_SPACE,
            "borsh payload {packed} must fit fixed allocation {STAKE_ACCOUNT_SPACE}"
        );
    }

    #[test]
    fn wrong_owner_unanswerable() {
        let w = [1u8; 32];
        let pid = Pubkey::new_unique();
        let (key, _) = stake_pda(&pid, &w);
        let mut slot = StakeSlot {
            key,
            owner: Pubkey::new_unique(),
            lamports: 1,
            data: borsh::to_vec(&sample_active(w)).unwrap(),
        };
        assert_eq!(
            prove_active_verifier(&info(&mut slot), &w, &pid),
            Err(KargainError::SourceUnanswerable)
        );
    }

    #[test]
    fn wrong_pda_key_unanswerable() {
        let w = [2u8; 32];
        let pid = Pubkey::new_unique();
        let mut slot = StakeSlot {
            key: Pubkey::new_unique(),
            owner: pid,
            lamports: 1,
            data: borsh::to_vec(&sample_active(w)).unwrap(),
        };
        assert_eq!(
            prove_active_verifier(&info(&mut slot), &w, &pid),
            Err(KargainError::SourceUnanswerable)
        );
    }

    #[test]
    fn inactive_not_active_verifier() {
        let w = [3u8; 32];
        let mut s = sample_active(w);
        s.active = false;
        s.unlock_at = 99;
        let pid = Pubkey::new_unique();
        let (key, _) = stake_pda(&pid, &w);
        let mut slot = StakeSlot {
            key,
            owner: pid,
            lamports: 1,
            data: borsh::to_vec(&s).unwrap(),
        };
        assert_eq!(
            prove_active_verifier(&info(&mut slot), &w, &pid),
            Err(KargainError::NotActiveVerifier)
        );
    }

    #[test]
    fn active_ok() {
        let w = [4u8; 32];
        let pid = Pubkey::new_unique();
        let (key, _) = stake_pda(&pid, &w);
        let mut slot = StakeSlot {
            key,
            owner: pid,
            lamports: 1,
            data: borsh::to_vec(&sample_active(w)).unwrap(),
        };
        assert!(prove_active_verifier(&info(&mut slot), &w, &pid).is_ok());
    }

    #[test]
    fn leave_clears_fee_and_deactivates_without_pass() {
        let mut s = sample_active([9u8; 32]);
        s.verification_fee = 42;
        assert!(s.active);
        s.active = false;
        s.unlock_at = 1_209_600;
        s.verification_fee = 0;
        assert!(!s.active);
        assert_eq!(s.verification_fee, 0);
        assert_eq!(s.unlock_at, 1_209_600);
        assert!(!is_active_verifier_record(Some(&s)));
    }

    #[test]
    fn missing_data_unanswerable_not_silent_inactive() {
        let w = [5u8; 32];
        let pid = Pubkey::new_unique();
        let (key, _) = stake_pda(&pid, &w);
        let mut slot = StakeSlot {
            key,
            owner: system_program::ID,
            lamports: 1,
            data: vec![],
        };
        assert_eq!(
            prove_active_verifier(&info(&mut slot), &w, &pid),
            Err(KargainError::SourceUnanswerable)
        );
    }
}
