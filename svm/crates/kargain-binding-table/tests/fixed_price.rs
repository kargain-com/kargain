//! kar-fixed-price binding-table, caller, and purchase proofs.

use kar_fixed_price::ix::{note_pda, payment_token_pda, FixedPriceIx};
use kar_passport::challenge::challenge_pda_for;
use kar_passport::instruction::PassportIx;
use kar_passport::seeds::{asset_pda, config_pda as passport_config_pda, state_pda};
use kar_passport::state::token_id_from_parts;
use kargain_binding_table::adr::{adr_instructions, manifest_instructions};
use kargain_binding_table::harness::{
    add_core, add_spl_token, associated_token_address, meta, plant_token_account, prove_retired,
    prove_rows, prove_rows_form, refuse_other_signer, refuse_stranger, send, system_meta, ListForm,
};
use kargain_claimable_payouts::{claim_ata_pda, claim_pda, escrow_pda};
use kargain_consignment_base::{
    consignment_pda, custody_authority_pda, mandate_pda, passport_binding_pda, recall_pda,
};
use kargain_encumbrance::{derive_encumbrance_answer_pda, INTENT_OPEN_CONSIGNMENT};
use mpl_core::instructions::AddPluginV1Builder;
use mpl_core::types::{Plugin, PluginAuthority, TransferDelegate};
use solana_account::{Account, AccountSharedData};
use solana_keypair::Keypair;
use solana_program::instruction::{AccountMeta, Instruction};
use solana_program::pubkey::Pubkey;
use solana_program::system_instruction;
use solana_program::sysvar::clock::Clock;
use solana_program_test::{processor, tokio, ProgramTest, ProgramTestContext};
use solana_signer::Signer;

const NAMESPACE: u128 = 7;
const PRICE: u64 = 1_000_000;

fn fp_id() -> Pubkey {
    Pubkey::new_from_array([0x63; 32])
}
fn passport_id() -> Pubkey {
    Pubkey::new_from_array([0x61; 32])
}
fn gateway_id() -> Pubkey {
    Pubkey::new_from_array([0x62; 32])
}
fn token_program() -> Pubkey {
    Pubkey::new_from_array([
        6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133,
        237, 95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169,
    ])
}
fn price_program() -> Pubkey {
    Pubkey::new_from_array([0x70; 32])
}

async fn fund(ctx: &mut ProgramTestContext, to: &Pubkey, lamports: u64) {
    send(
        ctx,
        system_instruction::transfer(&ctx.payer.pubkey(), to, lamports),
        &[],
    )
    .await
    .unwrap();
}

async fn setup() -> ProgramTestContext {
    let mut pt = ProgramTest::new(
        "kar_fixed_price",
        fp_id(),
        processor!(kar_fixed_price::process_instruction),
    );
    pt.prefer_bpf(false);
    pt.add_program(
        "kar_passport",
        passport_id(),
        processor!(kar_passport::process_instruction),
    );
    pt.add_program(
        "kar_gateway",
        gateway_id(),
        processor!(kar_gateway::process_instruction),
    );
    add_core(&mut pt);
    add_spl_token(&mut pt);
    pt.start_with_context().await
}

async fn add_delegate(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    asset: Pubkey,
    custody: Pubkey,
) {
    let mut builder = AddPluginV1Builder::new();
    builder
        .asset(asset)
        .payer(ctx.payer.pubkey())
        .authority(Some(owner.pubkey()))
        .plugin(Plugin::TransferDelegate(TransferDelegate {}))
        .init_authority(PluginAuthority::Address { address: custody });
    send(ctx, builder.instruction(), &[owner]).await.unwrap();
}

async fn mint_passport(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    token_id: [u8; 32],
    passport_cfg: Pubkey,
    gw_cfg: Pubkey,
) -> (Pubkey, Pubkey) {
    let (asset, _) = asset_pda(&passport_id(), &token_id);
    let (state, _) = state_pda(&passport_id(), &token_id);
    send(
        ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(passport_cfg, false, true),
                meta(asset, false, true),
                meta(state, false, true),
                meta(owner.pubkey(), true, true),
                meta(owner.pubkey(), false, false),
                meta(kar_gateway::seeds::freeze_pda(&gateway_id()).0, false, false),
                meta(gw_cfg, false, false),
                meta(mpl_core::ID, false, false),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::MintPassport { uri: "u".into() }).unwrap(),
        },
        &[owner],
    )
    .await
    .unwrap();
    add_delegate(ctx, owner, asset, custody_authority_pda(&fp_id()).0).await;
    (asset, state)
}

fn answer(token_id: &[u8; 32], intent: u8) -> Pubkey {
    derive_encumbrance_answer_pda(&fp_id(), b"fp", token_id, intent)
        .unwrap()
        .0
}

async fn boot(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    platform: Pubkey,
    guardian: Pubkey,
) -> (Pubkey, Pubkey, Pubkey) {
    let authority = ctx.payer.pubkey();
    fund(ctx, &owner.pubkey(), 20_000_000_000).await;
    let (passport_cfg, _) = passport_config_pda(&passport_id());
    send(
        ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(passport_cfg, false, true),
                meta(authority, true, true),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::Initialize {
                namespace: NAMESPACE,
                local_eid: 40168,
                endpoint_program: [0x33; 32],
                dispute_deposit: 1_000_000,
                staking_program: [0x51; 32],
                forfeit_recipient: [0x44; 32],
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let (gw_cfg, _) = kar_gateway::seeds::config_pda(&gateway_id());
    send(
        ctx,
        Instruction {
            program_id: gateway_id(),
            accounts: vec![meta(gw_cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&kar_gateway::instruction::GatewayIx::Initialize {
                local_eid: 40168,
                endpoint_program: [0x33; 32],
                passport_program: passport_id().to_bytes(),
                namespace: NAMESPACE,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    send(
        ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![meta(passport_cfg, false, true), meta(authority, true, false)],
            data: borsh::to_vec(&PassportIx::SetBridgeGateway {
                gateway: gw_cfg.to_bytes(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let (cfg, _) = kargain_consignment_base::config_pda(&fp_id());
    let init = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(authority, true, true),
            meta(cfg, false, true),
            meta(authority, true, false),
            meta(platform, false, false),
            meta(guardian, false, false),
            system_meta(),
        ],
        data: borsh::to_vec(&FixedPriceIx::InitConfig {
            platform_fee_bps: 100,
        })
        .unwrap(),
    };
    prove_rows(
        ctx,
        "kar-fixed-price",
        "InitConfig",
        &init,
        &[],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "NotEnoughSigners",
            "",
            "",
            "IncorrectProgramId",
        ],
        &[None, Some("IncorrectProgramId"), None, None, None, None],
    )
    .await;
    send(ctx, init, &[]).await.expect("InitConfig returns Ok");

    let (binding, _) = passport_binding_pda(&fp_id());
    let bind = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(authority, true, false),
            meta(cfg, false, false),
            meta(binding, false, true),
            meta(passport_id(), false, false),
            system_meta(),
            meta(authority, true, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::BindPassportProgram).unwrap(),
    };
    prove_rows(
        ctx,
        "kar-fixed-price",
        "BindPassportProgram",
        &bind,
        &[],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "IncorrectProgramId",
            "",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
        ],
    )
    .await;
    let stranger = Keypair::new();
    fund(ctx, &stranger.pubkey(), 1_000_000_000).await;
    refuse_stranger(
        ctx,
        bind.clone(),
        0,
        &stranger,
        &[],
        "BindPassportProgram stranger",
    )
    .await;
    send(ctx, bind, &[])
        .await
        .expect("BindPassportProgram returns Ok");
    send(
        ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(passport_cfg, false, true),
                meta(authority, true, false),
                meta(authority, true, true),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::AddEncumbranceSource {
                program_id: fp_id().to_bytes(),
                seed_prefix: b"fp".to_vec(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    (cfg, passport_cfg, gw_cfg)
}

fn grant_ix(
    owner: Pubkey,
    token_id: [u8; 32],
    agent: Pubkey,
    asset_mint: [u8; 32],
    denom_kind: u8,
    currency: [u8; 32],
    floor: u64,
    form: u8,
    commission_bps: u16,
    payer: Pubkey,
) -> Instruction {
    Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(owner, true, false),
            meta(passport_binding_pda(&fp_id()).0, false, false),
            meta(asset_pda(&passport_id(), &token_id).0, false, false),
            meta(mandate_pda(&fp_id(), &token_id).0, false, true),
            meta(consignment_pda(&fp_id(), &token_id).0, false, false),
            meta(custody_authority_pda(&fp_id()).0, false, false),
            system_meta(),
            meta(payer, true, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::Grant {
            token_id,
            agent: agent.to_bytes(),
            expiry: u64::MAX,
            asset_mint,
            denom_kind,
            currency_code: currency,
            floor,
            form,
            commission_bps,
        })
        .unwrap(),
    }
}

fn open_direct_ix(
    seller: Pubkey,
    cfg: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    asset_mint: [u8; 32],
    denom_kind: u8,
    currency: [u8; 32],
    price: u64,
    payer: Pubkey,
    payment_token: Option<Pubkey>,
) -> Instruction {
    let mut accounts = vec![meta(seller, true, false), meta(cfg, false, false)];
    if let Some(pt) = payment_token {
        accounts.push(meta(pt, false, false));
    }
    accounts.extend([
        meta(passport_binding_pda(&fp_id()).0, false, false),
        meta(passport_cfg, false, false),
        meta(asset_pda(&passport_id(), &token_id).0, false, true),
        meta(challenge_pda_for(&passport_id(), &token_id).0, false, false),
        meta(answer(&token_id, INTENT_OPEN_CONSIGNMENT), false, false),
        meta(consignment_pda(&fp_id(), &token_id).0, false, true),
        meta(custody_authority_pda(&fp_id()).0, false, false),
        system_meta(),
        meta(payer, true, true),
        meta(mpl_core::ID, false, false),
        meta(answer(&token_id, 0), false, true),
        meta(answer(&token_id, 1), false, true),
    ]);
    Instruction {
        program_id: fp_id(),
        accounts,
        data: borsh::to_vec(&FixedPriceIx::OpenDirect {
            token_id,
            asset_mint,
            denom_kind,
            currency_code: currency,
            price,
        })
        .unwrap(),
    }
}

fn buy_native_ix(
    buyer: Pubkey,
    cfg: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    platform: Pubkey,
    seller: Pubkey,
    agent: Pubkey,
    payer: Pubkey,
    funder: Pubkey,
    settlement: [u8; 32],
    max_amount: u64,
) -> Instruction {
    Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(buyer, true, true),
            meta(cfg, false, false),
            meta(consignment_pda(&fp_id(), &token_id).0, false, true),
            meta(passport_binding_pda(&fp_id()).0, false, false),
            meta(passport_cfg, false, false),
            meta(asset_pda(&passport_id(), &token_id).0, false, true),
            meta(custody_authority_pda(&fp_id()).0, false, false),
            meta(platform, false, true),
            meta(seller, false, true),
            meta(agent, false, true),
            meta(recall_pda(&fp_id(), &token_id).0, false, true),
            system_meta(),
            meta(payer, true, true),
            meta(escrow_pda(&fp_id(), &token_id).0, false, true),
            meta(mpl_core::ID, false, false),
            meta(answer(&token_id, 0), false, true),
            meta(answer(&token_id, 1), false, true),
            meta(funder, false, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::BuyWithLimit {
            token_id,
            settlement_asset: settlement,
            max_amount,
        })
        .unwrap(),
    }
}

#[tokio::test]
async fn fixed_price_every_row() {
    assert_eq!(
        adr_instructions("kar-fixed-price"),
        manifest_instructions("kar-fixed-price")
    );
    let mut ctx = setup().await;
    let owner = Keypair::new();
    let agent = Keypair::new();
    let buyer = Keypair::new();
    let guardian = Keypair::new();
    fund(&mut ctx, &agent.pubkey(), 5_000_000_000).await;
    fund(&mut ctx, &buyer.pubkey(), 20_000_000_000).await;
    fund(&mut ctx, &guardian.pubkey(), 1_000_000_000).await;
    let platform = ctx.payer.pubkey();
    let (cfg, passport_cfg, gw_cfg) = boot(&mut ctx, &owner, platform, guardian.pubkey()).await;
    let authority = ctx.payer.pubkey();
    let stranger = Keypair::new();
    fund(&mut ctx, &stranger.pubkey(), 1_000_000_000).await;

    for (name, data, needle) in [
        (
            "CreateAsset",
            borsh::to_vec(&FixedPriceIx::CreateAsset {
                token_id: [1; 32],
            })
            .unwrap(),
            "HarnessInstructionRetired",
        ),
        (
            "ApproveEscrow",
            borsh::to_vec(&FixedPriceIx::ApproveEscrow {
                token_id: [1; 32],
            })
            .unwrap(),
            "HarnessInstructionRetired",
        ),
        (
            "SetMayOpen",
            borsh::to_vec(&FixedPriceIx::SetMayOpen {
                token_id: [1; 32],
                allowed: true,
            })
            .unwrap(),
            "HarnessInstructionRetired",
        ),
        (
            "SetSelfEncumbrance",
            borsh::to_vec(&FixedPriceIx::SetSelfEncumbrance { registered: true }).unwrap(),
            "HarnessInstructionRetired",
        ),
        (
            "ForceSeedPriceAccount",
            borsh::to_vec(&FixedPriceIx::ForceSeedPriceAccount {
                feed_id: [0; 32],
                data: [0; 134],
            })
            .unwrap(),
            "HarnessInstructionRetired",
        ),
        (
            "EnterCommitted",
            borsh::to_vec(&FixedPriceIx::EnterCommitted {
                token_id: [1; 32],
            })
            .unwrap(),
            "HarnessInstructionRetired",
        ),
        (
            "Buy",
            borsh::to_vec(&FixedPriceIx::Buy {
                token_id: [1; 32],
            })
            .unwrap(),
            "BuyRetired",
        ),
    ] {
        prove_retired(
            &mut ctx,
            Instruction {
                program_id: fp_id(),
                accounts: vec![],
                data,
            },
            &[],
            needle,
            name,
        )
        .await;
    }

    let pause = Instruction {
        program_id: fp_id(),
        accounts: vec![meta(guardian.pubkey(), true, false), meta(cfg, false, true)],
        data: borsh::to_vec(&FixedPriceIx::Pause).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "Pause",
        &pause,
        &[&guardian],
        &["NotEnoughSigners", "InvalidSeeds"],
        &[None, Some("IncorrectProgramId")],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        pause.clone(),
        0,
        &stranger,
        &[&guardian],
        "Pause every-row stranger",
    )
    .await;
    send(&mut ctx, pause, &[&guardian])
        .await
        .expect("Pause returns Ok");
    let unpause = Instruction {
        program_id: fp_id(),
        accounts: vec![meta(authority, true, false), meta(cfg, false, true)],
        data: borsh::to_vec(&FixedPriceIx::Unpause).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "Unpause",
        &unpause,
        &[],
        &["NotEnoughSigners", "InvalidSeeds"],
        &[None, Some("IncorrectProgramId")],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        unpause.clone(),
        0,
        &stranger,
        &[],
        "Unpause stranger",
    )
    .await;
    send(&mut ctx, unpause, &[])
        .await
        .expect("Unpause returns Ok");

    let mint_kp = Keypair::new();
    create_mint(&mut ctx, &mint_kp, 6).await;
    let (pay_pda, _) = payment_token_pda(&fp_id(), &mint_kp.pubkey().to_bytes());
    let approve = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(authority, true, false),
            meta(cfg, false, false),
            meta(mint_kp.pubkey(), false, false),
            meta(pay_pda, false, true),
            system_meta(),
            meta(authority, true, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::ApprovePaymentToken {
            price_program: [0; 32],
            feed_id: [0; 32],
            staleness_tolerance: 0,
            max_confidence_bps: 0,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "ApprovePaymentToken",
        &approve,
        &[],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "IncorrectProgramId",
            "InvalidSeeds",
            "IncorrectProgramId",
            "",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        approve.clone(),
        0,
        &stranger,
        &[],
        "ApprovePaymentToken stranger",
    )
    .await;
    send(&mut ctx, approve, &[])
        .await
        .expect("ApprovePaymentToken returns Ok");
    let revoke_pay = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(authority, true, false),
            meta(cfg, false, false),
            meta(pay_pda, false, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::RevokePaymentToken {
            mint: mint_kp.pubkey().to_bytes(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "RevokePaymentToken",
        &revoke_pay,
        &[],
        &["NotEnoughSigners", "InvalidSeeds", "InvalidSeeds"],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        revoke_pay.clone(),
        0,
        &stranger,
        &[],
        "RevokePaymentToken stranger",
    )
    .await;
    send(&mut ctx, revoke_pay, &[])
        .await
        .expect("RevokePaymentToken returns Ok");
    // Re-admit for later token and USD lots.
    send(
        &mut ctx,
        Instruction {
            program_id: fp_id(),
            accounts: vec![
                meta(authority, true, false),
                meta(cfg, false, false),
                meta(mint_kp.pubkey(), false, false),
                meta(pay_pda, false, true),
                system_meta(),
                meta(authority, true, true),
            ],
            data: borsh::to_vec(&FixedPriceIx::ApprovePaymentToken {
                price_program: price_program().to_bytes(),
                feed_id: feed_id(),
                staleness_tolerance: 60,
                max_confidence_bps: 100,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let t_grant = token_id_from_parts(NAMESPACE, 1);
    mint_passport(&mut ctx, &owner, t_grant, passport_cfg, gw_cfg).await;
    let grant = grant_ix(
        owner.pubkey(),
        t_grant,
        agent.pubkey(),
        [0; 32],
        0,
        [0; 32],
        100,
        0,
        0,
        authority,
    );
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "Grant",
        &grant,
        &[&owner],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        grant.clone(),
        0,
        &stranger,
        &[&owner],
        "Grant stranger",
    )
    .await;
    send(&mut ctx, grant, &[&owner])
        .await
        .expect("Grant returns Ok");
    let revoke = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(owner.pubkey(), true, false),
            meta(passport_binding_pda(&fp_id()).0, false, false),
            meta(asset_pda(&passport_id(), &t_grant).0, false, false),
            meta(mandate_pda(&fp_id(), &t_grant).0, false, true),
            meta(consignment_pda(&fp_id(), &t_grant).0, false, false),
        ],
        data: borsh::to_vec(&FixedPriceIx::Revoke { token_id: t_grant }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "Revoke",
        &revoke,
        &[&owner],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        revoke.clone(),
        0,
        &stranger,
        &[&owner],
        "Revoke stranger",
    )
    .await;
    send(&mut ctx, revoke, &[&owner])
        .await
        .expect("Revoke returns Ok");

    let t_direct = token_id_from_parts(NAMESPACE, 2);
    mint_passport(&mut ctx, &owner, t_direct, passport_cfg, gw_cfg).await;
    let open = open_direct_ix(
        owner.pubkey(),
        cfg,
        passport_cfg,
        t_direct,
        [0; 32],
        0,
        [0; 32],
        PRICE,
        authority,
        None,
    );
    prove_rows_form(
        &mut ctx,
        "kar-fixed-price",
        "OpenDirect",
        &open,
        &[&owner],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "SourceUnanswerable",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
        ],
        ListForm::NativeLot,
    )
    .await;
    refuse_stranger(
        &mut ctx,
        open.clone(),
        0,
        &stranger,
        &[&owner],
        "OpenDirect every-row stranger",
    )
    .await;
    send(&mut ctx, open, &[&owner])
        .await
        .expect("OpenDirect returns Ok");

    let set_price = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(owner.pubkey(), true, false),
            meta(consignment_pda(&fp_id(), &t_direct).0, false, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::SetPrice {
            token_id: t_direct,
            new_price: PRICE + 1,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "SetPrice",
        &set_price,
        &[&owner],
        &["NotEnoughSigners", "InvalidSeeds"],
        &[None, Some("IncorrectProgramId")],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_price.clone(),
        0,
        &stranger,
        &[&owner],
        "SetPrice stranger",
    )
    .await;
    send(&mut ctx, set_price, &[&owner])
        .await
        .expect("SetPrice returns Ok");

    let t_recall = token_id_from_parts(NAMESPACE, 3);
    mint_passport(&mut ctx, &owner, t_recall, passport_cfg, gw_cfg).await;
    send(
        &mut ctx,
        grant_ix(
            owner.pubkey(),
            t_recall,
            agent.pubkey(),
            [0; 32],
            0,
            [0; 32],
            100,
            0,
            0,
            authority,
        ),
        &[&owner],
    )
    .await
    .unwrap();
    send(
        &mut ctx,
        open_from_mandate_ix(
            agent.pubkey(),
            cfg,
            passport_cfg,
            t_recall,
            0,
            [0; 32],
            PRICE,
            authority,
            None,
        ),
        &[&agent],
    )
    .await
    .unwrap();

    let request = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(owner.pubkey(), true, false),
            meta(consignment_pda(&fp_id(), &t_recall).0, false, false),
            meta(recall_pda(&fp_id(), &t_recall).0, false, true),
            system_meta(),
            meta(authority, true, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::RequestRecall { token_id: t_recall }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "RequestRecall",
        &request,
        &[&owner],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        request.clone(),
        0,
        &stranger,
        &[&owner],
        "RequestRecall stranger",
    )
    .await;
    send(&mut ctx, request, &[&owner])
        .await
        .expect("RequestRecall returns Ok");

    let force_at = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(authority, true, false),
            meta(cfg, false, false),
            meta(recall_pda(&fp_id(), &t_recall).0, false, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::ForceRecallRequestedAt {
            token_id: t_recall,
            requested_at: 1,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "ForceRecallRequestedAt",
        &force_at,
        &[],
        &["NotEnoughSigners", "InvalidSeeds", "InvalidSeeds"],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        force_at.clone(),
        0,
        &stranger,
        &[],
        "ForceRecallRequestedAt stranger",
    )
    .await;
    send(&mut ctx, force_at, &[])
        .await
        .expect("ForceRecallRequestedAt returns Ok");

    let force = Instruction {
        program_id: fp_id(),
        accounts: close_lot_accounts(owner.pubkey(), passport_cfg, t_recall, owner.pubkey(), authority),
        data: borsh::to_vec(&FixedPriceIx::ForceRecall { token_id: t_recall }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "ForceRecall",
        &force,
        &[&owner],
        &close_needles_force(),
        &close_programs(),
    )
    .await;
    refuse_stranger(
        &mut ctx,
        force.clone(),
        0,
        &stranger,
        &[&owner],
        "ForceRecall stranger",
    )
    .await;
    send(&mut ctx, force, &[&owner])
        .await
        .expect("ForceRecall returns Ok");

    let t_agent = token_id_from_parts(NAMESPACE, 4);
    mint_passport(&mut ctx, &owner, t_agent, passport_cfg, gw_cfg).await;
    send(
        &mut ctx,
        grant_ix(
            owner.pubkey(),
            t_agent,
            agent.pubkey(),
            [0; 32],
            0,
            [0; 32],
            100,
            1,
            100,
            authority,
        ),
        &[&owner],
    )
    .await
    .unwrap();
    let open_m = open_from_mandate_ix(
        agent.pubkey(),
        cfg,
        passport_cfg,
        t_agent,
        0,
        [0; 32],
        PRICE,
        authority,
        None,
    );
    prove_rows_form(
        &mut ctx,
        "kar-fixed-price",
        "OpenFromMandate",
        &open_m,
        &[&agent],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "SourceUnanswerable",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
        ],
        ListForm::NativeLot,
    )
    .await;
    refuse_stranger(
        &mut ctx,
        open_m.clone(),
        0,
        &stranger,
        &[&agent],
        "OpenFromMandate stranger",
    )
    .await;
    send(&mut ctx, open_m, &[&agent])
        .await
        .expect("OpenFromMandate returns Ok");

    let lower_floor = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(owner.pubkey(), true, false),
            meta(asset_pda(&passport_id(), &t_agent).0, false, false),
            meta(consignment_pda(&fp_id(), &t_agent).0, false, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::LowerFloor {
            token_id: t_agent,
            new_floor: 50,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "LowerFloor",
        &lower_floor,
        &[&owner],
        &["NotEnoughSigners", "", "InvalidSeeds"],
        &[None, None, Some("IncorrectProgramId")],
    )
    .await;
    let before = ctx
        .banks_client
        .get_account(consignment_pda(&fp_id(), &t_agent).0)
        .await
        .unwrap()
        .unwrap();
    refuse_stranger(
        &mut ctx,
        lower_floor.clone(),
        0,
        &stranger,
        &[&owner],
        "LowerFloor stranger",
    )
    .await;
    send(&mut ctx, lower_floor.clone(), &[&owner])
        .await
        .expect("LowerFloor returns Ok");
    let after_valid = ctx
        .banks_client
        .get_account(consignment_pda(&fp_id(), &t_agent).0)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(before.data, after_valid.data, "LowerFloor writes the lot");
    let lower_c = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(agent.pubkey(), true, false),
            meta(consignment_pda(&fp_id(), &t_agent).0, false, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::LowerCommission {
            token_id: t_agent,
            new_bps: 50,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "LowerCommission",
        &lower_c,
        &[&agent],
        &["NotEnoughSigners", "InvalidSeeds"],
        &[None, Some("IncorrectProgramId")],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        lower_c.clone(),
        0,
        &stranger,
        &[&agent],
        "LowerCommission stranger",
    )
    .await;
    send(&mut ctx, lower_c, &[&agent])
        .await
        .expect("LowerCommission returns Ok");

    let buy = buy_native_ix(
        buyer.pubkey(),
        cfg,
        passport_cfg,
        t_agent,
        platform,
        owner.pubkey(),
        agent.pubkey(),
        buyer.pubkey(),
        authority,
        [0; 32],
        PRICE,
    );
    prove_rows_form(
        &mut ctx,
        "kar-fixed-price",
        "BuyWithLimit",
        &buy,
        &[&buyer],
        &native_buy_needles(),
        &native_buy_programs(),
        ListForm::NativeLot,
    )
    .await;
    let seller_before = ctx.banks_client.get_balance(owner.pubkey()).await.unwrap();
    refuse_stranger(
        &mut ctx,
        buy.clone(),
        0,
        &stranger,
        &[&buyer],
        "BuyWithLimit stranger",
    )
    .await;
    send(&mut ctx, buy, &[&buyer])
        .await
        .expect("BuyWithLimit returns Ok");
    let seller_after = ctx.banks_client.get_balance(owner.pubkey()).await.unwrap();
    assert!(seller_after > seller_before, "equal limit pays the seller");

    let t_wd = token_id_from_parts(NAMESPACE, 5);
    mint_passport(&mut ctx, &owner, t_wd, passport_cfg, gw_cfg).await;
    send(
        &mut ctx,
        open_direct_ix(
            owner.pubkey(),
            cfg,
            passport_cfg,
            t_wd,
            [0; 32],
            0,
            [0; 32],
            PRICE,
            authority,
            None,
        ),
        &[&owner],
    )
    .await
    .unwrap();
    let owner_wd = Instruction {
        program_id: fp_id(),
        accounts: withdraw_accounts(owner.pubkey(), passport_cfg, t_wd, owner.pubkey(), authority),
        data: borsh::to_vec(&FixedPriceIx::OwnerWithdraw { token_id: t_wd }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "OwnerWithdraw",
        &owner_wd,
        &[&owner],
        &withdraw_needles(),
        &withdraw_programs(),
    )
    .await;
    refuse_stranger(
        &mut ctx,
        owner_wd.clone(),
        0,
        &stranger,
        &[&owner],
        "OwnerWithdraw stranger",
    )
    .await;
    send(&mut ctx, owner_wd, &[&owner])
        .await
        .expect("OwnerWithdraw returns Ok");

    let t_agw = token_id_from_parts(NAMESPACE, 6);
    mint_passport(&mut ctx, &owner, t_agw, passport_cfg, gw_cfg).await;
    send(
        &mut ctx,
        grant_ix(
            owner.pubkey(),
            t_agw,
            agent.pubkey(),
            [0; 32],
            0,
            [0; 32],
            100,
            0,
            0,
            authority,
        ),
        &[&owner],
    )
    .await
    .unwrap();
    send(
        &mut ctx,
        open_from_mandate_ix(
            agent.pubkey(),
            cfg,
            passport_cfg,
            t_agw,
            0,
            [0; 32],
            PRICE,
            authority,
            None,
        ),
        &[&agent],
    )
    .await
    .unwrap();
    let agent_wd = Instruction {
        program_id: fp_id(),
        accounts: withdraw_accounts(agent.pubkey(), passport_cfg, t_agw, owner.pubkey(), authority),
        data: borsh::to_vec(&FixedPriceIx::AgentWithdraw { token_id: t_agw }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "AgentWithdraw",
        &agent_wd,
        &[&agent],
        &withdraw_needles(),
        &withdraw_programs(),
    )
    .await;
    refuse_stranger(
        &mut ctx,
        agent_wd.clone(),
        0,
        &stranger,
        &[&agent],
        "AgentWithdraw stranger",
    )
    .await;
    send(&mut ctx, agent_wd, &[&agent])
        .await
        .expect("AgentWithdraw returns Ok");

    let t_ext = token_id_from_parts(NAMESPACE, 7);
    mint_passport(&mut ctx, &owner, t_ext, passport_cfg, gw_cfg).await;
    send(
        &mut ctx,
        open_direct_ix(
            owner.pubkey(),
            cfg,
            passport_cfg,
            t_ext,
            [0; 32],
            0,
            [0; 32],
            PRICE,
            authority,
            None,
        ),
        &[&owner],
    )
    .await
    .unwrap();
    let mut note = [0u8; 256];
    note[0] = b'n';
    let set_note = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(owner.pubkey(), true, false),
            meta(consignment_pda(&fp_id(), &t_ext).0, false, false),
            meta(note_pda(&fp_id(), &t_ext).0, false, true),
            system_meta(),
            meta(authority, true, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::SetSettlementNote {
            token_id: t_ext,
            note,
            note_len: 1,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "SetSettlementNote",
        &set_note,
        &[&owner],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_note.clone(),
        0,
        &stranger,
        &[&owner],
        "SetSettlementNote stranger",
    )
    .await;
    send(&mut ctx, set_note, &[&owner])
        .await
        .expect("SetSettlementNote returns Ok");
    let confirm = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(owner.pubkey(), true, false),
            meta(consignment_pda(&fp_id(), &t_ext).0, false, true),
            meta(note_pda(&fp_id(), &t_ext).0, false, true),
            meta(recall_pda(&fp_id(), &t_ext).0, false, true),
            meta(passport_binding_pda(&fp_id()).0, false, false),
            meta(passport_cfg, false, false),
            meta(asset_pda(&passport_id(), &t_ext).0, false, true),
            meta(custody_authority_pda(&fp_id()).0, false, false),
            meta(buyer.pubkey(), false, false),
            meta(authority, true, true),
            meta(mpl_core::ID, false, false),
            system_meta(),
            meta(answer(&t_ext, 0), false, true),
            meta(answer(&t_ext, 1), false, true),
            meta(authority, false, true),
        ],
        data: borsh::to_vec(&FixedPriceIx::ConfirmExternalPayment {
            token_id: t_ext,
            buyer: buyer.pubkey().to_bytes(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "ConfirmExternalPayment",
        &confirm,
        &[&owner],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "",
            "IncorrectProgramId",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        confirm.clone(),
        0,
        &stranger,
        &[&owner],
        "ConfirmExternalPayment stranger",
    )
    .await;
    send(&mut ctx, confirm, &[&owner])
        .await
        .expect("ConfirmExternalPayment returns Ok");

    let set_g = Instruction {
        program_id: fp_id(),
        accounts: vec![meta(authority, true, false), meta(cfg, false, true)],
        data: borsh::to_vec(&FixedPriceIx::SetGuardian {
            new_guardian: guardian.pubkey().to_bytes(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-fixed-price",
        "SetGuardian",
        &set_g,
        &[],
        &["NotEnoughSigners", "InvalidSeeds"],
        &[None, Some("IncorrectProgramId")],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_g.clone(),
        0,
        &stranger,
        &[],
        "SetGuardian stranger",
    )
    .await;
    send(&mut ctx, set_g, &[])
        .await
        .expect("SetGuardian returns Ok");

    token_and_usd_and_claim(
        &mut ctx,
        &owner,
        &buyer,
        &mint_kp,
        cfg,
        passport_cfg,
        gw_cfg,
        platform,
        pay_pda,
    )
    .await;
}

fn feed_id() -> [u8; 32] {
    [
        0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda,
        0x39, 0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80,
        0xb5, 0x6d,
    ]
}

fn open_from_mandate_ix(
    agent: Pubkey,
    cfg: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    denom_kind: u8,
    currency: [u8; 32],
    price: u64,
    payer: Pubkey,
    payment_token: Option<Pubkey>,
) -> Instruction {
    let mut accounts = vec![
        meta(agent, true, false),
        meta(cfg, false, false),
        meta(mandate_pda(&fp_id(), &token_id).0, false, false),
    ];
    if let Some(pt) = payment_token {
        accounts.push(meta(pt, false, false));
    }
    accounts.extend([
        meta(passport_binding_pda(&fp_id()).0, false, false),
        meta(passport_cfg, false, false),
        meta(asset_pda(&passport_id(), &token_id).0, false, true),
        meta(challenge_pda_for(&passport_id(), &token_id).0, false, false),
        meta(answer(&token_id, INTENT_OPEN_CONSIGNMENT), false, false),
        meta(consignment_pda(&fp_id(), &token_id).0, false, true),
        meta(custody_authority_pda(&fp_id()).0, false, false),
        system_meta(),
        meta(payer, true, true),
        meta(mpl_core::ID, false, false),
        meta(answer(&token_id, 0), false, true),
        meta(answer(&token_id, 1), false, true),
    ]);
    Instruction {
        program_id: fp_id(),
        accounts,
        data: borsh::to_vec(&FixedPriceIx::OpenFromMandate {
            token_id,
            denom_kind,
            currency_code: currency,
            price,
        })
        .unwrap(),
    }
}

fn close_lot_accounts(
    seller: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    recipient: Pubkey,
    payer: Pubkey,
) -> Vec<AccountMeta> {
    vec![
        meta(seller, true, false),
        meta(consignment_pda(&fp_id(), &token_id).0, false, true),
        meta(recall_pda(&fp_id(), &token_id).0, false, true),
        meta(passport_binding_pda(&fp_id()).0, false, false),
        meta(passport_cfg, false, false),
        meta(asset_pda(&passport_id(), &token_id).0, false, true),
        meta(custody_authority_pda(&fp_id()).0, false, false),
        meta(recipient, false, false),
        meta(payer, true, true),
        meta(mpl_core::ID, false, false),
        system_meta(),
        meta(answer(&token_id, 0), false, true),
        meta(answer(&token_id, 1), false, true),
        meta(payer, false, true),
    ]
}

fn withdraw_accounts(
    caller: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    recipient: Pubkey,
    payer: Pubkey,
) -> Vec<AccountMeta> {
    vec![
        meta(caller, true, false),
        meta(consignment_pda(&fp_id(), &token_id).0, false, true),
        meta(recall_pda(&fp_id(), &token_id).0, false, true),
        meta(passport_binding_pda(&fp_id()).0, false, false),
        meta(passport_cfg, false, false),
        meta(asset_pda(&passport_id(), &token_id).0, false, true),
        meta(custody_authority_pda(&fp_id()).0, false, false),
        meta(recipient, false, false),
        meta(payer, true, true),
        meta(mpl_core::ID, false, false),
        system_meta(),
        meta(answer(&token_id, 0), false, true),
        meta(answer(&token_id, 1), false, true),
        meta(payer, false, true),
    ]
}

fn close_needles_force() -> [&'static str; 14] {
    [
        "NotEnoughSigners",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidAccountData",
        "",
        "IncorrectProgramId",
        "IncorrectProgramId",
        "InvalidSeeds",
        "InvalidSeeds",
        "WrongAnswerFunder",
    ]
}
fn close_programs() -> [Option<&'static str>; 14] {
    [
        None,
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        None,
        None,
        None,
        None,
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
    ]
}
fn withdraw_needles() -> [&'static str; 14] {
    close_needles_force()
}
fn withdraw_programs() -> [Option<&'static str>; 14] {
    close_programs()
}
fn native_buy_needles() -> [&'static str; 18] {
    [
        "NotEnoughSigners",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "WrongPlatformRecipient",
        "WrongSellerRecipient",
        "WrongAgentRecipient",
        "InvalidSeeds",
        "IncorrectProgramId",
        "",
        "InvalidSeeds",
        "IncorrectProgramId",
        "InvalidSeeds",
        "InvalidSeeds",
        "WrongAnswerFunder",
    ]
}
fn token_buy_needles() -> [&'static str; 28] {
    let mut out = [""; 28];
    let native = native_buy_needles();
    out[..18].copy_from_slice(&native);
    let extra = [
        "IncorrectProgramId",
        "InvalidSeeds",
        "InvalidAccountData",
        "IncorrectProgramId",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
    ];
    out[18..].copy_from_slice(&extra);
    out
}
fn token_buy_programs() -> [Option<&'static str>; 28] {
    let mut out = [None; 28];
    let native = native_buy_programs();
    out[..18].copy_from_slice(&native);
    let extra = [
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
    ];
    out[18..].copy_from_slice(&extra);
    out
}
fn usd_buy_needles() -> [&'static str; 30] {
    let mut out = [""; 30];
    let native = native_buy_needles();
    out[..18].copy_from_slice(&native);
    out[18] = "InvalidSeeds";
    out[19] = "InvalidFeed";
    let token = token_buy_needles();
    out[20..].copy_from_slice(&token[18..]);
    out
}
fn usd_buy_programs() -> [Option<&'static str>; 30] {
    let mut out = [None; 30];
    let native = native_buy_programs();
    out[..18].copy_from_slice(&native);
    out[18] = Some("IncorrectProgramId");
    out[19] = Some("InvalidFeed");
    let token = token_buy_programs();
    out[20..].copy_from_slice(&token[18..]);
    out
}

fn native_buy_programs() -> [Option<&'static str>; 18] {
    [
        None,
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        None,
        None,
        None,
        Some("IncorrectProgramId"),
        None,
        None,
        Some("IncorrectProgramId"),
        Some("ProgramFailedToComplete"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
    ]
}

async fn create_mint(ctx: &mut ProgramTestContext, mint: &Keypair, decimals: u8) {
    let rent = ctx.banks_client.get_rent().await.unwrap().minimum_balance(82);
    let mut data = vec![20u8, decimals];
    data.extend_from_slice(ctx.payer.pubkey().as_ref());
    data.push(0);
    send(
        ctx,
        system_instruction::create_account(
            &ctx.payer.pubkey(),
            &mint.pubkey(),
            rent,
            82,
            &token_program(),
        ),
        &[mint],
    )
    .await
    .unwrap();
    send(
        ctx,
        Instruction {
            program_id: token_program(),
            accounts: vec![AccountMeta::new(mint.pubkey(), false)],
            data,
        },
        &[],
    )
    .await
    .unwrap();
}

async fn create_token_account(
    ctx: &mut ProgramTestContext,
    account: &Keypair,
    mint: Pubkey,
    owner: Pubkey,
) {
    let rent = ctx
        .banks_client
        .get_rent()
        .await
        .unwrap()
        .minimum_balance(165);
    send(
        ctx,
        system_instruction::create_account(
            &ctx.payer.pubkey(),
            &account.pubkey(),
            rent,
            165,
            &token_program(),
        ),
        &[account],
    )
    .await
    .unwrap();
    let mut data = vec![18u8];
    data.extend_from_slice(owner.as_ref());
    send(
        ctx,
        Instruction {
            program_id: token_program(),
            accounts: vec![
                AccountMeta::new(account.pubkey(), false),
                AccountMeta::new_readonly(mint, false),
            ],
            data,
        },
        &[],
    )
    .await
    .unwrap();
}

async fn mint_to(ctx: &mut ProgramTestContext, mint: Pubkey, dest: Pubkey, amount: u64) {
    let mut data = vec![7u8];
    data.extend_from_slice(&amount.to_le_bytes());
    send(
        ctx,
        Instruction {
            program_id: token_program(),
            accounts: vec![
                AccountMeta::new(mint, false),
                AccountMeta::new(dest, false),
                AccountMeta::new_readonly(ctx.payer.pubkey(), true),
            ],
            data,
        },
        &[],
    )
    .await
    .unwrap();
}

async fn token_amount(ctx: &mut ProgramTestContext, account: Pubkey) -> u64 {
    let acc = ctx.banks_client.get_account(account).await.unwrap().unwrap();
    u64::from_le_bytes(acc.data[64..72].try_into().unwrap())
}

async fn token_and_usd_and_claim(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    buyer: &Keypair,
    mint: &Keypair,
    cfg: Pubkey,
    passport_cfg: Pubkey,
    gw_cfg: Pubkey,
    platform: Pubkey,
    pay_pda: Pubkey,
) {
    let authority = ctx.payer.pubkey();
    let buyer_ata = Keypair::new();
    let platform_ata = associated_token_address(&platform, &mint.pubkey());
    let seller_ata = associated_token_address(&owner.pubkey(), &mint.pubkey());
    create_token_account(ctx, &buyer_ata, mint.pubkey(), buyer.pubkey()).await;
    plant_token_account(ctx, platform_ata, mint.pubkey(), platform, 0).await;
    plant_token_account(ctx, seller_ata, mint.pubkey(), owner.pubkey(), 0).await;
    mint_to(ctx, mint.pubkey(), buyer_ata.pubkey(), 50_000_000).await;

    let t_tok = token_id_from_parts(NAMESPACE, 8);
    mint_passport(ctx, owner, t_tok, passport_cfg, gw_cfg).await;
    let open = open_direct_ix(
        owner.pubkey(),
        cfg,
        passport_cfg,
        t_tok,
        mint.pubkey().to_bytes(),
        0,
        [0; 32],
        PRICE,
        authority,
        Some(pay_pda),
    );
    prove_rows_form(
        ctx,
        "kar-fixed-price",
        "OpenDirect",
        &open,
        &[owner],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "SourceUnanswerable",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
        ],
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(ctx, open, &[owner]).await.expect("token OpenDirect Ok");

    let escrow = escrow_pda(&fp_id(), &t_tok).0;
    let escrow_ata = associated_token_address(&escrow, &mint.pubkey());
    plant_token_account(ctx, escrow_ata, mint.pubkey(), escrow, 0).await;
    let claim_p = claim_pda(&fp_id(), &platform, &mint.pubkey()).0;
    let claim_s = claim_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0;
    let claim_a = claim_pda(&fp_id(), &Pubkey::default(), &mint.pubkey()).0;
    let cata_p = claim_ata_pda(&fp_id(), &platform, &mint.pubkey()).0;
    let cata_s = claim_ata_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0;
    let cata_a = claim_ata_pda(&fp_id(), &Pubkey::default(), &mint.pubkey()).0;

    let mut buy = buy_native_ix(
        buyer.pubkey(),
        cfg,
        passport_cfg,
        t_tok,
        platform,
        owner.pubkey(),
        Pubkey::default(),
        buyer.pubkey(),
        ctx.payer.pubkey(),
        mint.pubkey().to_bytes(),
        PRICE,
    );
    buy.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(platform_ata, false, true),
        meta(claim_p, false, true),
        meta(cata_p, false, true),
        meta(seller_ata, false, true),
        meta(claim_s, false, true),
        meta(cata_s, false, true),
    ]);
    let before = token_amount(ctx, seller_ata).await;
    prove_rows_form(
        ctx,
        "kar-fixed-price",
        "BuyWithLimit",
        &buy,
        &[buyer],
        &token_buy_needles(),
        &token_buy_programs(),
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(ctx, buy.clone(), &[buyer])
        .await
        .expect("token BuyWithLimit equal limit Ok");
    assert!(token_amount(ctx, seller_ata).await > before);

    // Limit and asset refusals on a fresh token lot.
    let t_lim = token_id_from_parts(NAMESPACE, 9);
    mint_passport(ctx, owner, t_lim, passport_cfg, gw_cfg).await;
    send(
        ctx,
        open_direct_ix(
            owner.pubkey(),
            cfg,
            passport_cfg,
            t_lim,
            mint.pubkey().to_bytes(),
            0,
            [0; 32],
            PRICE,
            authority,
            Some(pay_pda),
        ),
        &[owner],
    )
    .await
    .unwrap();
    let escrow2 = escrow_pda(&fp_id(), &t_lim).0;
    let escrow_ata2 = associated_token_address(&escrow2, &mint.pubkey());
    plant_token_account(ctx, escrow_ata2, mint.pubkey(), escrow2, 0).await;
    let buyer_before = token_amount(ctx, buyer_ata.pubkey()).await;
    let mut low = buy_native_ix(
        buyer.pubkey(),
        cfg,
        passport_cfg,
        t_lim,
        platform,
        owner.pubkey(),
        Pubkey::default(),
        buyer.pubkey(),
        ctx.payer.pubkey(),
        mint.pubkey().to_bytes(),
        PRICE - 1,
    );
    low.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata2, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(platform_ata, false, true),
        meta(claim_pda(&fp_id(), &platform, &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&fp_id(), &platform, &mint.pubkey()).0, false, true),
        meta(seller_ata, false, true),
        meta(claim_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
        meta(
            claim_ata_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0,
            false,
            true,
        ),
    ]);
    let err = send(ctx, low, &[buyer]).await.unwrap_err();
    assert!(err.contains("PurchaseLimitExceeded") || err.contains("Custom(147)"), "{err}");
    assert_eq!(token_amount(ctx, buyer_ata.pubkey()).await, buyer_before);

    let mut wrong = buy_native_ix(
        buyer.pubkey(),
        cfg,
        passport_cfg,
        t_lim,
        platform,
        owner.pubkey(),
        Pubkey::default(),
        buyer.pubkey(),
        ctx.payer.pubkey(),
        [0; 32],
        PRICE,
    );
    wrong.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata2, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
    ]);
    let err = send(ctx, wrong, &[buyer]).await.unwrap_err();
    assert!(err.contains("WrongSettlementAsset") || err.contains("Custom(146)"), "{err}");
    assert_eq!(token_amount(ctx, buyer_ata.pubkey()).await, buyer_before);

    // USD lot.
    let price_acc = Pubkey::new_unique();
    let mut price_data =
        include_bytes!("../../../lab/fixtures/price-measure/lab-fresh_narrow.bin").to_vec();
    let clock = ctx.banks_client.get_sysvar::<Clock>().await.unwrap();
    price_data[93..101].copy_from_slice(&clock.unix_timestamp.to_le_bytes());
    ctx.set_account(
        &price_acc,
        &AccountSharedData::from(Account {
            lamports: 1_000_000,
            data: price_data,
            owner: price_program(),
            executable: false,
            rent_epoch: 0,
        }),
    );
    let t_usd = token_id_from_parts(NAMESPACE, 10);
    mint_passport(ctx, owner, t_usd, passport_cfg, gw_cfg).await;
    let mut currency = [0u8; 32];
    currency[0] = b'U';
    currency[1] = b'S';
    currency[2] = b'D';
    send(
        ctx,
        open_direct_ix(
            owner.pubkey(),
            cfg,
            passport_cfg,
            t_usd,
            mint.pubkey().to_bytes(),
            1,
            currency,
            100_00000000,
            authority,
            Some(pay_pda),
        ),
        &[owner],
    )
    .await
    .expect("USD OpenDirect Ok");
    let usd_amount = kargain_price_amount(100_00000000, 6);
    let escrow3 = escrow_pda(&fp_id(), &t_usd).0;
    let escrow_ata3 = associated_token_address(&escrow3, &mint.pubkey());
    plant_token_account(ctx, escrow_ata3, mint.pubkey(), escrow3, 0).await;
    let mut usd_buy = buy_native_ix(
        buyer.pubkey(),
        cfg,
        passport_cfg,
        t_usd,
        platform,
        owner.pubkey(),
        Pubkey::default(),
        buyer.pubkey(),
        ctx.payer.pubkey(),
        mint.pubkey().to_bytes(),
        usd_amount,
    );
    usd_buy.accounts.extend([
        meta(pay_pda, false, false),
        meta(price_acc, false, false),
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata3, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(platform_ata, false, true),
        meta(claim_pda(&fp_id(), &platform, &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&fp_id(), &platform, &mint.pubkey()).0, false, true),
        meta(seller_ata, false, true),
        meta(claim_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
        meta(
            claim_ata_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0,
            false,
            true,
        ),
    ]);
    prove_rows_form(
        ctx,
        "kar-fixed-price",
        "BuyWithLimit",
        &usd_buy,
        &[buyer],
        &usd_buy_needles(),
        &usd_buy_programs(),
        ListForm::UsdLot { agent: false },
    )
    .await;
    send(ctx, usd_buy, &[buyer])
        .await
        .expect("USD BuyWithLimit equal limit Ok");

    // Native SOL limit proofs.
    let t_sol = token_id_from_parts(NAMESPACE, 11);
    mint_passport(ctx, owner, t_sol, passport_cfg, gw_cfg).await;
    send(
        ctx,
        open_direct_ix(
            owner.pubkey(),
            cfg,
            passport_cfg,
            t_sol,
            [0; 32],
            0,
            [0; 32],
            PRICE,
            authority,
            None,
        ),
        &[owner],
    )
    .await
    .unwrap();
    let sol_before = ctx.banks_client.get_balance(buyer.pubkey()).await.unwrap();
    let err = send(
        ctx,
        buy_native_ix(
            buyer.pubkey(),
            cfg,
            passport_cfg,
            t_sol,
            platform,
            owner.pubkey(),
            Pubkey::default(),
            buyer.pubkey(),
            ctx.payer.pubkey(),
            [0; 32],
            PRICE - 1,
        ),
        &[buyer],
    )
    .await
    .unwrap_err();
    assert!(err.contains("PurchaseLimitExceeded") || err.contains("Custom(147)"), "{err}");
    assert_eq!(
        ctx.banks_client.get_balance(buyer.pubkey()).await.unwrap(),
        sol_before
    );
    let err = send(
        ctx,
        buy_native_ix(
            buyer.pubkey(),
            cfg,
            passport_cfg,
            t_sol,
            platform,
            owner.pubkey(),
            Pubkey::default(),
            buyer.pubkey(),
            ctx.payer.pubkey(),
            mint.pubkey().to_bytes(),
            PRICE,
        ),
        &[buyer],
    )
    .await
    .unwrap_err();
    assert!(err.contains("WrongSettlementAsset") || err.contains("Custom(146)"), "{err}");
    assert_eq!(
        ctx.banks_client.get_balance(buyer.pubkey()).await.unwrap(),
        sol_before
    );
    send(
        ctx,
        buy_native_ix(
            buyer.pubkey(),
            cfg,
            passport_cfg,
            t_sol,
            platform,
            owner.pubkey(),
            Pubkey::default(),
            buyer.pubkey(),
            ctx.payer.pubkey(),
            [0; 32],
            PRICE,
        ),
        &[buyer],
    )
    .await
    .expect("SOL BuyWithLimit equal limit Ok");

    // Missing seller ATA at the derived address: the full seller share is claimed.
    let t_claim = token_id_from_parts(NAMESPACE, 12);
    mint_passport(ctx, owner, t_claim, passport_cfg, gw_cfg).await;
    send(
        ctx,
        open_direct_ix(
            owner.pubkey(),
            cfg,
            passport_cfg,
            t_claim,
            mint.pubkey().to_bytes(),
            0,
            [0; 32],
            PRICE,
            authority,
            Some(pay_pda),
        ),
        &[owner],
    )
    .await
    .unwrap();
    let escrow_c = escrow_pda(&fp_id(), &t_claim).0;
    let escrow_ata_c = associated_token_address(&escrow_c, &mint.pubkey());
    plant_token_account(ctx, escrow_ata_c, mint.pubkey(), escrow_c, 0).await;
    ctx.set_account(
        &seller_ata,
        &AccountSharedData::from(Account {
            lamports: 0,
            data: vec![],
            owner: solana_program::system_program::ID,
            executable: false,
            rent_epoch: 0,
        }),
    );
    let mut buy_claim = buy_native_ix(
        buyer.pubkey(),
        cfg,
        passport_cfg,
        t_claim,
        platform,
        owner.pubkey(),
        Pubkey::default(),
        buyer.pubkey(),
        ctx.payer.pubkey(),
        mint.pubkey().to_bytes(),
        PRICE,
    );
    buy_claim.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata_c, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(platform_ata, false, true),
        meta(claim_p, false, true),
        meta(cata_p, false, true),
        meta(seller_ata, false, true),
        meta(claim_s, false, true),
        meta(cata_s, false, true),
    ]);
    send(ctx, buy_claim, &[buyer])
        .await
        .expect("unreachable seller payout Ok");
    plant_token_account(ctx, seller_ata, mint.pubkey(), owner.pubkey(), 0).await;
    let withdraw = Instruction {
        program_id: fp_id(),
        accounts: vec![
            meta(owner.pubkey(), true, true),
            meta(claim_s, false, true),
            meta(cata_s, false, true),
            meta(seller_ata, false, true),
            meta(mint.pubkey(), false, false),
            meta(token_program(), false, false),
        ],
        data: borsh::to_vec(&FixedPriceIx::WithdrawClaim).unwrap(),
    };
    prove_rows(
        ctx,
        "kar-fixed-price",
        "WithdrawClaim",
        &withdraw,
        &[owner],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "InvalidSeeds",
            "IncorrectProgramId",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
    )
    .await;
    let stranger = Keypair::new();
    fund(ctx, &stranger.pubkey(), 1_000_000_000).await;
    refuse_stranger(
        ctx,
        withdraw.clone(),
        0,
        &stranger,
        &[owner],
        "WithdrawClaim stranger",
    )
    .await;
    send(ctx, withdraw, &[owner])
        .await
        .expect("WithdrawClaim returns Ok");

    // Agented token purchase carries the agent payout accounts.
    let agent = Keypair::new();
    let t_agent_tok = token_id_from_parts(NAMESPACE, 13);
    mint_passport(ctx, owner, t_agent_tok, passport_cfg, gw_cfg).await;
    send(
        ctx,
        grant_ix(
            owner.pubkey(),
            t_agent_tok,
            agent.pubkey(),
            mint.pubkey().to_bytes(),
            0,
            [0; 32],
            100,
            1,
            100,
            authority,
        ),
        &[owner],
    )
    .await
    .unwrap();
    send(
        ctx,
        open_from_mandate_ix(
            agent.pubkey(),
            cfg,
            passport_cfg,
            t_agent_tok,
            0,
            [0; 32],
            PRICE,
            authority,
            Some(pay_pda),
        ),
        &[&agent],
    )
    .await
    .expect("agent token OpenFromMandate Ok");
    let escrow_agent = escrow_pda(&fp_id(), &t_agent_tok).0;
    let escrow_ata_agent = associated_token_address(&escrow_agent, &mint.pubkey());
    plant_token_account(ctx, escrow_ata_agent, mint.pubkey(), escrow_agent, 0).await;
    let agent_ata = associated_token_address(&agent.pubkey(), &mint.pubkey());
    plant_token_account(ctx, agent_ata, mint.pubkey(), agent.pubkey(), 0).await;
    mint_to(ctx, mint.pubkey(), buyer_ata.pubkey(), 50_000_000).await;
    let mut agent_buy = buy_native_ix(
        buyer.pubkey(),
        cfg,
        passport_cfg,
        t_agent_tok,
        platform,
        owner.pubkey(),
        agent.pubkey(),
        buyer.pubkey(),
        ctx.payer.pubkey(),
        mint.pubkey().to_bytes(),
        PRICE,
    );
    agent_buy.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata_agent, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(platform_ata, false, true),
        meta(claim_pda(&fp_id(), &platform, &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&fp_id(), &platform, &mint.pubkey()).0, false, true),
        meta(seller_ata, false, true),
        meta(claim_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
        meta(agent_ata, false, true),
        meta(claim_pda(&fp_id(), &agent.pubkey(), &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&fp_id(), &agent.pubkey(), &mint.pubkey()).0, false, true),
    ]);
    let mut agent_needles = token_buy_needles().to_vec();
    agent_needles.extend(["InvalidSeeds", "InvalidSeeds", "InvalidSeeds"]);
    let mut agent_programs = token_buy_programs().to_vec();
    agent_programs.extend([
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
    ]);
    prove_rows_form(
        ctx,
        "kar-fixed-price",
        "BuyWithLimit",
        &agent_buy,
        &[buyer],
        &agent_needles,
        &agent_programs,
        ListForm::TokenLot { agent: true },
    )
    .await;
    send(ctx, agent_buy, &[buyer])
        .await
        .expect("agent token BuyWithLimit Ok");

    let _ = (claim_a, cata_a, pay_pda);
}

fn kargain_price_amount(fiat: u64, decimals: u8) -> u64 {
    let reading_price = 15_000_000_000i64;
    let feed = reading_price as u128;
    let amount = (u128::from(fiat) * 10u128.pow(u32::from(decimals))) / feed;
    amount as u64
}

#[tokio::test]
async fn fixed_price_named_callers_refuse_another_signer() {
    let mut ctx = setup().await;
    let owner = Keypair::new();
    let guardian = Keypair::new();
    let stranger = Keypair::new();
    fund(&mut ctx, &guardian.pubkey(), 1_000_000_000).await;
    fund(&mut ctx, &stranger.pubkey(), 1_000_000_000).await;
    let platform = ctx.payer.pubkey();
    let (cfg, passport_cfg, gw_cfg) = boot(&mut ctx, &owner, platform, guardian.pubkey()).await;
    let authority = ctx.payer.pubkey();
    refuse_other_signer(
        &mut ctx,
        Instruction {
            program_id: fp_id(),
            accounts: vec![meta(guardian.pubkey(), true, false), meta(cfg, false, true)],
            data: borsh::to_vec(&FixedPriceIx::Pause).unwrap(),
        },
        0,
        &stranger,
        &[],
        "NotGuardian",
        "Pause stranger",
    )
    .await;
    let token_id = token_id_from_parts(NAMESPACE, 1);
    mint_passport(&mut ctx, &owner, token_id, passport_cfg, gw_cfg).await;
    refuse_other_signer(
        &mut ctx,
        open_direct_ix(
            owner.pubkey(),
            cfg,
            passport_cfg,
            token_id,
            [0; 32],
            0,
            [0; 32],
            PRICE,
            authority,
            None,
        ),
        0,
        &stranger,
        &[],
        "NotPassportOwner",
        "OpenDirect stranger",
    )
    .await;
}

async fn plant_layout(
    ctx: &mut ProgramTestContext,
    key: Pubkey,
    mint: Pubkey,
    authority: Pubkey,
    state: u8,
) {
    let mut data = vec![0u8; 165];
    data[0..32].copy_from_slice(mint.as_ref());
    data[32..64].copy_from_slice(authority.as_ref());
    data[108] = state;
    let rent = ctx
        .banks_client
        .get_rent()
        .await
        .unwrap()
        .minimum_balance(165);
    ctx.set_account(
        &key,
        &AccountSharedData::from(Account {
            lamports: rent,
            data,
            owner: token_program(),
            executable: false,
            rent_epoch: 0,
        }),
    );
}

#[tokio::test]
async fn token_addresses_refuse_or_claim() {
    let mut ctx = setup().await;
    let owner = Keypair::new();
    let buyer = Keypair::new();
    let guardian = Keypair::new();
    fund(&mut ctx, &buyer.pubkey(), 20_000_000_000).await;
    fund(&mut ctx, &guardian.pubkey(), 1_000_000_000).await;
    let platform = ctx.payer.pubkey();
    let (cfg, passport_cfg, gw_cfg) = boot(&mut ctx, &owner, platform, guardian.pubkey()).await;
    let authority = ctx.payer.pubkey();
    let mint = Keypair::new();
    create_mint(&mut ctx, &mint, 6).await;
    let (pay_pda, _) = payment_token_pda(&fp_id(), &mint.pubkey().to_bytes());
    send(
        &mut ctx,
        Instruction {
            program_id: fp_id(),
            accounts: vec![
                meta(authority, true, false),
                meta(cfg, false, false),
                meta(mint.pubkey(), false, false),
                meta(pay_pda, false, true),
                system_meta(),
                meta(authority, true, true),
            ],
            data: borsh::to_vec(&FixedPriceIx::ApprovePaymentToken {
                price_program: [0; 32],
                feed_id: [0; 32],
                staleness_tolerance: 0,
                max_confidence_bps: 0,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let buyer_ata = Keypair::new();
    create_token_account(&mut ctx, &buyer_ata, mint.pubkey(), buyer.pubkey()).await;
    mint_to(&mut ctx, mint.pubkey(), buyer_ata.pubkey(), 50_000_000).await;
    let platform_ata = associated_token_address(&platform, &mint.pubkey());
    let seller_ata = associated_token_address(&owner.pubkey(), &mint.pubkey());
    plant_token_account(&mut ctx, platform_ata, mint.pubkey(), platform, 0).await;
    plant_token_account(&mut ctx, seller_ata, mint.pubkey(), owner.pubkey(), 0).await;

    async fn open_lot(
        ctx: &mut ProgramTestContext,
        owner: &Keypair,
        cfg: Pubkey,
        passport_cfg: Pubkey,
        gw_cfg: Pubkey,
        mint: Pubkey,
        pay_pda: Pubkey,
        seq: u128,
    ) -> ([u8; 32], Pubkey) {
        let token_id = token_id_from_parts(NAMESPACE, seq);
        mint_passport(ctx, owner, token_id, passport_cfg, gw_cfg).await;
        let payer = ctx.payer.pubkey();
        send(
            ctx,
            open_direct_ix(
                owner.pubkey(),
                cfg,
                passport_cfg,
                token_id,
                mint.to_bytes(),
                0,
                [0; 32],
                PRICE,
                payer,
                Some(pay_pda),
            ),
            &[owner],
        )
        .await
        .unwrap();
        let escrow = escrow_pda(&fp_id(), &token_id).0;
        let escrow_ata = associated_token_address(&escrow, &mint);
        plant_token_account(ctx, escrow_ata, mint, escrow, 0).await;
        (token_id, escrow_ata)
    }

    fn buy_token(
        buyer: Pubkey,
        cfg: Pubkey,
        passport_cfg: Pubkey,
        token_id: [u8; 32],
        platform: Pubkey,
        seller: Pubkey,
        payer: Pubkey,
        buyer_ata: Pubkey,
        escrow_ata: Pubkey,
        mint: Pubkey,
        platform_ata: Pubkey,
        seller_ata: Pubkey,
    ) -> Instruction {
        let mut buy = buy_native_ix(
            buyer,
            cfg,
            passport_cfg,
            token_id,
            platform,
            seller,
            Pubkey::default(),
            buyer,
            payer,
            mint.to_bytes(),
            PRICE,
        );
        buy.accounts.extend([
            meta(buyer_ata, false, true),
            meta(escrow_ata, false, true),
            meta(mint, false, false),
            meta(token_program(), false, false),
            meta(platform_ata, false, true),
            meta(claim_pda(&fp_id(), &platform, &mint).0, false, true),
            meta(claim_ata_pda(&fp_id(), &platform, &mint).0, false, true),
            meta(seller_ata, false, true),
            meta(claim_pda(&fp_id(), &seller, &mint).0, false, true),
            meta(claim_ata_pda(&fp_id(), &seller, &mint).0, false, true),
        ]);
        buy
    }

    // Escrow at another address, mint and authority right: refused.
    let (t1, _) = open_lot(
        &mut ctx, &owner, cfg, passport_cfg, gw_cfg, mint.pubkey(), pay_pda, 1u128,
    )
    .await;
    let foreign_escrow = Keypair::new();
    let escrow1 = escrow_pda(&fp_id(), &t1).0;
    create_token_account(&mut ctx, &foreign_escrow, mint.pubkey(), escrow1).await;
        let before = token_amount(&mut ctx, buyer_ata.pubkey()).await;
    let payer = ctx.payer.pubkey();
    let err = send(
        &mut ctx,
        buy_token(
            buyer.pubkey(),
            cfg,
            passport_cfg,
            t1,
            platform,
            owner.pubkey(),
            payer,
            buyer_ata.pubkey(),
            foreign_escrow.pubkey(),
            mint.pubkey(),
            platform_ata,
            seller_ata,
        ),
        &[&buyer],
    )
    .await
    .unwrap_err();
    assert!(err.contains("InvalidSeeds"), "{err}");
    assert_eq!(token_amount(&mut ctx, buyer_ata.pubkey()).await, before);

    // Payout at another address, mint and authority right: refused.
    let foreign_seller = Keypair::new();
    create_token_account(&mut ctx, &foreign_seller, mint.pubkey(), owner.pubkey()).await;
    let escrow_ata1 = associated_token_address(&escrow1, &mint.pubkey());
    let err = send(
        &mut ctx,
        buy_token(
            buyer.pubkey(),
            cfg,
            passport_cfg,
            t1,
            platform,
            owner.pubkey(),
            payer,
            buyer_ata.pubkey(),
            escrow_ata1,
            mint.pubkey(),
            platform_ata,
            foreign_seller.pubkey(),
        ),
        &[&buyer],
    )
    .await
    .unwrap_err();
    assert!(err.contains("InvalidSeeds"), "{err}");
    assert_eq!(token_amount(&mut ctx, buyer_ata.pubkey()).await, before);

    let seller_share = PRICE - (PRICE * 100 / 10_000);
    for (seq, kind) in [(2u128, "missing"), (3, "frozen"), (4, "uninit"), (5, "authority")] {
        let (token_id, escrow_ata) = open_lot(
            &mut ctx, &owner, cfg, passport_cfg, gw_cfg, mint.pubkey(), pay_pda, seq,
        )
        .await;
        match kind {
            "missing" => ctx.set_account(
                &seller_ata,
                &AccountSharedData::from(Account {
                    lamports: 0,
                    data: vec![],
                    owner: solana_program::system_program::ID,
                    executable: false,
                    rent_epoch: 0,
                }),
            ),
            "frozen" => plant_layout(&mut ctx, seller_ata, mint.pubkey(), owner.pubkey(), 2).await,
            "uninit" => plant_layout(&mut ctx, seller_ata, mint.pubkey(), owner.pubkey(), 0).await,
            _ => plant_layout(&mut ctx, seller_ata, mint.pubkey(), buyer.pubkey(), 1).await,
        }
        send(
            &mut ctx,
            buy_token(
                buyer.pubkey(),
                cfg,
                passport_cfg,
                token_id,
                platform,
                owner.pubkey(),
                payer,
                buyer_ata.pubkey(),
                escrow_ata,
                mint.pubkey(),
                platform_ata,
                seller_ata,
            ),
            &[&buyer],
        )
        .await
        .unwrap_or_else(|e| panic!("{kind} seller payout: {e}"));
        let claim = claim_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0;
        let acc = ctx.banks_client.get_account(claim).await.unwrap().unwrap();
        let amount = u64::from_le_bytes(acc.data[8 + 32 + 32..8 + 32 + 32 + 8].try_into().unwrap());
        assert_eq!(amount, seller_share, "{kind} claim is the full seller share");
        // Withdraw so the next case starts from an empty claim.
        plant_token_account(&mut ctx, seller_ata, mint.pubkey(), owner.pubkey(), 0).await;
        send(
            &mut ctx,
            Instruction {
                program_id: fp_id(),
                accounts: vec![
                    meta(owner.pubkey(), true, true),
                    meta(claim, false, true),
                    meta(claim_ata_pda(&fp_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
                    meta(seller_ata, false, true),
                    meta(mint.pubkey(), false, false),
                    meta(token_program(), false, false),
                ],
                data: borsh::to_vec(&FixedPriceIx::WithdrawClaim).unwrap(),
            },
            &[&owner],
        )
        .await
        .unwrap();
    }

    let agent = Keypair::new();
    let t_man = token_id_from_parts(NAMESPACE, 6);
    mint_passport(&mut ctx, &owner, t_man, passport_cfg, gw_cfg).await;
    send(
        &mut ctx,
        grant_ix(
            owner.pubkey(),
            t_man,
            agent.pubkey(),
            mint.pubkey().to_bytes(),
            0,
            [0; 32],
            100,
            1,
            100,
            authority,
        ),
        &[&owner],
    )
    .await
    .unwrap();
    let open_m = open_from_mandate_ix(
        agent.pubkey(),
        cfg,
        passport_cfg,
        t_man,
        0,
        [0; 32],
        PRICE,
        authority,
        Some(pay_pda),
    );
    prove_rows_form(
        &mut ctx,
        "kar-fixed-price",
        "OpenFromMandate",
        &open_m,
        &[&agent],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "SourceUnanswerable",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
        ],
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(&mut ctx, open_m, &[&agent])
        .await
        .expect("token OpenFromMandate Ok");
}
