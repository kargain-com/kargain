//! Core plugin reader. Linked only by programs that read a plugin.
//!
//! Reads the plugin registry and deserializes only the one plugin that is
//! needed. A missing plugin and a malformed asset are two different answers.

use kargain_core_liveness::is_live_core_asset;
use kargain_errors::KargainError;
use mpl_core::PluginRegistryV1Safe;
use mpl_core::{
    accounts::{BaseAssetV1, PluginHeaderV1},
    types::PluginAuthority,
    DataBlob,
};
use solana_program::{account_info::AccountInfo, program_error::ProgramError, pubkey::Pubkey};

/// `PluginType::TransferDelegate`
const TRANSFER_DELEGATE: u8 = 3;
/// `PluginType::PermanentFreezeDelegate`
const PERMANENT_FREEZE_DELEGATE: u8 = 5;

fn into_pe(e: KargainError) -> ProgramError {
    ProgramError::Custom(u32::from(e))
}

fn malformed() -> ProgramError {
    ProgramError::InvalidAccountData
}

/// Registry of a live asset. `None` means the asset carries no plugin section.
fn load_registry(data: &[u8]) -> Result<Option<PluginRegistryV1Safe>, ProgramError> {
    let base = BaseAssetV1::from_bytes(data).map_err(|_| malformed())?;
    if base.len() == data.len() {
        return Ok(None);
    }
    if base.len() > data.len() {
        return Err(malformed());
    }
    let header = PluginHeaderV1::from_bytes(&data[base.len()..]).map_err(|_| malformed())?;
    let offset = header.plugin_registry_offset as usize;
    if offset >= data.len() {
        return Err(malformed());
    }
    let registry = PluginRegistryV1Safe::from_bytes(&data[offset..]).map_err(|_| malformed())?;
    Ok(Some(registry))
}

fn find_record(
    registry: &PluginRegistryV1Safe,
    plugin_type: u8,
) -> Option<&mpl_core::RegistryRecordSafe> {
    registry
        .registry
        .iter()
        .find(|record| record.plugin_type == plugin_type)
}

fn plugin_payload(data: &[u8], offset: u64, plugin_type: u8) -> Result<&[u8], ProgramError> {
    let start = offset as usize;
    if start >= data.len() || data[start] != plugin_type {
        return Err(malformed());
    }
    Ok(&data[start + 1..])
}

fn one_plugin(
    data: &[u8],
    plugin_type: u8,
) -> Result<Option<(PluginAuthority, &[u8])>, ProgramError> {
    let Some(registry) = load_registry(data)? else {
        return Ok(None);
    };
    let Some(record) = find_record(&registry, plugin_type) else {
        return Ok(None);
    };
    let payload = plugin_payload(data, record.offset, plugin_type)?;
    Ok(Some((record.authority.clone(), payload)))
}

pub fn core_asset_frozen(asset: &AccountInfo) -> Result<bool, ProgramError> {
    if !is_live_core_asset(asset) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    let data = asset.try_borrow_data()?;
    is_permanently_frozen_bytes(&data)
}

/// Pure freeze read from Core account bytes (host-testable).
pub fn is_permanently_frozen_bytes(data: &[u8]) -> Result<bool, ProgramError> {
    match one_plugin(data, PERMANENT_FREEZE_DELEGATE)? {
        Some((_, payload)) => {
            let frozen = *payload.first().ok_or_else(malformed)?;
            if frozen > 1 {
                return Err(malformed());
            }
            Ok(frozen == 1)
        }
        None => Ok(false),
    }
}

/// TransferDelegate plugin on a live Core asset.
pub fn core_has_transfer_delegate(
    asset: &AccountInfo,
    expected: &Pubkey,
) -> Result<bool, ProgramError> {
    if !is_live_core_asset(asset) {
        return Err(into_pe(KargainError::NotLiveCoreAsset));
    }
    let data = asset.try_borrow_data()?;
    has_transfer_delegate_bytes(&data, expected)
}

/// Whether a TransferDelegate plugin exists with authority equal to `expected`.
pub fn has_transfer_delegate_bytes(data: &[u8], expected: &Pubkey) -> Result<bool, ProgramError> {
    let Some((authority, _)) = one_plugin(data, TRANSFER_DELEGATE)? else {
        return Ok(false);
    };
    Ok(match authority {
        PluginAuthority::Address { address } => address == *expected,
        PluginAuthority::Owner | PluginAuthority::UpdateAuthority | PluginAuthority::None => false,
    })
}

/// TransferDelegate authority is Owner (or the plugin is absent).
pub fn transfer_delegate_authority_is_owner_bytes(data: &[u8]) -> Result<bool, ProgramError> {
    let Some((authority, _)) = one_plugin(data, TRANSFER_DELEGATE)? else {
        return Ok(true);
    };
    Ok(matches!(authority, PluginAuthority::Owner))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mpl_core::types::{Key, PluginAuthority, PluginType};

    fn pk(b: u8) -> Pubkey {
        Pubkey::new_from_array([b; 32])
    }

    fn asset_bytes(owner: Pubkey, frozen: Option<bool>, transfer: Option<Pubkey>) -> Vec<u8> {
        let mut base = Vec::new();
        base.push(Key::AssetV1 as u8);
        base.extend_from_slice(owner.as_ref());
        base.push(0u8);
        base.extend_from_slice(&0u32.to_le_bytes());
        base.extend_from_slice(&0u32.to_le_bytes());
        base.push(0u8);
        if frozen.is_none() && transfer.is_none() {
            return base;
        }
        let mut plugin_blobs: Vec<Vec<u8>> = Vec::new();
        let mut records: Vec<(u8, PluginAuthority, u64)> = Vec::new();
        let freeze_offset = (base.len() + 9) as u64;
        if let Some(frozen) = frozen {
            records.push((
                PluginType::PermanentFreezeDelegate as u8,
                PluginAuthority::UpdateAuthority,
                freeze_offset,
            ));
            plugin_blobs.push(vec![PluginType::PermanentFreezeDelegate as u8, u8::from(frozen)]);
        }
        if let Some(addr) = transfer {
            let offset = freeze_offset + plugin_blobs.iter().map(|b| b.len() as u64).sum::<u64>();
            records.push((
                PluginType::TransferDelegate as u8,
                PluginAuthority::Address { address: addr },
                offset,
            ));
            plugin_blobs.push(vec![PluginType::TransferDelegate as u8]);
        }
        let registry_offset =
            freeze_offset + plugin_blobs.iter().map(|b| b.len() as u64).sum::<u64>();
        let mut header = vec![3u8];
        header.extend_from_slice(&registry_offset.to_le_bytes());
        let mut registry = vec![4u8];
        registry.extend_from_slice(&(records.len() as u32).to_le_bytes());
        for (plugin_type, authority, offset) in &records {
            registry.push(*plugin_type);
            match authority {
                PluginAuthority::None => registry.push(0),
                PluginAuthority::Owner => registry.push(1),
                PluginAuthority::UpdateAuthority => registry.push(2),
                PluginAuthority::Address { address } => {
                    registry.push(3);
                    registry.extend_from_slice(address.as_ref());
                }
            }
            registry.extend_from_slice(&offset.to_le_bytes());
        }
        registry.extend_from_slice(&0u32.to_le_bytes());
        let mut out = base;
        out.extend(header);
        for blob in plugin_blobs {
            out.extend(blob);
        }
        out.extend(registry);
        out
    }

    #[test]
    fn missing_plugin_and_malformed_asset_are_two_answers() {
        let owner = pk(1);
        let none = asset_bytes(owner, None, None);
        assert_eq!(is_permanently_frozen_bytes(&none).unwrap(), false);
        assert_eq!(has_transfer_delegate_bytes(&none, &pk(2)).unwrap(), false);
        let freeze_only = asset_bytes(owner, Some(true), None);
        assert_eq!(is_permanently_frozen_bytes(&freeze_only).unwrap(), true);
        assert_eq!(
            has_transfer_delegate_bytes(&freeze_only, &pk(2)).unwrap(),
            false
        );
        assert_eq!(
            is_permanently_frozen_bytes(&[0xff, 0x00]).unwrap_err(),
            ProgramError::InvalidAccountData
        );
        let mut truncated = asset_bytes(owner, Some(false), Some(pk(2)));
        truncated.truncate(truncated.len() - 4);
        assert_eq!(
            is_permanently_frozen_bytes(&truncated).unwrap_err(),
            ProgramError::InvalidAccountData
        );
    }

    #[test]
    fn transfer_delegate_reads_only_that_plugin() {
        let owner = pk(1);
        let custody = pk(5);
        let with = asset_bytes(owner, Some(false), Some(custody));
        assert_eq!(has_transfer_delegate_bytes(&with, &custody).unwrap(), true);
        assert_eq!(has_transfer_delegate_bytes(&with, &pk(6)).unwrap(), false);
        assert_eq!(
            transfer_delegate_authority_is_owner_bytes(&with).unwrap(),
            false
        );
    }
}
