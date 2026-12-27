//! One-shot passport-program binding for mode programs (S8-E step 5).
//!
//! FixedPrice (and Ascending in step 6) store the bound passport program id in a
//! mode-owned PDA. Layout is independent of `CommerceConfig` (live configs are
//! 109 B and shared across modes).

use borsh::{BorshDeserialize, BorshSerialize};
use kargain_errors::KargainError;
use solana_program::{
    account_info::AccountInfo,
    program_error::ProgramError,
    pubkey::Pubkey,
};

/// Seed under the mode program id for the one-shot passport binding PDA.
pub const PASSPORT_BINDING_SEED: &[u8] = b"passport-bind";

pub const PASSPORT_BINDING_DISCRIMINATOR: [u8; 8] = *b"kp_pbind";

#[derive(Debug, Clone, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub struct PassportBinding {
    pub discriminator: [u8; 8],
    pub passport_program: [u8; 32],
    pub bump: u8,
}

impl PassportBinding {
    pub const SPACE: usize = 8 + 32 + 1;

    pub fn new(passport_program: Pubkey, bump: u8) -> Self {
        Self {
            discriminator: PASSPORT_BINDING_DISCRIMINATOR,
            passport_program: passport_program.to_bytes(),
            bump,
        }
    }

    pub fn passport_program_key(&self) -> Pubkey {
        Pubkey::new_from_array(self.passport_program)
    }
}

/// Derive the passport-binding PDA under `mode_program`.
#[inline]
pub fn passport_binding_pda(mode_program: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[PASSPORT_BINDING_SEED], mode_program)
}

fn into_pe(e: KargainError) -> ProgramError {
    ProgramError::Custom(u32::from(e))
}

/// Load a bound passport program id, or refuse with `PassportProgramUnbound`.
///
/// Order: PDA key → empty → 140 → owner → length/decode/discriminator.
/// Never-created PDAs are empty + system-owned; empty is checked before owner
/// so the named unbound error is reachable on chain.
pub fn require_bound_passport_program(
    mode_program: &Pubkey,
    binding_info: &AccountInfo,
) -> Result<Pubkey, ProgramError> {
    let (expected, _) = passport_binding_pda(mode_program);
    match kargain_account_load::load_or_absent_space::<PassportBinding>(
        binding_info,
        mode_program,
        &expected,
        &PASSPORT_BINDING_DISCRIMINATOR,
        PassportBinding::SPACE,
        |_| true,
    ) {
        Ok(kargain_account_load::Loaded::Nothing) => {
            Err(into_pe(KargainError::PassportProgramUnbound))
        }
        Ok(kargain_account_load::Loaded::Record(binding)) => Ok(binding.passport_program_key()),
        Err(ProgramError::InvalidSeeds) => Err(ProgramError::InvalidSeeds),
        Err(ProgramError::IncorrectProgramId) => Err(ProgramError::IncorrectProgramId),
        Err(_) => Err(into_pe(KargainError::PassportProgramUnbound)),
    }
}

/// Refuse a second bind when the binding PDA is already a record.
/// Nothing at the derived address (including a prefunded nothing) is free.
pub fn require_binding_uninitialised(
    mode_program: &Pubkey,
    binding_info: &AccountInfo,
) -> Result<(), ProgramError> {
    let (expected, _) = passport_binding_pda(mode_program);
    match kargain_account_load::load_or_absent_space::<PassportBinding>(
        binding_info,
        mode_program,
        &expected,
        &PASSPORT_BINDING_DISCRIMINATOR,
        PassportBinding::SPACE,
        |_| true,
    ) {
        Ok(kargain_account_load::Loaded::Nothing) => Ok(()),
        Ok(kargain_account_load::Loaded::Record(_)) => {
            Err(ProgramError::AccountAlreadyInitialized)
        }
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use solana_program::system_program;

    #[test]
    fn space_is_exact() {
        assert_eq!(PassportBinding::SPACE, 41);
        let b = PassportBinding::new(Pubkey::new_unique(), 255);
        let mut buf = Vec::new();
        b.serialize(&mut buf).unwrap();
        assert_eq!(buf.len(), PassportBinding::SPACE);
    }

    #[test]
    fn pda_derivation_is_stable() {
        let mode = Pubkey::new_from_array([7u8; 32]);
        let (a, bump) = passport_binding_pda(&mode);
        let (b, bump2) = passport_binding_pda(&mode);
        assert_eq!(a, b);
        assert_eq!(bump, bump2);
        assert_ne!(a, mode);
    }

    #[test]
    fn unbound_error_ordinal_is_140() {
        assert_eq!(u32::from(KargainError::PassportProgramUnbound), 140);
    }

    /// Pre-corrective order: owner before empty → IncorrectProgramId on real unbound.
    fn old_order_require_bound(
        mode_program: &Pubkey,
        binding_info: &AccountInfo,
    ) -> Result<Pubkey, ProgramError> {
        let (expected, _) = passport_binding_pda(mode_program);
        if binding_info.key != &expected {
            return Err(ProgramError::InvalidSeeds);
        }
        if binding_info.owner != mode_program {
            return Err(ProgramError::IncorrectProgramId);
        }
        let data = binding_info.try_borrow_data()?;
        if data.len() < PassportBinding::SPACE {
            return Err(into_pe(KargainError::PassportProgramUnbound));
        }
        let binding = PassportBinding::try_from_slice(&data[..PassportBinding::SPACE])
            .map_err(|_| into_pe(KargainError::PassportProgramUnbound))?;
        if binding.discriminator != PASSPORT_BINDING_DISCRIMINATOR {
            return Err(into_pe(KargainError::PassportProgramUnbound));
        }
        Ok(binding.passport_program_key())
    }

    #[test]
    fn real_unbound_system_empty_is_passport_program_unbound() {
        let mode = Pubkey::new_from_array([9u8; 32]);
        let (bkey, _) = passport_binding_pda(&mode);
        let mut lamports = 0u64;
        let mut data = vec![];
        let system = system_program::ID;
        let info = AccountInfo::new(
            &bkey,
            false,
            false,
            &mut lamports,
            &mut data,
            &system,
            false,
            0,
        );
        assert_eq!(
            old_order_require_bound(&mode, &info).unwrap_err(),
            ProgramError::IncorrectProgramId,
            "old order must fail as IncorrectProgramId on real unbound (red control)"
        );
        assert_eq!(
            require_bound_passport_program(&mode, &info).unwrap_err(),
            ProgramError::Custom(u32::from(KargainError::PassportProgramUnbound)),
        );
    }

    #[test]
    fn mode_owned_wrong_disc_refuses_unbound() {
        let mode = Pubkey::new_from_array([9u8; 32]);
        let (bkey, _) = passport_binding_pda(&mode);
        let mut lamports = 1u64;
        let mut data = vec![0u8; PassportBinding::SPACE];
        data[..8].copy_from_slice(b"wrongdis");
        let info = AccountInfo::new(
            &bkey,
            false,
            false,
            &mut lamports,
            &mut data,
            &mode,
            false,
            0,
        );
        assert_eq!(
            require_bound_passport_program(&mode, &info).unwrap_err(),
            ProgramError::Custom(u32::from(KargainError::PassportProgramUnbound)),
        );
    }

    #[test]
    fn any_nonempty_binding_refuses_rebind() {
        let mode = Pubkey::new_from_array([3u8; 32]);
        let (bkey, _) = passport_binding_pda(&mode);
        let mut lamports = 1u64;
        let binding = PassportBinding::new(Pubkey::new_from_array([9u8; 32]), 255);
        let mut data = borsh::to_vec(&binding).unwrap();
        data.resize(PassportBinding::SPACE, 0);
        let info = AccountInfo::new(
            &bkey,
            false,
            true,
            &mut lamports,
            &mut data,
            &mode,
            false,
            0,
        );
        assert_eq!(
            require_binding_uninitialised(&mode, &info).unwrap_err(),
            ProgramError::AccountAlreadyInitialized,
        );
        let mut empty = vec![];
        let empty_info = AccountInfo::new(
            &bkey,
            false,
            true,
            &mut lamports,
            &mut empty,
            &system_program::ID,
            false,
            0,
        );
        assert!(require_binding_uninitialised(&mode, &empty_info).is_ok());
    }
}
