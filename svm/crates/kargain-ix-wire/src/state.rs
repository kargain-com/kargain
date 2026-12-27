//! Account-state layout census.
//!
//! Authority: Rust `BorshSerialize` of program account structs.
//! Committed artifact: `state.manifest.json`. Goldens are never produced by
//! the TypeScript decoder.
//!
//! Layout kinds (length fields are never a rent SPACE unless they happen to
//! equal a program `SPACE` constant):
//! - Fixed-padded (`PassportState`, `StakeAccount`): `golden_byte_length` is
//!   the padded golden (`SPACE`); `modelled_byte_length` is the borsh payload.
//! - Exact (`ChallengeAccount`, `EncumbranceAnswer`, `PassportBinding`,
//!   `CommerceConfig`, `AscendingConfig`, `ConsignmentRecord`, `MandateRecord`,
//!   `RecallRecord`, `AuctionTermsRecord`, `HoldRecord`): both lengths == Borsh
//!   payload == program SPACE; no pad.
//! - Variable sample (`PassportConfig`): no program SPACE — `golden_byte_length`
//!   is this sample's full Borsh length; modelled walks next_token_id +
//!   encumbrance_sources + bump (fully modelled).

use kargain_bonded_challenge::{ChallengeAccount, CHALLENGE_ACCOUNT_DISCRIMINATOR};
use kargain_consignment_base::{
    CommerceConfig, Compensation, CompensationForm, ConsignmentRecord, Denomination,
    DenominationKind, MandateRecord, PassportBinding, Phase, RecallRecord,
    CONFIG_DISCRIMINATOR, CONSIGNMENT_DISCRIMINATOR, MANDATE_DISCRIMINATOR,
    PASSPORT_BINDING_DISCRIMINATOR, RECALL_DISCRIMINATOR,
};
use kargain_encumbrance::{
    EncumbranceAnswer, ENCUMBRANCE_ANSWER_DISCRIMINATOR,
};
use kar_ascending::ix::{
    AscendingConfig, AuctionTermsRecord, HoldRecord, ASC_CONFIG_DISC, AUCTION_DISC, HOLD_DISC,
};
use kar_passport::state::{
    EncumbranceSourceEntry, PassportConfig, PassportState, Status,
    PASSPORT_CONFIG_DISCRIMINATOR, PASSPORT_STATE_DISCRIMINATOR, PASSPORT_STATE_SPACE,
};
use kar_pro_staking::state::{
    StakeAccount, StakingConfig, STAKE_ACCOUNT_SPACE, STAKE_DISCRIMINATOR,
    STAKING_CONFIG_DISCRIMINATOR,
};
use kar_pro_pass::state::{
    PassConfig, PassMeta, PASS_CONFIG_DISCRIMINATOR, PASS_META_DISCRIMINATOR,
};
use kar_gateway::config::{GatewayConfig, GATEWAY_CONFIG_DISCRIMINATOR};
use kar_gateway::peer::{PeerConfig, PEER_CONFIG_DISCRIMINATOR};
use kar_fixed_price::ix::{
    PaymentTokenRecord as FpPaymentTokenRecord, SettlementNoteRecord, NOTE_DISC,
    PAYMENT_TOKEN_DISC as FP_PAYMENT_TOKEN_DISC,
};
use kar_ascending::ix::{PaymentTokenRecord as AscPaymentTokenRecord, PAYMENT_TOKEN_DISC as ASC_PAYMENT_TOKEN_DISC};
use kar_passport::state::{PassportRecord, PASSPORT_RECORD_DISCRIMINATOR};
use kargain_claimable_payouts::{ClaimAccount, CLAIM_ACCOUNT_DISCRIMINATOR};
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::{
    field_bool, field_fixed, field_remainder_unmodelled, field_string, field_u128, field_u16,
    field_u32, field_u64, field_u8, field_vec_encumbrance_source, hex_of, FieldDecl,
};

pub const STATE_MANIFEST_REL_PATH: &str = "state.manifest.json";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateFieldDecl {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub len: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateLayoutEntry {
    pub id: String,
    pub program: String,
    /// Always `golden_hex.len() / 2`. Not a rent SPACE unless it equals a
    /// program `SPACE` constant (PassportConfig has none).
    pub golden_byte_length: usize,
    pub discriminator_hex: String,
    pub fields: Vec<StateFieldDecl>,
    pub sample: Map<String, Value>,
    /// Account bytes as hex (padded for fixed layouts; exact for Challenge /
    /// EncumbranceAnswer / PassportBinding; full Borsh sample for PassportConfig).
    pub golden_hex: String,
    /// Decoder cursor stop (borsh payload before pad, or modelled prefix).
    pub modelled_byte_length: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct StateManifest {
    pub version: u32,
    pub layouts: Vec<StateLayoutEntry>,
}

fn wrap_field(f: FieldDecl) -> StateFieldDecl {
    StateFieldDecl {
        name: f.name,
        ty: f.ty,
        len: f.len,
    }
}

/// Refuse layouts that place anything after `remainder_unmodelled`, or that
/// use the marker mid-list / more than once.
fn assert_remainder_marker_is_terminal(fields: &[StateFieldDecl], layout_id: &str) {
    let mut seen = false;
    for (i, f) in fields.iter().enumerate() {
        if f.ty == "remainder_unmodelled" {
            assert!(
                !seen,
                "{layout_id}: remainder_unmodelled must appear at most once"
            );
            seen = true;
            assert_eq!(
                i,
                fields.len() - 1,
                "{layout_id}: remainder_unmodelled must be last (got field after it)"
            );
        }
    }
}

fn passport_state_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("token_id", 32)),
        // Status: borsh(use_discriminant = true) + repr(u8) → single u8 ordinal
        wrap_field(field_u8("status")),
        wrap_field(field_fixed("verifier", 32)),
        wrap_field(field_u64("verified_at")),
        wrap_field(field_bool("custody_locked")),
        wrap_field(field_bool("burned")),
        wrap_field(field_u32("record_count")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_passport_state() -> (PassportState, Map<String, Value>) {
    // Deterministic sample — not a live account. token_id = 0x22…, verifier = 0x33…
    let token_id = [0x22u8; 32];
    let verifier = [0x33u8; 32];
    let state = PassportState {
        discriminator: PASSPORT_STATE_DISCRIMINATOR,
        token_id,
        status: Status::Verified,
        verifier,
        verified_at: 1_700_000_000,
        custody_locked: false,
        burned: false,
        record_count: 7,
        bump: 255,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&PASSPORT_STATE_DISCRIMINATOR)),
    );
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("status".into(), json!(1u8)); // Verified
    sample.insert("verifier".into(), json!(hex_of(&verifier)));
    sample.insert("verified_at".into(), json!("1700000000"));
    sample.insert("custody_locked".into(), json!(false));
    sample.insert("burned".into(), json!(false));
    sample.insert("record_count".into(), json!(7u32));
    sample.insert("bump".into(), json!(255u8));
    (state, sample)
}

fn passport_state_layout() -> StateLayoutEntry {
    let (state, sample) = sample_passport_state();
    let payload = borsh::to_vec(&state).expect("borsh serialize PassportState");
    let payload_len = payload.len();
    assert!(
        payload_len < PASSPORT_STATE_SPACE,
        "PassportState borsh payload must be shorter than PASSPORT_STATE_SPACE (padding is load-bearing)"
    );
    let mut account = vec![0u8; PASSPORT_STATE_SPACE];
    account[..payload_len].copy_from_slice(&payload);
    StateLayoutEntry {
        id: "kar-passport/PassportState".into(),
        program: "kar-passport".into(),
        golden_byte_length: PASSPORT_STATE_SPACE,
        discriminator_hex: hex_of(&PASSPORT_STATE_DISCRIMINATOR),
        fields: passport_state_fields(),
        sample,
        golden_hex: hex_of(&account),
        modelled_byte_length: payload_len,
    }
}

fn stake_account_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("wallet", 32)),
        wrap_field(field_u64("amount")),
        wrap_field(field_u64("staked_at")),
        wrap_field(field_bool("active")),
        wrap_field(field_u64("unlock_at")),
        wrap_field(field_u64("verification_fee")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_stake_account() -> (StakeAccount, Map<String, Value>) {
    // Deterministic sample — not a live account. wallet = 0x44…
    let wallet = [0x44u8; 32];
    let stake = StakeAccount {
        discriminator: STAKE_DISCRIMINATOR,
        wallet,
        amount: 500_000_000,
        staked_at: 1_700_000_000,
        active: true,
        unlock_at: 0,
        verification_fee: 1_000_000,
        bump: 254,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&STAKE_DISCRIMINATOR)),
    );
    sample.insert("wallet".into(), json!(hex_of(&wallet)));
    sample.insert("amount".into(), json!("500000000"));
    sample.insert("staked_at".into(), json!("1700000000"));
    sample.insert("active".into(), json!(true));
    sample.insert("unlock_at".into(), json!("0"));
    sample.insert("verification_fee".into(), json!("1000000"));
    sample.insert("bump".into(), json!(254u8));
    (stake, sample)
}

fn stake_account_layout() -> StateLayoutEntry {
    let (stake, sample) = sample_stake_account();
    let payload = borsh::to_vec(&stake).expect("borsh serialize StakeAccount");
    let payload_len = payload.len();
    assert!(
        payload_len < STAKE_ACCOUNT_SPACE,
        "StakeAccount borsh payload must be shorter than STAKE_ACCOUNT_SPACE (padding is load-bearing)"
    );
    let mut account = vec![0u8; STAKE_ACCOUNT_SPACE];
    account[..payload_len].copy_from_slice(&payload);
    StateLayoutEntry {
        id: "kar-pro-staking/StakeAccount".into(),
        program: "kar-pro-staking".into(),
        golden_byte_length: STAKE_ACCOUNT_SPACE,
        discriminator_hex: hex_of(&STAKE_DISCRIMINATOR),
        fields: stake_account_fields(),
        sample,
        golden_hex: hex_of(&account),
        modelled_byte_length: payload_len,
    }
}

fn challenge_account_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("subject_id", 32)),
        wrap_field(field_u64("opened_at")),
        wrap_field(field_u64("window_duration")),
        wrap_field(field_fixed("challenger", 32)),
        wrap_field(field_u64("bond_amount")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_challenge_account() -> (ChallengeAccount, Map<String, Value>) {
    // Deterministic sample — subject_id = 0x55…, challenger = 0x66…
    let subject_id = [0x55u8; 32];
    let challenger = [0x66u8; 32];
    let account = ChallengeAccount {
        discriminator: CHALLENGE_ACCOUNT_DISCRIMINATOR,
        subject_id,
        opened_at: 1_700_000_000,
        window_duration: 1_209_600,
        challenger,
        bond_amount: 10_000_000,
        bump: 253,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&CHALLENGE_ACCOUNT_DISCRIMINATOR)),
    );
    sample.insert("subject_id".into(), json!(hex_of(&subject_id)));
    sample.insert("opened_at".into(), json!("1700000000"));
    sample.insert("window_duration".into(), json!("1209600"));
    sample.insert("challenger".into(), json!(hex_of(&challenger)));
    sample.insert("bond_amount".into(), json!("10000000"));
    sample.insert("bump".into(), json!(253u8));
    (account, sample)
}

fn challenge_account_layout() -> StateLayoutEntry {
    let (account, sample) = sample_challenge_account();
    let payload = borsh::to_vec(&account).expect("borsh serialize ChallengeAccount");
    let payload_len = payload.len();
    assert_eq!(
        payload_len,
        ChallengeAccount::SPACE,
        "ChallengeAccount borsh payload must equal SPACE (no padding)"
    );
    assert_eq!(payload_len, 97);
    StateLayoutEntry {
        id: "kargain-bonded-challenge/ChallengeAccount".into(),
        program: "kar-passport".into(),
        golden_byte_length: ChallengeAccount::SPACE,
        discriminator_hex: hex_of(&CHALLENGE_ACCOUNT_DISCRIMINATOR),
        fields: challenge_account_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: payload_len,
    }
}

/// Fully modelled PassportConfig — next_token_id + encumbrance_sources + bump.
fn passport_config_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("authority", 32)),
        wrap_field(field_u128("namespace")),
        wrap_field(field_u32("local_eid")),
        wrap_field(field_fixed("endpoint_program", 32)),
        wrap_field(field_u64("dispute_deposit")),
        wrap_field(field_fixed("staking_program", 32)),
        wrap_field(field_fixed("bridge_gateway", 32)),
        wrap_field(field_fixed("forfeit_recipient", 32)),
        wrap_field(field_fixed("next_token_id", 32)),
        wrap_field(field_vec_encumbrance_source("encumbrance_sources")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_passport_config() -> (PassportConfig, Map<String, Value>) {
    // Deterministic sample with a **populated** encumbrance_sources so a
    // decoder that wrongly skips the vec cannot pass an empty-vec golden.
    let authority = [0x11u8; 32];
    let endpoint_program = [0x22u8; 32];
    let staking_program = [0x33u8; 32];
    let bridge_gateway = [0x44u8; 32];
    let forfeit_recipient = [0x55u8; 32];
    let next_token_id = [0x66u8; 32];
    let source_program = [0x77u8; 32];
    let config = PassportConfig {
        discriminator: PASSPORT_CONFIG_DISCRIMINATOR,
        authority,
        namespace: 2_000_040_168u128,
        local_eid: 40168,
        endpoint_program,
        dispute_deposit: 10_000_000,
        staking_program,
        bridge_gateway,
        forfeit_recipient,
        next_token_id,
        encumbrance_sources: vec![EncumbranceSourceEntry {
            program_id: source_program,
            seed_prefix: b"ans".to_vec(),
        }],
        bump: 252,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&PASSPORT_CONFIG_DISCRIMINATOR)),
    );
    sample.insert("authority".into(), json!(hex_of(&authority)));
    sample.insert("namespace".into(), json!("2000040168"));
    sample.insert("local_eid".into(), json!(40168u32));
    sample.insert("endpoint_program".into(), json!(hex_of(&endpoint_program)));
    sample.insert("dispute_deposit".into(), json!("10000000"));
    sample.insert("staking_program".into(), json!(hex_of(&staking_program)));
    sample.insert("bridge_gateway".into(), json!(hex_of(&bridge_gateway)));
    sample.insert(
        "forfeit_recipient".into(),
        json!(hex_of(&forfeit_recipient)),
    );
    sample.insert("next_token_id".into(), json!(hex_of(&next_token_id)));
    sample.insert(
        "encumbrance_sources".into(),
        json!([{
            "program_id": hex_of(&source_program),
            "seed_prefix": "ans",
        }]),
    );
    sample.insert("bump".into(), json!(252u8));
    (config, sample)
}

fn passport_config_layout() -> StateLayoutEntry {
    let (config, sample) = sample_passport_config();
    let payload = borsh::to_vec(&config).expect("borsh serialize PassportConfig");
    let golden_byte_length = payload.len();
    // No PASSPORT_CONFIG_SPACE — golden_byte_length is this sample only.
    StateLayoutEntry {
        id: "kar-passport/PassportConfig".into(),
        program: "kar-passport".into(),
        golden_byte_length,
        discriminator_hex: hex_of(&PASSPORT_CONFIG_DISCRIMINATOR),
        fields: passport_config_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: golden_byte_length,
    }
}

fn commerce_config_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("authority", 32)),
        wrap_field(field_fixed("platform_recipient", 32)),
        wrap_field(field_u16("platform_fee_bps")),
        wrap_field(field_fixed("guardian", 32)),
        wrap_field(field_bool("paused")),
        wrap_field(field_bool("self_encumbrance_registered_retired")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_commerce_config() -> (CommerceConfig, Map<String, Value>) {
    let authority = [0xa1u8; 32];
    let platform_recipient = [0xa2u8; 32];
    let guardian = [0xa3u8; 32];
    let cfg = CommerceConfig {
        discriminator: CONFIG_DISCRIMINATOR,
        authority,
        platform_recipient,
        platform_fee_bps: 10,
        guardian,
        paused: false,
        self_encumbrance_registered_retired: true,
        bump: 250,
    };
    let mut sample = Map::new();
    sample.insert("discriminator".into(), json!(hex_of(&CONFIG_DISCRIMINATOR)));
    sample.insert("authority".into(), json!(hex_of(&authority)));
    sample.insert(
        "platform_recipient".into(),
        json!(hex_of(&platform_recipient)),
    );
    sample.insert("platform_fee_bps".into(), json!(10u16));
    sample.insert("guardian".into(), json!(hex_of(&guardian)));
    sample.insert("paused".into(), json!(false));
    sample.insert("self_encumbrance_registered_retired".into(), json!(true));
    sample.insert("bump".into(), json!(250u8));
    (cfg, sample)
}

fn commerce_config_layout() -> StateLayoutEntry {
    let (cfg, sample) = sample_commerce_config();
    let payload = borsh::to_vec(&cfg).expect("borsh serialize CommerceConfig");
    assert_eq!(
        payload.len(),
        CommerceConfig::SPACE,
        "CommerceConfig borsh payload must equal SPACE (no padding)"
    );
    StateLayoutEntry {
        id: "kargain-consignment-base/CommerceConfig".into(),
        program: "kargain-consignment-base".into(),
        golden_byte_length: CommerceConfig::SPACE,
        discriminator_hex: hex_of(&CONFIG_DISCRIMINATOR),
        fields: commerce_config_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: CommerceConfig::SPACE,
    }
}

fn ascending_config_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("authority", 32)),
        wrap_field(field_fixed("platform_recipient", 32)),
        wrap_field(field_u16("platform_fee_bps")),
        wrap_field(field_fixed("guardian", 32)),
        wrap_field(field_bool("paused")),
        wrap_field(field_bool("self_encumbrance_registered_retired")),
        wrap_field(field_fixed("staking_program", 32)),
        wrap_field(field_fixed("forfeit_recipient", 32)),
        wrap_field(field_u64("challenge_bond")),
        wrap_field(field_u64("challenge_window")),
        wrap_field(field_bool("challenge_configured")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_ascending_config() -> (AscendingConfig, Map<String, Value>) {
    let authority = [0xb1u8; 32];
    let platform_recipient = [0xb2u8; 32];
    let guardian = [0xb3u8; 32];
    let staking_program = [0xb4u8; 32];
    let forfeit_recipient = [0xb5u8; 32];
    let cfg = AscendingConfig {
        discriminator: ASC_CONFIG_DISC,
        authority,
        platform_recipient,
        platform_fee_bps: 10,
        guardian,
        paused: false,
        self_encumbrance_registered_retired: true,
        staking_program,
        forfeit_recipient,
        challenge_bond: 1_000_000,
        challenge_window: 1_209_600,
        challenge_configured: true,
        bump: 249,
    };
    let mut sample = Map::new();
    sample.insert("discriminator".into(), json!(hex_of(&ASC_CONFIG_DISC)));
    sample.insert("authority".into(), json!(hex_of(&authority)));
    sample.insert(
        "platform_recipient".into(),
        json!(hex_of(&platform_recipient)),
    );
    sample.insert("platform_fee_bps".into(), json!(10u16));
    sample.insert("guardian".into(), json!(hex_of(&guardian)));
    sample.insert("paused".into(), json!(false));
    sample.insert("self_encumbrance_registered_retired".into(), json!(true));
    sample.insert("staking_program".into(), json!(hex_of(&staking_program)));
    sample.insert(
        "forfeit_recipient".into(),
        json!(hex_of(&forfeit_recipient)),
    );
    sample.insert("challenge_bond".into(), json!("1000000"));
    sample.insert("challenge_window".into(), json!("1209600"));
    sample.insert("challenge_configured".into(), json!(true));
    sample.insert("bump".into(), json!(249u8));
    (cfg, sample)
}

fn ascending_config_layout() -> StateLayoutEntry {
    let (cfg, sample) = sample_ascending_config();
    let payload = borsh::to_vec(&cfg).expect("borsh serialize AscendingConfig");
    assert_eq!(
        payload.len(),
        AscendingConfig::SPACE,
        "AscendingConfig borsh payload must equal SPACE (no padding)"
    );
    StateLayoutEntry {
        id: "kar-ascending/AscendingConfig".into(),
        program: "kar-ascending".into(),
        golden_byte_length: AscendingConfig::SPACE,
        discriminator_hex: hex_of(&ASC_CONFIG_DISC),
        fields: ascending_config_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: AscendingConfig::SPACE,
    }
}

fn encumbrance_answer_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("token_id", 32)),
        wrap_field(field_u8("intent")),
        wrap_field(field_bool("allowed")),
        wrap_field(field_fixed("funder", 32)),
    ]
}

fn sample_encumbrance_answer() -> (EncumbranceAnswer, Map<String, Value>) {
    // Deterministic sample — create-time law: allowed=false. token_id = 0xaa…, funder = 0x88…
    let token_id = [0xaau8; 32];
    let funder = [0x88u8; 32];
    let answer = EncumbranceAnswer {
        discriminator: ENCUMBRANCE_ANSWER_DISCRIMINATOR,
        token_id,
        intent: 0,
        allowed: false,
        funder,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&ENCUMBRANCE_ANSWER_DISCRIMINATOR)),
    );
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("intent".into(), json!(0u8));
    sample.insert("allowed".into(), json!(false));
    sample.insert("funder".into(), json!(hex_of(&funder)));
    (answer, sample)
}

fn encumbrance_answer_layout() -> StateLayoutEntry {
    let (answer, sample) = sample_encumbrance_answer();
    let payload = borsh::to_vec(&answer).expect("borsh serialize EncumbranceAnswer");
    assert_eq!(
        payload.len(),
        EncumbranceAnswer::SPACE,
        "EncumbranceAnswer borsh payload must equal SPACE (no padding)"
    );
    assert_eq!(payload.len(), 74);
    StateLayoutEntry {
        id: "kargain-encumbrance/EncumbranceAnswer".into(),
        program: "kargain-encumbrance".into(),
        golden_byte_length: EncumbranceAnswer::SPACE,
        discriminator_hex: hex_of(&ENCUMBRANCE_ANSWER_DISCRIMINATOR),
        fields: encumbrance_answer_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: EncumbranceAnswer::SPACE,
    }
}

fn passport_binding_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("passport_program", 32)),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_passport_binding() -> (PassportBinding, Map<String, Value>) {
    // Deterministic sample — passport_program = 0x99…
    let passport_program = [0x99u8; 32];
    let binding = PassportBinding {
        discriminator: PASSPORT_BINDING_DISCRIMINATOR,
        passport_program,
        bump: 255,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&PASSPORT_BINDING_DISCRIMINATOR)),
    );
    sample.insert(
        "passport_program".into(),
        json!(hex_of(&passport_program)),
    );
    sample.insert("bump".into(), json!(255u8));
    (binding, sample)
}

fn passport_binding_layout() -> StateLayoutEntry {
    let (binding, sample) = sample_passport_binding();
    let payload = borsh::to_vec(&binding).expect("borsh serialize PassportBinding");
    assert_eq!(
        payload.len(),
        PassportBinding::SPACE,
        "PassportBinding borsh payload must equal SPACE (no padding)"
    );
    assert_eq!(payload.len(), 41);
    StateLayoutEntry {
        id: "kargain-consignment-base/PassportBinding".into(),
        program: "kargain-consignment-base".into(),
        golden_byte_length: PassportBinding::SPACE,
        discriminator_hex: hex_of(&PASSPORT_BINDING_DISCRIMINATOR),
        fields: passport_binding_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: PassportBinding::SPACE,
    }
}

fn consignment_record_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("token_id", 32)),
        wrap_field(field_fixed("seller", 32)),
        wrap_field(field_fixed("agent", 32)),
        wrap_field(field_fixed("asset", 32)),
        wrap_field(field_u8("kind")),
        wrap_field(field_fixed("currency_code", 32)),
        wrap_field(field_u64("floor")),
        wrap_field(field_u8("form")),
        wrap_field(field_u16("commission_bps")),
        wrap_field(field_u16("platform_fee_bps")),
        wrap_field(field_u64("price")),
        wrap_field(field_u64("opened_at")),
        wrap_field(field_u8("phase")),
        wrap_field(field_bool("committed_not_offered")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_consignment_record() -> (ConsignmentRecord, Map<String, Value>) {
    let token_id = [0xb1u8; 32];
    let seller = [0xb2u8; 32];
    let agent = [0xb3u8; 32];
    let asset = [0xb4u8; 32];
    let currency_code = [0xb5u8; 32];
    let rec = ConsignmentRecord {
        discriminator: CONSIGNMENT_DISCRIMINATOR,
        token_id,
        seller,
        agent,
        asset,
        denomination: Denomination {
            kind: DenominationKind::Asset as u8,
            currency_code,
        },
        floor: 1_000_000,
        compensation: Compensation {
            form: CompensationForm::Margin as u8,
            commission_bps: 0,
        },
        platform_fee_bps: 10,
        price: 1_000_000,
        opened_at: 1_700_000_000,
        phase: Phase::Offered as u8,
        committed_not_offered: false,
        bump: 251,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&CONSIGNMENT_DISCRIMINATOR)),
    );
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("seller".into(), json!(hex_of(&seller)));
    sample.insert("agent".into(), json!(hex_of(&agent)));
    sample.insert("asset".into(), json!(hex_of(&asset)));
    sample.insert("kind".into(), json!(DenominationKind::Asset as u8));
    sample.insert("currency_code".into(), json!(hex_of(&currency_code)));
    sample.insert("floor".into(), json!(1_000_000u64));
    sample.insert("form".into(), json!(CompensationForm::Margin as u8));
    sample.insert("commission_bps".into(), json!(0u16));
    sample.insert("platform_fee_bps".into(), json!(10u16));
    sample.insert("price".into(), json!(1_000_000u64));
    sample.insert("opened_at".into(), json!(1_700_000_000u64));
    sample.insert("phase".into(), json!(Phase::Offered as u8));
    sample.insert("committed_not_offered".into(), json!(false));
    sample.insert("bump".into(), json!(251u8));
    (rec, sample)
}

fn consignment_record_layout() -> StateLayoutEntry {
    let (rec, sample) = sample_consignment_record();
    let payload = borsh::to_vec(&rec).expect("borsh serialize ConsignmentRecord");
    assert_eq!(
        payload.len(),
        ConsignmentRecord::SPACE,
        "ConsignmentRecord borsh payload must equal SPACE (no padding)"
    );
    assert_eq!(payload.len(), 201);
    StateLayoutEntry {
        id: "kargain-consignment-base/ConsignmentRecord".into(),
        program: "kargain-consignment-base".into(),
        golden_byte_length: ConsignmentRecord::SPACE,
        discriminator_hex: hex_of(&CONSIGNMENT_DISCRIMINATOR),
        fields: consignment_record_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: ConsignmentRecord::SPACE,
    }
}

fn mandate_record_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("token_id", 32)),
        wrap_field(field_fixed("agent", 32)),
        wrap_field(field_u64("expiry")),
        wrap_field(field_fixed("asset", 32)),
        wrap_field(field_u8("kind")),
        wrap_field(field_fixed("currency_code", 32)),
        wrap_field(field_u64("floor")),
        wrap_field(field_u8("form")),
        wrap_field(field_u16("commission_bps")),
        wrap_field(field_bool("active")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_mandate_record() -> (MandateRecord, Map<String, Value>) {
    let token_id = [0xc1u8; 32];
    let agent = [0xc2u8; 32];
    let asset = [0xc3u8; 32];
    let currency_code = [0xc4u8; 32];
    let rec = MandateRecord {
        discriminator: MANDATE_DISCRIMINATOR,
        token_id,
        agent,
        expiry: 1_800_000_000,
        asset,
        denomination: Denomination {
            kind: DenominationKind::Fiat as u8,
            currency_code,
        },
        floor: 500_000,
        compensation: Compensation {
            form: CompensationForm::Commission as u8,
            commission_bps: 250,
        },
        active: true,
        bump: 252,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&MANDATE_DISCRIMINATOR)),
    );
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("agent".into(), json!(hex_of(&agent)));
    sample.insert("expiry".into(), json!(1_800_000_000u64));
    sample.insert("asset".into(), json!(hex_of(&asset)));
    sample.insert("kind".into(), json!(DenominationKind::Fiat as u8));
    sample.insert("currency_code".into(), json!(hex_of(&currency_code)));
    sample.insert("floor".into(), json!(500_000u64));
    sample.insert("form".into(), json!(CompensationForm::Commission as u8));
    sample.insert("commission_bps".into(), json!(250u16));
    sample.insert("active".into(), json!(true));
    sample.insert("bump".into(), json!(252u8));
    (rec, sample)
}

fn mandate_record_layout() -> StateLayoutEntry {
    let (rec, sample) = sample_mandate_record();
    let payload = borsh::to_vec(&rec).expect("borsh serialize MandateRecord");
    assert_eq!(
        payload.len(),
        MandateRecord::SPACE,
        "MandateRecord borsh payload must equal SPACE (no padding)"
    );
    assert_eq!(payload.len(), 158);
    StateLayoutEntry {
        id: "kargain-consignment-base/MandateRecord".into(),
        program: "kargain-consignment-base".into(),
        golden_byte_length: MandateRecord::SPACE,
        discriminator_hex: hex_of(&MANDATE_DISCRIMINATOR),
        fields: mandate_record_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: MandateRecord::SPACE,
    }
}

fn recall_record_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("token_id", 32)),
        wrap_field(field_u64("requested_at")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_recall_record() -> (RecallRecord, Map<String, Value>) {
    let token_id = [0xd1u8; 32];
    let rec = RecallRecord {
        discriminator: RECALL_DISCRIMINATOR,
        token_id,
        requested_at: 1_750_000_000,
        bump: 253,
    };
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&RECALL_DISCRIMINATOR)),
    );
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("requested_at".into(), json!(1_750_000_000u64));
    sample.insert("bump".into(), json!(253u8));
    (rec, sample)
}

fn recall_record_layout() -> StateLayoutEntry {
    let (rec, sample) = sample_recall_record();
    let payload = borsh::to_vec(&rec).expect("borsh serialize RecallRecord");
    assert_eq!(
        payload.len(),
        RecallRecord::SPACE,
        "RecallRecord borsh payload must equal SPACE (no padding)"
    );
    assert_eq!(payload.len(), 49);
    StateLayoutEntry {
        id: "kargain-consignment-base/RecallRecord".into(),
        program: "kargain-consignment-base".into(),
        golden_byte_length: RecallRecord::SPACE,
        discriminator_hex: hex_of(&RECALL_DISCRIMINATOR),
        fields: recall_record_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: RecallRecord::SPACE,
    }
}

fn auction_terms_record_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("token_id", 32)),
        wrap_field(field_u64("duration")),
        wrap_field(field_u64("ends_at")),
        wrap_field(field_u64("extension_window")),
        wrap_field(field_u64("protection_window")),
        wrap_field(field_u64("abandonment_window")),
        wrap_field(field_u16("min_increment_bps")),
        wrap_field(field_fixed("highest_bidder", 32)),
        wrap_field(field_u64("highest_bid")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_auction_terms_record() -> (AuctionTermsRecord, Map<String, Value>) {
    let token_id = [0xe1u8; 32];
    let highest_bidder = [0xe2u8; 32];
    let rec = AuctionTermsRecord {
        discriminator: AUCTION_DISC,
        token_id,
        duration: 86_400,
        ends_at: 1_760_000_000,
        extension_window: 600,
        protection_window: 14 * 86_400,
        abandonment_window: 7 * 86_400,
        min_increment_bps: 100,
        highest_bidder,
        highest_bid: 2_000_000,
        bump: 254,
    };
    let mut sample = Map::new();
    sample.insert("discriminator".into(), json!(hex_of(&AUCTION_DISC)));
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("duration".into(), json!(86_400u64));
    sample.insert("ends_at".into(), json!(1_760_000_000u64));
    sample.insert("extension_window".into(), json!(600u64));
    sample.insert("protection_window".into(), json!((14 * 86_400) as u64));
    sample.insert("abandonment_window".into(), json!((7 * 86_400) as u64));
    sample.insert("min_increment_bps".into(), json!(100u16));
    sample.insert("highest_bidder".into(), json!(hex_of(&highest_bidder)));
    sample.insert("highest_bid".into(), json!(2_000_000u64));
    sample.insert("bump".into(), json!(254u8));
    (rec, sample)
}

fn auction_terms_record_layout() -> StateLayoutEntry {
    let (rec, sample) = sample_auction_terms_record();
    let payload = borsh::to_vec(&rec).expect("borsh serialize AuctionTermsRecord");
    assert_eq!(
        payload.len(),
        AuctionTermsRecord::SPACE,
        "AuctionTermsRecord borsh payload must equal SPACE (no padding)"
    );
    assert_eq!(payload.len(), 123);
    StateLayoutEntry {
        id: "kar-ascending/AuctionTermsRecord".into(),
        program: "kar-ascending".into(),
        golden_byte_length: AuctionTermsRecord::SPACE,
        discriminator_hex: hex_of(&AUCTION_DISC),
        fields: auction_terms_record_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: AuctionTermsRecord::SPACE,
    }
}

fn hold_record_fields() -> Vec<StateFieldDecl> {
    vec![
        wrap_field(field_fixed("discriminator", 8)),
        wrap_field(field_fixed("token_id", 32)),
        wrap_field(field_fixed("buyer", 32)),
        wrap_field(field_u64("gross")),
        wrap_field(field_u64("protection_ends_at")),
        wrap_field(field_u64("frozen_remaining")),
        wrap_field(field_bool("reversal_pending")),
        wrap_field(field_u64("abandonment_deadline")),
        wrap_field(field_u64("abandonment_window")),
        wrap_field(field_u8("bump")),
    ]
}

fn sample_hold_record() -> (HoldRecord, Map<String, Value>) {
    let token_id = [0xf1u8; 32];
    let buyer = [0xf2u8; 32];
    let rec = HoldRecord {
        discriminator: HOLD_DISC,
        token_id,
        buyer,
        gross: 2_000_000,
        protection_ends_at: 1_770_000_000,
        frozen_remaining: 1_500_000,
        reversal_pending: false,
        abandonment_deadline: 1_780_000_000,
        abandonment_window: 7 * 86_400,
        bump: 255,
    };
    let mut sample = Map::new();
    sample.insert("discriminator".into(), json!(hex_of(&HOLD_DISC)));
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("buyer".into(), json!(hex_of(&buyer)));
    sample.insert("gross".into(), json!(2_000_000u64));
    sample.insert("protection_ends_at".into(), json!(1_770_000_000u64));
    sample.insert("frozen_remaining".into(), json!(1_500_000u64));
    sample.insert("reversal_pending".into(), json!(false));
    sample.insert("abandonment_deadline".into(), json!(1_780_000_000u64));
    sample.insert("abandonment_window".into(), json!((7 * 86_400) as u64));
    sample.insert("bump".into(), json!(255u8));
    (rec, sample)
}

fn hold_record_layout() -> StateLayoutEntry {
    let (rec, sample) = sample_hold_record();
    let payload = borsh::to_vec(&rec).expect("borsh serialize HoldRecord");
    assert_eq!(
        payload.len(),
        HoldRecord::SPACE,
        "HoldRecord borsh payload must equal SPACE (no padding)"
    );
    assert_eq!(payload.len(), 114);
    StateLayoutEntry {
        id: "kar-ascending/HoldRecord".into(),
        program: "kar-ascending".into(),
        golden_byte_length: HoldRecord::SPACE,
        discriminator_hex: hex_of(&HOLD_DISC),
        fields: hold_record_fields(),
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: HoldRecord::SPACE,
    }
}

fn exact_layout(
    id: &str,
    program: &str,
    disc: &[u8],
    fields: Vec<StateFieldDecl>,
    sample: Map<String, Value>,
    payload: Vec<u8>,
) -> StateLayoutEntry {
    let len = payload.len();
    StateLayoutEntry {
        id: id.into(),
        program: program.into(),
        golden_byte_length: len,
        discriminator_hex: hex_of(disc),
        fields,
        sample,
        golden_hex: hex_of(&payload),
        modelled_byte_length: len,
    }
}

fn fp_payment_token_layout() -> StateLayoutEntry {
    let mint = [0xb1u8; 32];
    let rec = FpPaymentTokenRecord {
        discriminator: FP_PAYMENT_TOKEN_DISC,
        mint,
        enabled: true,
        decimals: 6,
        bump: 254,
        price_program: [0u8; 32],
        feed_id: [0u8; 32],
        staleness_tolerance: 0,
        max_confidence_bps: 0,
    };
    let payload = borsh::to_vec(&rec).expect("borsh Fp PaymentTokenRecord");
    assert_eq!(payload.len(), FpPaymentTokenRecord::SPACE);
    let mut sample = Map::new();
    sample.insert("discriminator".into(), json!(hex_of(&FP_PAYMENT_TOKEN_DISC)));
    sample.insert("mint".into(), json!(hex_of(&mint)));
    sample.insert("enabled".into(), json!(true));
    sample.insert("decimals".into(), json!(6u8));
    sample.insert("bump".into(), json!(254u8));
    sample.insert("price_program".into(), json!(hex_of(&[0u8; 32])));
    sample.insert("feed_id".into(), json!(hex_of(&[0u8; 32])));
    sample.insert("staleness_tolerance".into(), json!(0u32));
    sample.insert("max_confidence_bps".into(), json!(0u32));
    exact_layout(
        "kar-fixed-price/PaymentTokenRecord",
        "kar-fixed-price",
        &FP_PAYMENT_TOKEN_DISC,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("mint", 32)),
            wrap_field(field_bool("enabled")),
            wrap_field(field_u8("decimals")),
            wrap_field(field_u8("bump")),
            wrap_field(field_fixed("price_program", 32)),
            wrap_field(field_fixed("feed_id", 32)),
            wrap_field(field_u32("staleness_tolerance")),
            wrap_field(field_u32("max_confidence_bps")),
        ],
        sample,
        payload,
    )
}

fn asc_payment_token_layout() -> StateLayoutEntry {
    let mint = [0xb2u8; 32];
    let rec = AscPaymentTokenRecord {
        discriminator: ASC_PAYMENT_TOKEN_DISC,
        mint,
        enabled: true,
        decimals: 6,
        bump: 253,
    };
    let payload = borsh::to_vec(&rec).expect("borsh Asc PaymentTokenRecord");
    assert_eq!(payload.len(), AscPaymentTokenRecord::SPACE);
    let mut sample = Map::new();
    sample.insert("discriminator".into(), json!(hex_of(&ASC_PAYMENT_TOKEN_DISC)));
    sample.insert("mint".into(), json!(hex_of(&mint)));
    sample.insert("enabled".into(), json!(true));
    sample.insert("decimals".into(), json!(6u8));
    sample.insert("bump".into(), json!(253u8));
    exact_layout(
        "kar-ascending/PaymentTokenRecord",
        "kar-ascending",
        &ASC_PAYMENT_TOKEN_DISC,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("mint", 32)),
            wrap_field(field_bool("enabled")),
            wrap_field(field_u8("decimals")),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

fn settlement_note_layout() -> StateLayoutEntry {
    let token_id = [0xb3u8; 32];
    let mut note = [0u8; 256];
    note[0] = b'n';
    let rec = SettlementNoteRecord {
        discriminator: NOTE_DISC,
        token_id,
        note_len: 1,
        note,
        bump: 252,
    };
    let payload = borsh::to_vec(&rec).expect("borsh SettlementNoteRecord");
    assert_eq!(payload.len(), SettlementNoteRecord::SPACE);
    let mut sample = Map::new();
    sample.insert("discriminator".into(), json!(hex_of(&NOTE_DISC)));
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("note_len".into(), json!(1u32));
    sample.insert("note".into(), json!(hex_of(&note)));
    sample.insert("bump".into(), json!(252u8));
    exact_layout(
        "kar-fixed-price/SettlementNoteRecord",
        "kar-fixed-price",
        &NOTE_DISC,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("token_id", 32)),
            wrap_field(field_u32("note_len")),
            wrap_field(field_fixed("note", 256)),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

fn claim_account_layout() -> StateLayoutEntry {
    let recipient = [0xb4u8; 32];
    let mint = [0xb5u8; 32];
    let rec = ClaimAccount {
        discriminator: CLAIM_ACCOUNT_DISCRIMINATOR,
        recipient,
        mint,
        amount: 1_000,
        bump: 251,
    };
    let payload = borsh::to_vec(&rec).expect("borsh ClaimAccount");
    assert_eq!(payload.len(), ClaimAccount::SPACE);
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&CLAIM_ACCOUNT_DISCRIMINATOR)),
    );
    sample.insert("recipient".into(), json!(hex_of(&recipient)));
    sample.insert("mint".into(), json!(hex_of(&mint)));
    sample.insert("amount".into(), json!("1000"));
    sample.insert("bump".into(), json!(251u8));
    exact_layout(
        "kargain-claimable-payouts/ClaimAccount",
        "kargain-claimable-payouts",
        &CLAIM_ACCOUNT_DISCRIMINATOR,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("recipient", 32)),
            wrap_field(field_fixed("mint", 32)),
            wrap_field(field_u64("amount")),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

fn passport_record_layout() -> StateLayoutEntry {
    let token_id = [0xb6u8; 32];
    let author = [0xb7u8; 32];
    let rec = PassportRecord {
        discriminator: PASSPORT_RECORD_DISCRIMINATOR,
        token_id,
        index: 0,
        timestamp: 1_700_000_000,
        author,
        record_type: "attestation".into(),
        description: "ok".into(),
        evidence_cid: "bafy".into(),
        bump: 250,
    };
    let payload = borsh::to_vec(&rec).expect("borsh PassportRecord");
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&PASSPORT_RECORD_DISCRIMINATOR)),
    );
    sample.insert("token_id".into(), json!(hex_of(&token_id)));
    sample.insert("index".into(), json!(0u32));
    sample.insert("timestamp".into(), json!("1700000000"));
    sample.insert("author".into(), json!(hex_of(&author)));
    sample.insert("record_type".into(), json!("attestation"));
    sample.insert("description".into(), json!("ok"));
    sample.insert("evidence_cid".into(), json!("bafy"));
    sample.insert("bump".into(), json!(250u8));
    exact_layout(
        "kar-passport/PassportRecord",
        "kar-passport",
        &PASSPORT_RECORD_DISCRIMINATOR,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("token_id", 32)),
            wrap_field(field_u32("index")),
            wrap_field(field_u64("timestamp")),
            wrap_field(field_fixed("author", 32)),
            wrap_field(field_string("record_type")),
            wrap_field(field_string("description")),
            wrap_field(field_string("evidence_cid")),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

fn gateway_config_layout() -> StateLayoutEntry {
    let authority = [0xb8u8; 32];
    let endpoint = [0xb9u8; 32];
    let passport = [0xbau8; 32];
    let rec = GatewayConfig {
        discriminator: GATEWAY_CONFIG_DISCRIMINATOR,
        authority,
        local_eid: 40168,
        endpoint_program: endpoint,
        passport_program: passport,
        namespace: 2_000_040_168,
        bump: 249,
        freeze_bump: 248,
    };
    let payload = borsh::to_vec(&rec).expect("borsh GatewayConfig");
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&GATEWAY_CONFIG_DISCRIMINATOR)),
    );
    sample.insert("authority".into(), json!(hex_of(&authority)));
    sample.insert("local_eid".into(), json!(40168u32));
    sample.insert("endpoint_program".into(), json!(hex_of(&endpoint)));
    sample.insert("passport_program".into(), json!(hex_of(&passport)));
    sample.insert("namespace".into(), json!("2000040168"));
    sample.insert("bump".into(), json!(249u8));
    sample.insert("freeze_bump".into(), json!(248u8));
    exact_layout(
        "kar-gateway/GatewayConfig",
        "kar-gateway",
        &GATEWAY_CONFIG_DISCRIMINATOR,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("authority", 32)),
            wrap_field(field_u32("local_eid")),
            wrap_field(field_fixed("endpoint_program", 32)),
            wrap_field(field_fixed("passport_program", 32)),
            wrap_field(field_u128("namespace")),
            wrap_field(field_u8("bump")),
            wrap_field(field_u8("freeze_bump")),
        ],
        sample,
        payload,
    )
}

fn peer_config_layout() -> StateLayoutEntry {
    let peer = [0xbbu8; 32];
    let rec = PeerConfig::new(peer, 247);
    let payload = borsh::to_vec(&rec).expect("borsh PeerConfig");
    assert_eq!(payload.len(), PeerConfig::SPACE);
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&PEER_CONFIG_DISCRIMINATOR)),
    );
    sample.insert("peer_address".into(), json!(hex_of(&peer)));
    sample.insert("bump".into(), json!(247u8));
    exact_layout(
        "kar-gateway/PeerConfig",
        "kar-gateway",
        &PEER_CONFIG_DISCRIMINATOR,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("peer_address", 32)),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

fn receive_types_layout() -> StateLayoutEntry {
    let store = [0xbcu8; 32];
    let alt = [0u8; 32];
    let mut payload = Vec::with_capacity(73);
    payload.extend_from_slice(b"lzrcvtyp");
    payload.extend_from_slice(&store);
    payload.extend_from_slice(&alt);
    payload.push(246);
    assert_eq!(payload.len(), 73);
    let mut sample = Map::new();
    sample.insert("discriminator".into(), json!(hex_of(b"lzrcvtyp")));
    sample.insert("store".into(), json!(hex_of(&store)));
    sample.insert("alt".into(), json!(hex_of(&alt)));
    sample.insert("bump".into(), json!(246u8));
    exact_layout(
        "kar-gateway/LzReceiveTypes",
        "kar-gateway",
        b"lzrcvtyp",
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("store", 32)),
            wrap_field(field_fixed("alt", 32)),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

fn staking_config_layout() -> StateLayoutEntry {
    let authority = [0xbdu8; 32];
    let pass = [0xbeu8; 32];
    let rec = StakingConfig {
        discriminator: STAKING_CONFIG_DISCRIMINATOR,
        authority,
        pass_program: pass,
        min_stake_lamports: 50_000_000,
        min_stake_floor_lamports: 50_000_000,
        unbonding_period_secs: 1_209_600,
        bump: 245,
    };
    let payload = borsh::to_vec(&rec).expect("borsh StakingConfig");
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&STAKING_CONFIG_DISCRIMINATOR)),
    );
    sample.insert("authority".into(), json!(hex_of(&authority)));
    sample.insert("pass_program".into(), json!(hex_of(&pass)));
    sample.insert("min_stake_lamports".into(), json!("50000000"));
    sample.insert("min_stake_floor_lamports".into(), json!("50000000"));
    sample.insert("unbonding_period_secs".into(), json!("1209600"));
    sample.insert("bump".into(), json!(245u8));
    exact_layout(
        "kar-pro-staking/StakingConfig",
        "kar-pro-staking",
        &STAKING_CONFIG_DISCRIMINATOR,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("authority", 32)),
            wrap_field(field_fixed("pass_program", 32)),
            wrap_field(field_u64("min_stake_lamports")),
            wrap_field(field_u64("min_stake_floor_lamports")),
            wrap_field(field_u64("unbonding_period_secs")),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

fn pass_config_layout() -> StateLayoutEntry {
    let authority = [0xbfu8; 32];
    let staking = [0xc0u8; 32];
    let rec = PassConfig {
        discriminator: PASS_CONFIG_DISCRIMINATOR,
        authority,
        staking_program: staking,
        bump: 244,
    };
    let payload = borsh::to_vec(&rec).expect("borsh PassConfig");
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&PASS_CONFIG_DISCRIMINATOR)),
    );
    sample.insert("authority".into(), json!(hex_of(&authority)));
    sample.insert("staking_program".into(), json!(hex_of(&staking)));
    sample.insert("bump".into(), json!(244u8));
    exact_layout(
        "kar-pro-pass/PassConfig",
        "kar-pro-pass",
        &PASS_CONFIG_DISCRIMINATOR,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("authority", 32)),
            wrap_field(field_fixed("staking_program", 32)),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

fn pass_meta_layout() -> StateLayoutEntry {
    let holder = [0xc1u8; 32];
    let rec = PassMeta {
        discriminator: PASS_META_DISCRIMINATOR,
        holder,
        category: 1,
        name: "n".into(),
        metadata_uri: "u".into(),
        issued_at: 1_700_000_000,
        bump: 243,
    };
    let payload = borsh::to_vec(&rec).expect("borsh PassMeta");
    let mut sample = Map::new();
    sample.insert(
        "discriminator".into(),
        json!(hex_of(&PASS_META_DISCRIMINATOR)),
    );
    sample.insert("holder".into(), json!(hex_of(&holder)));
    sample.insert("category".into(), json!(1u8));
    sample.insert("name".into(), json!("n"));
    sample.insert("metadata_uri".into(), json!("u"));
    sample.insert("issued_at".into(), json!("1700000000"));
    sample.insert("bump".into(), json!(243u8));
    exact_layout(
        "kar-pro-pass/PassMeta",
        "kar-pro-pass",
        &PASS_META_DISCRIMINATOR,
        vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_fixed("holder", 32)),
            wrap_field(field_u8("category")),
            wrap_field(field_string("name")),
            wrap_field(field_string("metadata_uri")),
            wrap_field(field_u64("issued_at")),
            wrap_field(field_u8("bump")),
        ],
        sample,
        payload,
    )
}

pub fn build_state_manifest() -> StateManifest {
    StateManifest {
        version: 1,
        layouts: vec![
            passport_state_layout(),
            stake_account_layout(),
            challenge_account_layout(),
            passport_config_layout(),
            encumbrance_answer_layout(),
            passport_binding_layout(),
            commerce_config_layout(),
            ascending_config_layout(),
            consignment_record_layout(),
            mandate_record_layout(),
            recall_record_layout(),
            auction_terms_record_layout(),
            hold_record_layout(),
            fp_payment_token_layout(),
            asc_payment_token_layout(),
            settlement_note_layout(),
            claim_account_layout(),
            passport_record_layout(),
            gateway_config_layout(),
            peer_config_layout(),
            receive_types_layout(),
            staking_config_layout(),
            pass_config_layout(),
            pass_meta_layout(),
        ],
    }
}

/// Product decode keeps the original thirteen layouts (ADR 0026 §d).
pub const PRODUCT_LAYOUT_COUNT: usize = 13;

pub fn build_product_state_manifest() -> StateManifest {
    let full = build_state_manifest();
    StateManifest {
        version: full.version,
        layouts: full.layouts.into_iter().take(PRODUCT_LAYOUT_COUNT).collect(),
    }
}

pub fn product_state_manifest_json_pretty() -> String {
    let mut text = serde_json::to_string_pretty(&build_product_state_manifest())
        .expect("serialize product state manifest");
    if !text.ends_with('\n') {
        text.push_str("\n");
    }
    text
}

pub const PRODUCT_STATE_MANIFEST_REL_PATH: &str = "state.product.manifest.json";

pub fn committed_product_state_manifest_path() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(PRODUCT_STATE_MANIFEST_REL_PATH)
}

pub fn state_manifest_json_pretty() -> String {
    let mut text =
        serde_json::to_string_pretty(&build_state_manifest()).expect("serialize state manifest");
    if !text.ends_with('\n') {
        text.push_str("\n");
    }
    text
}

pub fn committed_state_manifest_path() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(STATE_MANIFEST_REL_PATH)
}

pub fn assert_committed_state_matches_regen() {
    let path = committed_state_manifest_path();
    let committed = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "state_manifest_drift: missing committed {} ({e})",
            path.display()
        )
    });
    let regenerated = state_manifest_json_pretty();
    if committed != regenerated {
        panic!(
            "state_manifest_drift: committed {} differs from Rust BorshSerialize regen (byte identity)",
            path.display()
        );
    }
    let product_path = committed_product_state_manifest_path();
    let product = std::fs::read_to_string(&product_path).unwrap_or_else(|e| {
        panic!(
            "state_product_manifest_drift: missing committed {} ({e})",
            product_path.display()
        )
    });
    let product_regen = product_state_manifest_json_pretty();
    if product != product_regen {
        panic!(
            "state_product_manifest_drift: committed {} differs from Rust BorshSerialize regen (byte identity)",
            product_path.display()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn committed_state_manifest_matches_regen() {
        assert_committed_state_matches_regen();
    }

    #[test]
    fn twenty_four_layouts_including_program_owned_records() {
        let m = build_state_manifest();
        assert_eq!(m.layouts.len(), 24);
        assert_eq!(build_product_state_manifest().layouts.len(), 13);
        for layout in &m.layouts {
            assert_eq!(
                layout.golden_byte_length,
                layout.golden_hex.len() / 2,
                "{} golden_byte_length must equal golden hex byte count",
                layout.id
            );
        }
        assert_eq!(m.layouts[0].id, "kar-passport/PassportState");
        assert_eq!(m.layouts[0].golden_byte_length, PASSPORT_STATE_SPACE);
        assert!(m.layouts[0].modelled_byte_length < PASSPORT_STATE_SPACE);
        assert_eq!(
            m.layouts[0].golden_hex.len(),
            PASSPORT_STATE_SPACE * 2,
            "golden is full padded hex"
        );
        assert_eq!(m.layouts[1].id, "kar-pro-staking/StakeAccount");
        assert_eq!(m.layouts[1].golden_byte_length, STAKE_ACCOUNT_SPACE);
        assert!(m.layouts[1].modelled_byte_length < STAKE_ACCOUNT_SPACE);

        assert_eq!(
            m.layouts[2].id,
            "kargain-bonded-challenge/ChallengeAccount"
        );
        assert_eq!(m.layouts[2].golden_byte_length, ChallengeAccount::SPACE);
        assert_eq!(m.layouts[2].modelled_byte_length, ChallengeAccount::SPACE);
        assert_eq!(
            m.layouts[2].golden_hex.len(),
            ChallengeAccount::SPACE * 2,
            "ChallengeAccount golden is exact SPACE (fully consumed)"
        );

        assert_eq!(m.layouts[3].id, "kar-passport/PassportConfig");
        assert!(
            m.layouts[3]
                .fields
                .iter()
                .any(|f| f.ty == "vec_encumbrance_source"),
            "PassportConfig must model encumbrance_sources"
        );
        assert!(
            m.layouts[3]
                .fields
                .last()
                .is_some_and(|f| f.name == "bump" && f.ty == "u8"),
            "PassportConfig must end with bump"
        );
        assert_eq!(
            m.layouts[3].golden_hex.len(),
            m.layouts[3].golden_byte_length * 2,
            "PassportConfig golden_byte_length is the variable sample golden length"
        );
        assert_eq!(
            m.layouts[3].modelled_byte_length,
            m.layouts[3].golden_byte_length,
            "PassportConfig is fully modelled (sample length)"
        );
        assert!(
            m.layouts[3]
                .fields
                .iter()
                .any(|f| f.name == "namespace" && f.ty == "u128"),
            "PassportConfig must declare namespace as u128"
        );

        assert_eq!(
            m.layouts[4].id,
            "kargain-encumbrance/EncumbranceAnswer"
        );
        assert_eq!(m.layouts[4].golden_byte_length, EncumbranceAnswer::SPACE);
        assert_eq!(m.layouts[4].modelled_byte_length, EncumbranceAnswer::SPACE);
        assert_eq!(m.layouts[4].golden_byte_length, 74);

        assert_eq!(
            m.layouts[5].id,
            "kargain-consignment-base/PassportBinding"
        );
        assert_eq!(m.layouts[5].golden_byte_length, PassportBinding::SPACE);
        assert_eq!(m.layouts[5].modelled_byte_length, PassportBinding::SPACE);
        assert_eq!(m.layouts[5].golden_byte_length, 41);

        assert_eq!(
            m.layouts[6].id,
            "kargain-consignment-base/CommerceConfig"
        );
        assert_eq!(m.layouts[6].golden_byte_length, CommerceConfig::SPACE);
        assert_eq!(m.layouts[6].modelled_byte_length, CommerceConfig::SPACE);

        assert_eq!(m.layouts[7].id, "kar-ascending/AscendingConfig");
        assert_eq!(m.layouts[7].golden_byte_length, AscendingConfig::SPACE);
        assert_eq!(m.layouts[7].modelled_byte_length, AscendingConfig::SPACE);

        assert_eq!(
            m.layouts[8].id,
            "kargain-consignment-base/ConsignmentRecord"
        );
        assert_eq!(m.layouts[8].golden_byte_length, ConsignmentRecord::SPACE);
        assert_eq!(m.layouts[8].modelled_byte_length, ConsignmentRecord::SPACE);
        assert_eq!(m.layouts[8].golden_byte_length, 201);

        assert_eq!(
            m.layouts[9].id,
            "kargain-consignment-base/MandateRecord"
        );
        assert_eq!(m.layouts[9].golden_byte_length, MandateRecord::SPACE);
        assert_eq!(m.layouts[9].modelled_byte_length, MandateRecord::SPACE);
        assert_eq!(m.layouts[9].golden_byte_length, 158);

        assert_eq!(
            m.layouts[10].id,
            "kargain-consignment-base/RecallRecord"
        );
        assert_eq!(m.layouts[10].golden_byte_length, RecallRecord::SPACE);
        assert_eq!(m.layouts[10].modelled_byte_length, RecallRecord::SPACE);
        assert_eq!(m.layouts[10].golden_byte_length, 49);

        assert_eq!(m.layouts[11].id, "kar-ascending/AuctionTermsRecord");
        assert_eq!(m.layouts[11].golden_byte_length, AuctionTermsRecord::SPACE);
        assert_eq!(
            m.layouts[11].modelled_byte_length,
            AuctionTermsRecord::SPACE
        );
        assert_eq!(m.layouts[11].golden_byte_length, 123);

        assert_eq!(m.layouts[12].id, "kar-ascending/HoldRecord");
        assert_eq!(m.layouts[12].golden_byte_length, HoldRecord::SPACE);
        assert_eq!(m.layouts[12].modelled_byte_length, HoldRecord::SPACE);
        assert_eq!(m.layouts[12].golden_byte_length, 114);
    }

    #[test]
    fn remainder_marker_after_field_is_refused() {
        let mut fields = vec![
            wrap_field(field_fixed("discriminator", 8)),
            wrap_field(field_remainder_unmodelled()),
        ];
        fields.push(wrap_field(field_u8("bump")));
        let result = std::panic::catch_unwind(|| {
            assert_remainder_marker_is_terminal(&fields, "planted");
        });
        assert!(result.is_err(), "field after remainder_unmodelled must panic");
    }
}
