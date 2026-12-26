//! `verify_passport` — active-verifier answer-account + self-verify refuse.

use kargain_errors::KargainError;
use kar_pro_staking::prove_active_verifier;
use solana_program::{account_info::AccountInfo, pubkey::Pubkey};

use crate::state::Status;

/// On-chain verify gate after the stake account has been loaded.
pub fn check_verify_passport(
    asset_exists: bool,
    custody_locked: bool,
    burned: bool,
    status: Status,
    asset_owner: &Pubkey,
    verifier: &Pubkey,
) -> Result<(), KargainError> {
    if !asset_exists || burned {
        return Err(KargainError::NonexistentToken);
    }
    if custody_locked {
        return Err(KargainError::PassportBridgedAway);
    }
    if asset_owner == verifier {
        return Err(KargainError::CannotSelfVerify);
    }
    if status != Status::Unverified {
        return Err(KargainError::InvalidStatus);
    }
    Ok(())
}

/// Host verify gate: stake proof from the owner, then the same status checks.
pub fn check_verify_passport_with_stake(
    asset_exists: bool,
    custody_locked: bool,
    burned: bool,
    status: Status,
    asset_owner: &Pubkey,
    verifier: &Pubkey,
    stake: &AccountInfo,
    staking_program: &Pubkey,
) -> Result<(), KargainError> {
    if !asset_exists || burned {
        return Err(KargainError::NonexistentToken);
    }
    if custody_locked {
        return Err(KargainError::PassportBridgedAway);
    }
    let verifier_bytes = verifier.to_bytes();
    prove_active_verifier(stake, &verifier_bytes, staking_program)?;
    check_verify_passport(
        asset_exists,
        custody_locked,
        burned,
        status,
        asset_owner,
        verifier,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use kar_pro_staking::{stake_pda, StakeAccount, STAKE_DISCRIMINATOR};

    fn active_stake(wallet: [u8; 32]) -> Vec<u8> {
        borsh::to_vec(&StakeAccount {
            discriminator: STAKE_DISCRIMINATOR,
            wallet,
            amount: 1,
            staked_at: 1,
            active: true,
            unlock_at: 0,
            verification_fee: 0,
            bump: 255,
        })
        .unwrap()
    }

    struct StakeSlot {
        key: Pubkey,
        owner: Pubkey,
        lamports: u64,
        data: Vec<u8>,
    }

    fn stake_info<'a>(slot: &'a mut StakeSlot) -> AccountInfo<'a> {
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

    fn owned_stake(staking: Pubkey, key: Pubkey, data: Vec<u8>) -> StakeSlot {
        StakeSlot {
            key,
            owner: staking,
            lamports: 1,
            data,
        }
    }

    #[test]
    fn happy_path() {
        let staking = Pubkey::new_unique();
        let verifier = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let w = verifier.to_bytes();
        let data = active_stake(w);
        let (key, _) = stake_pda(&staking, &w);
        let mut slot = owned_stake(staking, key, data);
        assert!(check_verify_passport_with_stake(
            true,
            false,
            false,
            Status::Unverified,
            &owner,
            &verifier,
            &stake_info(&mut slot),
            &staking,
        )
        .is_ok());
    }

    #[test]
    fn self_verify_refused() {
        let staking = Pubkey::new_unique();
        let verifier = Pubkey::new_unique();
        let w = verifier.to_bytes();
        let data = active_stake(w);
        let (key, _) = stake_pda(&staking, &w);
        let mut slot = owned_stake(staking, key, data);
        assert_eq!(
            check_verify_passport_with_stake(
                true,
                false,
                false,
                Status::Unverified,
                &verifier,
                &verifier,
                &stake_info(&mut slot),
                &staking,
            ),
            Err(KargainError::CannotSelfVerify)
        );
    }

    #[test]
    fn wrong_owner_program_unanswerable() {
        let staking = Pubkey::new_unique();
        let verifier = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let w = verifier.to_bytes();
        let data = active_stake(w);
        let (key, _) = stake_pda(&staking, &w);
        let mut slot = StakeSlot {
            key,
            owner: Pubkey::new_unique(),
            lamports: 1,
            data,
        };
        assert_eq!(
            check_verify_passport_with_stake(
                true,
                false,
                false,
                Status::Unverified,
                &owner,
                &verifier,
                &stake_info(&mut slot),
                &staking,
            ),
            Err(KargainError::SourceUnanswerable)
        );
    }

    #[test]
    fn wrong_pda_unanswerable() {
        let staking = Pubkey::new_unique();
        let verifier = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let w = verifier.to_bytes();
        let data = active_stake(w);
        let wrong = Pubkey::new_unique();
        let mut slot = owned_stake(staking, wrong, data);
        assert_eq!(
            check_verify_passport_with_stake(
                true,
                false,
                false,
                Status::Unverified,
                &owner,
                &verifier,
                &stake_info(&mut slot),
                &staking,
            ),
            Err(KargainError::SourceUnanswerable)
        );
    }

    #[test]
    fn inactive_mid_unbond() {
        let staking = Pubkey::new_unique();
        let verifier = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let w = verifier.to_bytes();
        let data = borsh::to_vec(&StakeAccount {
            discriminator: STAKE_DISCRIMINATOR,
            wallet: w,
            amount: 1,
            staked_at: 1,
            active: false,
            unlock_at: 99,
            verification_fee: 0,
            bump: 255,
        })
        .unwrap();
        let (key, _) = stake_pda(&staking, &w);
        let mut slot = owned_stake(staking, key, data);
        assert_eq!(
            check_verify_passport_with_stake(
                true,
                false,
                false,
                Status::Unverified,
                &owner,
                &verifier,
                &stake_info(&mut slot),
                &staking,
            ),
            Err(KargainError::NotActiveVerifier)
        );
    }

    #[test]
    fn invalid_status() {
        let staking = Pubkey::new_unique();
        let verifier = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let w = verifier.to_bytes();
        let data = active_stake(w);
        let (key, _) = stake_pda(&staking, &w);
        let mut slot = owned_stake(staking, key, data);
        assert_eq!(
            check_verify_passport_with_stake(
                true,
                false,
                false,
                Status::Verified,
                &owner,
                &verifier,
                &stake_info(&mut slot),
                &staking,
            ),
            Err(KargainError::InvalidStatus)
        );
    }

    #[test]
    fn left_then_rejoined_verify_ok() {
        let staking = Pubkey::new_unique();
        let verifier = Pubkey::new_unique();
        let owner = Pubkey::new_unique();
        let w = verifier.to_bytes();
        let inactive = borsh::to_vec(&StakeAccount {
            discriminator: STAKE_DISCRIMINATOR,
            wallet: w,
            amount: 1,
            staked_at: 1,
            active: false,
            unlock_at: 99,
            verification_fee: 0,
            bump: 255,
        })
        .unwrap();
        let (key, _) = stake_pda(&staking, &w);
        let mut slot = owned_stake(staking, key, inactive);
        assert_eq!(
            check_verify_passport_with_stake(
                true,
                false,
                false,
                Status::Unverified,
                &owner,
                &verifier,
                &stake_info(&mut slot),
                &staking,
            ),
            Err(KargainError::NotActiveVerifier)
        );
        let active = active_stake(w);
        let mut slot = owned_stake(staking, key, active);
        assert!(check_verify_passport_with_stake(
            true,
            false,
            false,
            Status::Unverified,
            &owner,
            &verifier,
            &stake_info(&mut slot),
            &staking,
        )
        .is_ok());
    }
}
