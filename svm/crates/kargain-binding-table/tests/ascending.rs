//! kar-ascending binding-table and caller proofs.

use kar_ascending::ix::{
    auction_pda, hold_pda, payment_token_pda, AscendingIx, MIN_DURATION, MIN_PROTECTION_WINDOW,
};
use kar_passport::challenge::challenge_pda_for;
use kar_passport::instruction::PassportIx;
use kar_passport::seeds::{asset_pda, config_pda as passport_config_pda, state_pda};
use kar_passport::state::token_id_from_parts;
use kar_pro_pass::instruction::PassIx;
use kar_pro_pass::seeds::{
    config_pda as pass_config_pda, freeze_pda as pass_freeze, pass_asset_pda, pass_meta_pda,
};
use kar_pro_staking::instruction::StakingIx;
use kar_pro_staking::seeds::{config_pda as staking_config_pda, stake_pda};
use kargain_binding_table::adr::{adr_instructions, manifest_instructions};
use kargain_binding_table::harness::{
    add_core, add_spl_token, associated_token_address, meta, plant_token_account, prove_retired,
    prove_rows, prove_rows_form, refuse_other_signer, refuse_stranger, send, system_meta, ListForm,
};
use kargain_bonded_challenge::challenge_pda;
use kargain_claimable_payouts::{claim_ata_pda, claim_pda, escrow_pda};
use kargain_consignment_base::{
    config_pda as asc_config_pda, consignment_pda, custody_authority_pda, mandate_pda,
    passport_binding_pda,
};
use kargain_encumbrance::{derive_encumbrance_answer_pda, INTENT_LEAVE_CHAIN, INTENT_OPEN_CONSIGNMENT};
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
const RESERVE: u64 = 1_000_000;
const BOND: u64 = 100_000;

fn asc_id() -> Pubkey {
    Pubkey::new_from_array([0x64; 32])
}
fn passport_id() -> Pubkey {
    Pubkey::new_from_array([0x61; 32])
}
fn gateway_id() -> Pubkey {
    Pubkey::new_from_array([0x62; 32])
}
fn staking_id() -> Pubkey {
    Pubkey::new_from_array([0x51; 32])
}
fn pass_id() -> Pubkey {
    Pubkey::new_from_array([0x52; 32])
}
fn token_program() -> Pubkey {
    Pubkey::new_from_array([
        6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133,
        237, 95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169,
    ])
}

fn answer(token_id: &[u8; 32], intent: u8) -> Pubkey {
    derive_encumbrance_answer_pda(&asc_id(), b"ans", token_id, intent)
        .unwrap()
        .0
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
        "kar_ascending",
        asc_id(),
        processor!(kar_ascending::process_instruction),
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
    pt.add_program(
        "kar_pro_staking",
        staking_id(),
        processor!(kar_pro_staking::process_instruction),
    );
    pt.add_program(
        "kar_pro_pass",
        pass_id(),
        processor!(kar_pro_pass::process_instruction),
    );
    add_core(&mut pt);
    add_spl_token(&mut pt);
    pt.start_with_context().await
}

async fn add_delegate(ctx: &mut ProgramTestContext, owner: &Keypair, asset: Pubkey, custody: Pubkey) {
    let mut builder = AddPluginV1Builder::new();
    builder
        .asset(asset)
        .payer(ctx.payer.pubkey())
        .authority(Some(owner.pubkey()))
        .plugin(Plugin::TransferDelegate(TransferDelegate {}))
        .init_authority(PluginAuthority::Address { address: custody });
    send(ctx, builder.instruction(), &[owner]).await.unwrap();
}

async fn mint_and_verify(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    verifier: &Keypair,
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
    send(
        ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(passport_cfg, false, false),
                meta(asset, false, false),
                meta(state, false, true),
                meta(stake_pda(&staking_id(), &verifier.pubkey().to_bytes()).0, false, false),
                meta(verifier.pubkey(), true, false),
            ],
            data: borsh::to_vec(&PassportIx::VerifyPassport { token_id }).unwrap(),
        },
        &[verifier],
    )
    .await
    .unwrap();
    add_delegate(ctx, owner, asset, custody_authority_pda(&asc_id()).0).await;
    (asset, state)
}

struct Boot {
    cfg: Pubkey,
    passport_cfg: Pubkey,
    gw_cfg: Pubkey,
    binding: Pubkey,
    authority: Pubkey,
    platform: Pubkey,
    forfeit: Pubkey,
}

async fn boot(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    seller: &Keypair,
    judge: &Keypair,
    agent: &Keypair,
    guardian: &Keypair,
    forfeit: Pubkey,
) -> Boot {
    let authority = ctx.payer.pubkey();
    for kp in [owner, seller, judge, agent, guardian] {
        fund(ctx, &kp.pubkey(), 20_000_000_000).await;
    }
    let (pass_cfg, _) = pass_config_pda(&pass_id());
    send(
        ctx,
        Instruction {
            program_id: pass_id(),
            accounts: vec![meta(pass_cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&PassIx::Initialize {
                staking_program: staking_id().to_bytes(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let (stake_cfg, _) = staking_config_pda(&staking_id());
    send(
        ctx,
        Instruction {
            program_id: staking_id(),
            accounts: vec![meta(stake_cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&StakingIx::Initialize {
                pass_program: pass_id().to_bytes(),
                min_stake_lamports: 1,
                min_stake_floor_lamports: 1,
                unbonding_period_secs: 1,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    for v in [owner, seller, judge, agent] {
        let wallet = v.pubkey().to_bytes();
        send(
            ctx,
            Instruction {
                program_id: staking_id(),
                accounts: vec![
                    meta(stake_cfg, false, false),
                    meta(stake_pda(&staking_id(), &wallet).0, false, true),
                    meta(v.pubkey(), true, true),
                    meta(pass_id(), false, false),
                    meta(pass_cfg, false, true),
                    meta(pass_asset_pda(&pass_id(), &wallet).0, false, true),
                    meta(pass_meta_pda(&pass_id(), &wallet).0, false, true),
                    meta(pass_freeze(&pass_id()).0, false, false),
                    meta(mpl_core::ID, false, false),
                    system_meta(),
                ],
                data: borsh::to_vec(&StakingIx::Join {
                    amount: 1_000_000,
                    category: 0,
                    name: "n".into(),
                    metadata_uri: "u".into(),
                })
                .unwrap(),
            },
            &[v],
        )
        .await
        .unwrap();
    }

    let (passport_cfg, _) = passport_config_pda(&passport_id());
    send(
        ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![meta(passport_cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&PassportIx::Initialize {
                namespace: NAMESPACE,
                local_eid: 40168,
                endpoint_program: [0x33; 32],
                dispute_deposit: 1_000_000,
                staking_program: staking_id().to_bytes(),
                forfeit_recipient: forfeit.to_bytes(),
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

    let platform = ctx.payer.pubkey();
    let (cfg, _) = asc_config_pda(&asc_id());
    let init = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(authority, true, true),
            meta(cfg, false, true),
            meta(authority, true, false),
            meta(platform, false, false),
            meta(guardian.pubkey(), false, false),
            meta(forfeit, false, false),
            system_meta(),
        ],
        data: borsh::to_vec(&AscendingIx::InitConfig {
            platform_fee_bps: 100,
            challenge_bond: BOND,
            challenge_window: 60,
            staking_program: staking_id().to_bytes(),
        })
        .unwrap(),
    };
    prove_rows(
        ctx,
        "kar-ascending",
        "InitConfig",
        &init,
        &[],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "NotEnoughSigners",
            "",
            "",
            "",
            "IncorrectProgramId",
        ],
        &[None, Some("IncorrectProgramId"), None, None, None, None, None],
    )
    .await;
    send(ctx, init, &[]).await.expect("InitConfig returns Ok");

    let (binding, _) = passport_binding_pda(&asc_id());
    let stranger = Keypair::new();
    fund(ctx, &stranger.pubkey(), 1_000_000_000).await;
    let bind = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(authority, true, false),
            meta(cfg, false, false),
            meta(binding, false, true),
            meta(passport_id(), false, false),
            system_meta(),
            meta(authority, true, true),
        ],
        data: borsh::to_vec(&AscendingIx::BindPassportProgram).unwrap(),
    };
    prove_rows(
        ctx,
        "kar-ascending",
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
                program_id: asc_id().to_bytes(),
                seed_prefix: b"ans".to_vec(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let _ = owner;
    Boot {
        cfg,
        passport_cfg,
        gw_cfg,
        binding,
        authority,
        platform,
        forfeit,
    }
}

fn grant_ix(owner: Pubkey, token_id: [u8; 32], agent: Pubkey, payer: Pubkey) -> Instruction {
    Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(owner, true, false),
            meta(passport_binding_pda(&asc_id()).0, false, false),
            meta(asset_pda(&passport_id(), &token_id).0, false, false),
            meta(mandate_pda(&asc_id(), &token_id).0, false, true),
            meta(consignment_pda(&asc_id(), &token_id).0, false, false),
            meta(custody_authority_pda(&asc_id()).0, false, false),
            system_meta(),
            meta(payer, true, true),
        ],
        data: borsh::to_vec(&AscendingIx::Grant {
            token_id,
            agent: agent.to_bytes(),
            expiry: u64::MAX,
            asset_mint: [0; 32],
            denom_kind: 0,
            currency_code: [0; 32],
            floor: 1,
            form: 0,
            commission_bps: 0,
        })
        .unwrap(),
    }
}

fn open_direct_ix(
    seller: Pubkey,
    cfg: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    payer: Pubkey,
    payment_token: Option<Pubkey>,
    asset_mint: [u8; 32],
) -> Instruction {
    let mut accounts = vec![meta(seller, true, false), meta(cfg, false, false)];
    if let Some(pt) = payment_token {
        accounts.push(meta(pt, false, false));
    }
    accounts.extend([
        meta(passport_binding_pda(&asc_id()).0, false, false),
        meta(passport_cfg, false, false),
        meta(asset_pda(&passport_id(), &token_id).0, false, true),
        meta(challenge_pda_for(&passport_id(), &token_id).0, false, false),
        meta(answer(&token_id, INTENT_OPEN_CONSIGNMENT), false, false),
        meta(state_pda(&passport_id(), &token_id).0, false, false),
        meta(consignment_pda(&asc_id(), &token_id).0, false, true),
        meta(custody_authority_pda(&asc_id()).0, false, false),
        system_meta(),
        meta(payer, true, true),
        meta(mpl_core::ID, false, false),
        meta(stake_pda(&staking_id(), &seller.to_bytes()).0, false, false),
        meta(staking_id(), false, false),
        meta(auction_pda(&asc_id(), &token_id).0, false, true),
    ]);
    Instruction {
        program_id: asc_id(),
        accounts,
        data: borsh::to_vec(&AscendingIx::OpenAscendingDirect {
            token_id,
            asset_mint,
            reserve: RESERVE,
            duration: MIN_DURATION,
            protection_window: MIN_PROTECTION_WINDOW,
        })
        .unwrap(),
    }
}

fn open_from_mandate_ix(
    agent: Pubkey,
    cfg: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    payer: Pubkey,
) -> Instruction {
    Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(agent, true, false),
            meta(cfg, false, false),
            meta(mandate_pda(&asc_id(), &token_id).0, false, false),
            meta(passport_binding_pda(&asc_id()).0, false, false),
            meta(passport_cfg, false, false),
            meta(asset_pda(&passport_id(), &token_id).0, false, true),
            meta(challenge_pda_for(&passport_id(), &token_id).0, false, false),
            meta(answer(&token_id, INTENT_OPEN_CONSIGNMENT), false, false),
            meta(state_pda(&passport_id(), &token_id).0, false, false),
            meta(consignment_pda(&asc_id(), &token_id).0, false, true),
            meta(custody_authority_pda(&asc_id()).0, false, false),
            system_meta(),
            meta(payer, true, true),
            meta(mpl_core::ID, false, false),
            meta(stake_pda(&staking_id(), &agent.to_bytes()).0, false, false),
            meta(staking_id(), false, false),
            meta(auction_pda(&asc_id(), &token_id).0, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::OpenAscendingFromMandate {
            token_id,
            reserve: RESERVE,
            duration: MIN_DURATION,
            protection_window: MIN_PROTECTION_WINDOW,
        })
        .unwrap(),
    }
}

fn bid_native_ix(bidder: Pubkey, cfg: Pubkey, token_id: [u8; 32], payer: Pubkey, amount: u64) -> Instruction {
    Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(bidder, true, true),
            meta(cfg, false, false),
            meta(consignment_pda(&asc_id(), &token_id).0, false, true),
            meta(auction_pda(&asc_id(), &token_id).0, false, true),
            meta(hold_pda(&asc_id(), &token_id).0, false, false),
            meta(escrow_pda(&asc_id(), &token_id).0, false, true),
            system_meta(),
            meta(payer, true, true),
        ],
        data: borsh::to_vec(&AscendingIx::Bid { token_id, amount }).unwrap(),
    }
}

fn settle_native_ix(
    caller: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    buyer: Pubkey,
    payer: Pubkey,
) -> Instruction {
    Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(caller, false, false),
            meta(consignment_pda(&asc_id(), &token_id).0, false, false),
            meta(auction_pda(&asc_id(), &token_id).0, false, true),
            meta(hold_pda(&asc_id(), &token_id).0, false, true),
            meta(passport_binding_pda(&asc_id()).0, false, false),
            meta(passport_cfg, false, false),
            meta(asset_pda(&passport_id(), &token_id).0, false, true),
            meta(custody_authority_pda(&asc_id()).0, false, false),
            meta(buyer, false, true),
            meta(escrow_pda(&asc_id(), &token_id).0, false, false),
            system_meta(),
            meta(payer, true, true),
            meta(mpl_core::ID, false, false),
            meta(answer(&token_id, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&token_id, INTENT_OPEN_CONSIGNMENT), false, true),
        ],
        data: borsh::to_vec(&AscendingIx::Settle { token_id }).unwrap(),
    }
}

fn hold_exit_ix(
    ix: AscendingIx,
    caller: Pubkey,
    caller_signer: bool,
    cfg: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    platform: Pubkey,
    seller: Pubkey,
    agent: Pubkey,
    payer: Pubkey,
    funder: Pubkey,
) -> Instruction {
    Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(caller, caller_signer, false),
            meta(cfg, false, false),
            meta(consignment_pda(&asc_id(), &token_id).0, false, true),
            meta(hold_pda(&asc_id(), &token_id).0, false, true),
            meta(challenge_pda(&asc_id(), &token_id).0, false, false),
            meta(escrow_pda(&asc_id(), &token_id).0, false, true),
            meta(platform, false, true),
            meta(seller, false, true),
            meta(agent, false, true),
            system_meta(),
            meta(payer, true, true),
            meta(passport_binding_pda(&asc_id()).0, false, false),
            meta(passport_cfg, false, false),
            meta(answer(&token_id, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&token_id, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(funder, false, true),
        ],
        data: borsh::to_vec(&ix).unwrap(),
    }
}

fn confirm_ix(
    buyer: Pubkey,
    cfg: Pubkey,
    passport_cfg: Pubkey,
    token_id: [u8; 32],
    platform: Pubkey,
    seller: Pubkey,
    payer: Pubkey,
    funder: Pubkey,
) -> Instruction {
    hold_exit_ix(
        AscendingIx::ConfirmReceipt { token_id },
        buyer,
        true,
        cfg,
        passport_cfg,
        token_id,
        platform,
        seller,
        Pubkey::default(),
        payer,
        funder,
    )
}

async fn end_auction(ctx: &mut ProgramTestContext, cfg: Pubkey, token_id: [u8; 32]) {
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(ctx.payer.pubkey(), true, false),
                meta(cfg, false, false),
                meta(auction_pda(&asc_id(), &token_id).0, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::ForceAuctionEndsAt { token_id, ends_at: 1 }).unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
}

async fn open_native_lot(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    verifier: &Keypair,
    boot: &Boot,
    token_id: [u8; 32],
) {
    mint_and_verify(ctx, owner, verifier, token_id, boot.passport_cfg, boot.gw_cfg).await;
    send(
        ctx,
        open_direct_ix(
            owner.pubkey(),
            boot.cfg,
            boot.passport_cfg,
            token_id,
            boot.authority,
            None,
            [0; 32],
        ),
        &[owner],
    )
    .await
    .expect("OpenAscendingDirect Ok");
}

async fn bid_and_hold(
    ctx: &mut ProgramTestContext,
    boot: &Boot,
    bidder: &Keypair,
    token_id: [u8; 32],
) {
    send(
        ctx,
        bid_native_ix(
            bidder.pubkey(),
            boot.cfg,
            token_id,
            boot.authority,
            RESERVE,
        ),
        &[bidder],
    )
    .await
    .expect("Bid Ok");
    end_auction(ctx, boot.cfg, token_id).await;
    send(
        ctx,
        settle_native_ix(
            boot.authority,
            boot.passport_cfg,
            token_id,
            bidder.pubkey(),
            boot.authority,
        ),
        &[],
    )
    .await
    .expect("Settle Ok");
}

fn open_needles() -> [&'static str; 16] {
    [
        "NotEnoughSigners",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "SourceUnanswerable",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "IncorrectProgramId",
        "NotEnoughSigners",
        "IncorrectProgramId",
        "SourceUnanswerable",
        "IncorrectProgramId",
        "InvalidSeeds",
    ]
}
fn open_programs() -> [Option<&'static str>; 16] {
    [
        None,
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("SourceUnanswerable"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        None,
        None,
        None,
        Some("SourceUnanswerable"),
        None,
        Some("IncorrectProgramId"),
    ]
}

fn settle_needles() -> [&'static str; 15] {
    [
        "",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidAccountData",
        "InvalidSeeds",
        "IncorrectProgramId",
        "NotEnoughSigners",
        "IncorrectProgramId",
        "InvalidSeeds",
        "InvalidSeeds",
    ]
}
fn settle_programs() -> [Option<&'static str>; 15] {
    [
        None,
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        None,
        Some("IncorrectProgramId"),
        None,
        None,
        None,
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
    ]
}

fn exit_needles_buyer() -> [&'static str; 16] {
    [
        "NotEnoughSigners",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "WrongPlatformRecipient",
        "WrongSellerRecipient",
        "WrongAgentRecipient",
        "IncorrectProgramId",
        "NotEnoughSigners",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "WrongAnswerFunder",
    ]
}
fn exit_needles_anyone() -> [&'static str; 16] {
    [
        "",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "WrongPlatformRecipient",
        "WrongSellerRecipient",
        "WrongAgentRecipient",
        "IncorrectProgramId",
        "NotEnoughSigners",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "WrongAnswerFunder",
    ]
}
fn exit_programs() -> [Option<&'static str>; 16] {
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
        system_instruction::create_account(&ctx.payer.pubkey(), &mint.pubkey(), rent, 82, &token_program()),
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

async fn create_token_account(ctx: &mut ProgramTestContext, account: &Keypair, mint: Pubkey, owner: Pubkey) {
    let rent = ctx.banks_client.get_rent().await.unwrap().minimum_balance(165);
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

#[tokio::test]
async fn ascending_every_row() {
    assert_eq!(
        adr_instructions("kar-ascending"),
        manifest_instructions("kar-ascending")
    );
    let mut ctx = setup().await;
    let owner = Keypair::new();
    let seller = Keypair::new();
    let judge = Keypair::new();
    let agent = Keypair::new();
    let bidder = Keypair::new();
    let bidder2 = Keypair::new();
    let guardian = Keypair::new();
    let forfeit = Pubkey::new_from_array([0x44; 32]);
    fund(&mut ctx, &bidder.pubkey(), 20_000_000_000).await;
    fund(&mut ctx, &bidder2.pubkey(), 20_000_000_000).await;
    fund(&mut ctx, &forfeit, 10_000_000).await;
    let boot = boot(
        &mut ctx,
        &owner,
        &seller,
        &judge,
        &agent,
        &guardian,
        forfeit,
    )
    .await;
    let stranger = Keypair::new();
    fund(&mut ctx, &stranger.pubkey(), 1_000_000_000).await;

    for (name, data) in [
        (
            "CreateAsset",
            borsh::to_vec(&AscendingIx::CreateAsset { token_id: [1; 32] }).unwrap(),
        ),
        (
            "ApproveEscrow",
            borsh::to_vec(&AscendingIx::ApproveEscrow { token_id: [1; 32] }).unwrap(),
        ),
        (
            "SetMayOpen",
            borsh::to_vec(&AscendingIx::SetMayOpen {
                token_id: [1; 32],
                allowed: true,
            })
            .unwrap(),
        ),
        (
            "SetVerified",
            borsh::to_vec(&AscendingIx::SetVerified {
                token_id: [1; 32],
                verified: true,
            })
            .unwrap(),
        ),
        (
            "SetSelfEncumbrance",
            borsh::to_vec(&AscendingIx::SetSelfEncumbrance { registered: true }).unwrap(),
        ),
        (
            "ForceAssetOwner",
            borsh::to_vec(&AscendingIx::ForceAssetOwner {
                token_id: [1; 32],
                owner: [0; 32],
            })
            .unwrap(),
        ),
    ] {
        prove_retired(
            &mut ctx,
            Instruction {
                program_id: asc_id(),
                accounts: vec![],
                data,
            },
            &[],
            "HarnessInstructionRetired",
            name,
        )
        .await;
    }
    prove_retired(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![],
            data: borsh::to_vec(&AscendingIx::OpenDirect {
                token_id: [1; 32],
                asset_mint: [0; 32],
                denom_kind: 0,
                currency_code: [0; 32],
                price: 1,
            })
            .unwrap(),
        },
        &[],
        "AscendingOpenPath",
        "OpenDirect",
    )
    .await;
    prove_retired(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![],
            data: borsh::to_vec(&AscendingIx::OpenFromMandate {
                token_id: [1; 32],
                denom_kind: 0,
                currency_code: [0; 32],
                price: 1,
            })
            .unwrap(),
        },
        &[],
        "AscendingOpenPath",
        "OpenFromMandate",
    )
    .await;
    prove_retired(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![],
            data: borsh::to_vec(&AscendingIx::SetPrice {
                token_id: [1; 32],
                new_price: 1,
            })
            .unwrap(),
        },
        &[],
        "TermsFixed",
        "SetPrice",
    )
    .await;

    let pause = Instruction {
        program_id: asc_id(),
        accounts: vec![meta(guardian.pubkey(), true, false), meta(boot.cfg, false, true)],
        data: borsh::to_vec(&AscendingIx::Pause).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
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
        program_id: asc_id(),
        accounts: vec![meta(boot.authority, true, false), meta(boot.cfg, false, true)],
        data: borsh::to_vec(&AscendingIx::Unpause).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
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

    let set_bond = Instruction {
        program_id: asc_id(),
        accounts: vec![meta(boot.authority, true, false), meta(boot.cfg, false, true)],
        data: borsh::to_vec(&AscendingIx::SetChallengeBond { challenge_bond: BOND }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
        "SetChallengeBond",
        &set_bond,
        &[],
        &["NotEnoughSigners", "InvalidSeeds"],
        &[None, Some("IncorrectProgramId")],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_bond.clone(),
        0,
        &stranger,
        &[],
        "SetChallengeBond stranger",
    )
    .await;
    send(&mut ctx, set_bond, &[])
        .await
        .expect("SetChallengeBond returns Ok");

    let mint_kp = Keypair::new();
    create_mint(&mut ctx, &mint_kp, 6).await;
    let (pay_pda, _) = payment_token_pda(&asc_id(), &mint_kp.pubkey().to_bytes());
    let approve = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, true, false),
            meta(boot.cfg, false, false),
            meta(mint_kp.pubkey(), false, false),
            meta(pay_pda, false, true),
            system_meta(),
            meta(boot.authority, true, true),
        ],
        data: borsh::to_vec(&AscendingIx::ApprovePaymentToken).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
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
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, true, false),
            meta(boot.cfg, false, false),
            meta(pay_pda, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::RevokePaymentToken {
            mint: mint_kp.pubkey().to_bytes(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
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
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(boot.authority, true, false),
                meta(boot.cfg, false, false),
                meta(mint_kp.pubkey(), false, false),
                meta(pay_pda, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::ApprovePaymentToken).unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let t_grant = token_id_from_parts(NAMESPACE, 1);
    mint_and_verify(
        &mut ctx,
        &owner,
        &seller,
        t_grant,
        boot.passport_cfg,
        boot.gw_cfg,
    )
    .await;
    let grant = grant_ix(owner.pubkey(), t_grant, agent.pubkey(), boot.authority);
    prove_rows(
        &mut ctx,
        "kar-ascending",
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
            "NotEnoughSigners",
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
        program_id: asc_id(),
        accounts: vec![
            meta(owner.pubkey(), true, false),
            meta(boot.binding, false, false),
            meta(asset_pda(&passport_id(), &t_grant).0, false, false),
            meta(mandate_pda(&asc_id(), &t_grant).0, false, true),
            meta(consignment_pda(&asc_id(), &t_grant).0, false, false),
        ],
        data: borsh::to_vec(&AscendingIx::Revoke { token_id: t_grant }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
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

    let t_main = token_id_from_parts(NAMESPACE, 2);
    mint_and_verify(
        &mut ctx,
        &owner,
        &seller,
        t_main,
        boot.passport_cfg,
        boot.gw_cfg,
    )
    .await;
    let open = open_direct_ix(
        owner.pubkey(),
        boot.cfg,
        boot.passport_cfg,
        t_main,
        boot.authority,
        None,
        [0; 32],
    );
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "OpenAscendingDirect",
        &open,
        &[&owner],
        &open_needles(),
        &open_programs(),
        ListForm::NativeLot,
    )
    .await;
    refuse_stranger(
        &mut ctx,
        open.clone(),
        0,
        &stranger,
        &[&owner],
        "OpenAscendingDirect every-row stranger",
    )
    .await;
    send(&mut ctx, open, &[&owner])
        .await
        .expect("OpenAscendingDirect returns Ok");

    let first = bid_native_ix(
        bidder.pubkey(),
        boot.cfg,
        t_main,
        boot.authority,
        RESERVE,
    );
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "Bid",
        &first,
        &[&bidder],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
        ],
        ListForm::NativeFirstBid,
    )
    .await;
    send(&mut ctx, first, &[&bidder])
        .await
        .expect("first Bid returns Ok");

    let mut outbid = bid_native_ix(
        bidder2.pubkey(),
        boot.cfg,
        t_main,
        boot.authority,
        RESERVE + RESERVE * 300 / 10_000 + 1,
    );
    outbid
        .accounts
        .push(meta(bidder.pubkey(), false, true));
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "Bid",
        &outbid,
        &[&bidder2],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidAccountData",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
        ],
        ListForm::NativeOutbid,
    )
    .await;
    send(&mut ctx, outbid, &[&bidder2])
        .await
        .expect("outbid Bid returns Ok");

    let force_end = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, true, false),
            meta(boot.cfg, false, false),
            meta(auction_pda(&asc_id(), &t_main).0, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::ForceAuctionEndsAt {
            token_id: t_main,
            ends_at: 1,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
        "ForceAuctionEndsAt",
        &force_end,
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
        force_end.clone(),
        0,
        &stranger,
        &[],
        "ForceAuctionEndsAt stranger",
    )
    .await;
    send(&mut ctx, force_end, &[])
        .await
        .expect("ForceAuctionEndsAt returns Ok");

    let settle = settle_native_ix(
        boot.authority,
        boot.passport_cfg,
        t_main,
        bidder2.pubkey(),
        boot.authority,
    );
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "Settle",
        &settle,
        &[],
        &settle_needles(),
        &settle_programs(),
        ListForm::NativeLot,
    )
    .await;
    send(&mut ctx, settle, &[])
        .await
        .expect("Settle returns Ok");

    let confirm = confirm_ix(
        bidder2.pubkey(),
        boot.cfg,
        boot.passport_cfg,
        t_main,
        boot.platform,
        owner.pubkey(),
        boot.authority,
        boot.authority,
    );
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "ConfirmReceipt",
        &confirm,
        &[&bidder2],
        &exit_needles_buyer(),
        &exit_programs(),
        ListForm::NativeLot,
    )
    .await;
    refuse_stranger(
        &mut ctx,
        confirm.clone(),
        0,
        &stranger,
        &[&bidder2],
        "ConfirmReceipt stranger",
    )
    .await;
    send(&mut ctx, confirm, &[&bidder2])
        .await
        .expect("ConfirmReceipt returns Ok");

    // WithdrawChallenge
    let t_wd = token_id_from_parts(NAMESPACE, 3);
    open_native_lot(&mut ctx, &owner, &seller, &boot, t_wd).await;
    bid_and_hold(&mut ctx, &boot, &bidder, t_wd).await;
    let open_ch = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(bidder.pubkey(), true, true),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_wd).0, false, false),
            meta(hold_pda(&asc_id(), &t_wd).0, false, true),
            meta(challenge_pda(&asc_id(), &t_wd).0, false, true),
            system_meta(),
            meta(boot.authority, true, true),
        ],
        data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_wd }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
        "OpenChallenge",
        &open_ch,
        &[&bidder],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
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
        open_ch.clone(),
        0,
        &stranger,
        &[&bidder],
        "OpenChallenge stranger",
    )
    .await;
    send(&mut ctx, open_ch, &[&bidder])
        .await
        .expect("OpenChallenge returns Ok");
    let withdraw_ch = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(bidder.pubkey(), true, true),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_wd).0, false, false),
            meta(hold_pda(&asc_id(), &t_wd).0, false, true),
            meta(challenge_pda(&asc_id(), &t_wd).0, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::WithdrawChallenge { token_id: t_wd }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
        "WithdrawChallenge",
        &withdraw_ch,
        &[&bidder],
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
        withdraw_ch.clone(),
        0,
        &stranger,
        &[&bidder],
        "WithdrawChallenge stranger",
    )
    .await;
    send(&mut ctx, withdraw_ch, &[&bidder])
        .await
        .expect("WithdrawChallenge returns Ok");
    send(
        &mut ctx,
        confirm_ix(
            bidder.pubkey(),
            boot.cfg,
            boot.passport_cfg,
            t_wd,
            boot.platform,
            owner.pubkey(),
            boot.authority,
            boot.authority,
        ),
        &[&bidder],
    )
    .await
    .expect("Confirm after withdraw");

    // JudgeChallenge rejected
    let t_judge = token_id_from_parts(NAMESPACE, 4);
    open_native_lot(&mut ctx, &owner, &seller, &boot, t_judge).await;
    bid_and_hold(&mut ctx, &boot, &bidder, t_judge).await;
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_judge).0, false, false),
                meta(hold_pda(&asc_id(), &t_judge).0, false, true),
                meta(challenge_pda(&asc_id(), &t_judge).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_judge }).unwrap(),
        },
        &[&bidder],
    )
    .await
    .unwrap();
    let judge_ix = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(judge.pubkey(), true, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_judge).0, false, true),
            meta(hold_pda(&asc_id(), &t_judge).0, false, true),
            meta(challenge_pda(&asc_id(), &t_judge).0, false, true),
            meta(boot.forfeit, false, true),
            meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
            meta(staking_id(), false, false),
            meta(escrow_pda(&asc_id(), &t_judge).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(Pubkey::default(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_judge, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_judge, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::JudgeChallenge {
            token_id: t_judge,
            outcome: 1,
        })
        .unwrap(),
    };
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "JudgeChallenge",
        &judge_ix,
        &[&judge],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "SourceUnanswerable",
            "IncorrectProgramId",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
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
            None,
            Some("SourceUnanswerable"),
            None,
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        ListForm::NativeLot,
    )
    .await;
    refuse_stranger(
        &mut ctx,
        judge_ix.clone(),
        0,
        &stranger,
        &[&judge],
        "JudgeChallenge stranger",
    )
    .await;
    send(&mut ctx, judge_ix, &[&judge])
        .await
        .expect("JudgeChallenge returns Ok");

    // ConcludeChallenge
    let t_con = token_id_from_parts(NAMESPACE, 5);
    open_native_lot(&mut ctx, &owner, &seller, &boot, t_con).await;
    bid_and_hold(&mut ctx, &boot, &bidder, t_con).await;
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_con).0, false, false),
                meta(hold_pda(&asc_id(), &t_con).0, false, true),
                meta(challenge_pda(&asc_id(), &t_con).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_con }).unwrap(),
        },
        &[&bidder],
    )
    .await
    .unwrap();
    let mut clock = ctx.banks_client.get_sysvar::<Clock>().await.unwrap();
    clock.unix_timestamp += 61;
    ctx.set_sysvar(&clock);
    let conclude = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, false, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_con).0, false, true),
            meta(hold_pda(&asc_id(), &t_con).0, false, true),
            meta(challenge_pda(&asc_id(), &t_con).0, false, true),
            meta(boot.forfeit, false, true),
            meta(escrow_pda(&asc_id(), &t_con).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(Pubkey::default(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_con, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_con, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::ConcludeChallenge { token_id: t_con }).unwrap(),
    };
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "ConcludeChallenge",
        &conclude,
        &[],
        &[
            "",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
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
            None,
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        ListForm::NativeLot,
    )
    .await;
    send(&mut ctx, conclude, &[])
        .await
        .expect("ConcludeChallenge returns Ok");

    // CompleteReversal
    let t_rev = token_id_from_parts(NAMESPACE, 6);
    open_native_lot(&mut ctx, &owner, &seller, &boot, t_rev).await;
    bid_and_hold(&mut ctx, &boot, &bidder, t_rev).await;
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_rev).0, false, false),
                meta(hold_pda(&asc_id(), &t_rev).0, false, true),
                meta(challenge_pda(&asc_id(), &t_rev).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_rev }).unwrap(),
        },
        &[&bidder],
    )
    .await
    .unwrap();
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(judge.pubkey(), true, false),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_rev).0, false, true),
                meta(hold_pda(&asc_id(), &t_rev).0, false, true),
                meta(challenge_pda(&asc_id(), &t_rev).0, false, true),
                meta(bidder.pubkey(), false, true),
                meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
                meta(staking_id(), false, false),
                meta(escrow_pda(&asc_id(), &t_rev).0, false, true),
                meta(boot.platform, false, true),
                meta(owner.pubkey(), false, true),
                meta(Pubkey::default(), false, true),
                system_meta(),
                meta(boot.authority, true, true),
                meta(boot.binding, false, false),
                meta(boot.passport_cfg, false, false),
                meta(answer(&t_rev, INTENT_LEAVE_CHAIN), false, true),
                meta(answer(&t_rev, INTENT_OPEN_CONSIGNMENT), false, true),
                meta(boot.authority, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::JudgeChallenge {
                token_id: t_rev,
                outcome: 0,
            })
            .unwrap(),
        },
        &[&judge],
    )
    .await
    .expect("Judge upheld");
    let complete = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(bidder.pubkey(), true, true),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_rev).0, false, true),
            meta(hold_pda(&asc_id(), &t_rev).0, false, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(asset_pda(&passport_id(), &t_rev).0, false, true),
            meta(owner.pubkey(), false, false),
            meta(escrow_pda(&asc_id(), &t_rev).0, false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(mpl_core::ID, false, false),
            meta(answer(&t_rev, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_rev, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::CompleteReversal { token_id: t_rev }).unwrap(),
    };
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "CompleteReversal",
        &complete,
        &[&bidder],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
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
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        ListForm::NativeLot,
    )
    .await;
    refuse_stranger(
        &mut ctx,
        complete.clone(),
        0,
        &stranger,
        &[&bidder],
        "CompleteReversal stranger",
    )
    .await;
    send(&mut ctx, complete, &[&bidder])
        .await
        .expect("CompleteReversal returns Ok");

    // AbandonReversal
    let t_ab = token_id_from_parts(NAMESPACE, 7);
    open_native_lot(&mut ctx, &owner, &seller, &boot, t_ab).await;
    bid_and_hold(&mut ctx, &boot, &bidder, t_ab).await;
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_ab).0, false, false),
                meta(hold_pda(&asc_id(), &t_ab).0, false, true),
                meta(challenge_pda(&asc_id(), &t_ab).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_ab }).unwrap(),
        },
        &[&bidder],
    )
    .await
    .unwrap();
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(judge.pubkey(), true, false),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_ab).0, false, true),
                meta(hold_pda(&asc_id(), &t_ab).0, false, true),
                meta(challenge_pda(&asc_id(), &t_ab).0, false, true),
                meta(bidder.pubkey(), false, true),
                meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
                meta(staking_id(), false, false),
                meta(escrow_pda(&asc_id(), &t_ab).0, false, true),
                meta(boot.platform, false, true),
                meta(owner.pubkey(), false, true),
                meta(Pubkey::default(), false, true),
                system_meta(),
                meta(boot.authority, true, true),
                meta(boot.binding, false, false),
                meta(boot.passport_cfg, false, false),
                meta(answer(&t_ab, INTENT_LEAVE_CHAIN), false, true),
                meta(answer(&t_ab, INTENT_OPEN_CONSIGNMENT), false, true),
                meta(boot.authority, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::JudgeChallenge {
                token_id: t_ab,
                outcome: 0,
            })
            .unwrap(),
        },
        &[&judge],
    )
    .await
    .unwrap();
    let force_hold = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, true, false),
            meta(boot.cfg, false, false),
            meta(hold_pda(&asc_id(), &t_ab).0, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::ForceHoldClock {
            token_id: t_ab,
            protection_ends_at: 0,
            frozen_remaining: 0,
            abandonment_deadline: 1,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
        "ForceHoldClock",
        &force_hold,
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
        force_hold.clone(),
        0,
        &stranger,
        &[],
        "ForceHoldClock stranger",
    )
    .await;
    send(&mut ctx, force_hold, &[])
        .await
        .expect("ForceHoldClock returns Ok");
    let abandon = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, false, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_ab).0, false, true),
            meta(hold_pda(&asc_id(), &t_ab).0, false, true),
            meta(escrow_pda(&asc_id(), &t_ab).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(Pubkey::default(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_ab, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_ab, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::AbandonReversal { token_id: t_ab }).unwrap(),
    };
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "AbandonReversal",
        &abandon,
        &[],
        &[
            "",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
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
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        ListForm::NativeLot,
    )
    .await;
    send(&mut ctx, abandon, &[])
        .await
        .expect("AbandonReversal returns Ok");

    // ReleaseFunds
    let t_rel = token_id_from_parts(NAMESPACE, 8);
    open_native_lot(&mut ctx, &owner, &seller, &boot, t_rel).await;
    bid_and_hold(&mut ctx, &boot, &bidder, t_rel).await;
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(boot.authority, true, false),
                meta(boot.cfg, false, false),
                meta(hold_pda(&asc_id(), &t_rel).0, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::ForceHoldClock {
                token_id: t_rel,
                protection_ends_at: 1,
                frozen_remaining: 0,
                abandonment_deadline: u64::MAX,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let release = hold_exit_ix(
        AscendingIx::ReleaseFunds { token_id: t_rel },
        boot.authority,
        false,
        boot.cfg,
        boot.passport_cfg,
        t_rel,
        boot.platform,
        owner.pubkey(),
        Pubkey::default(),
        boot.authority,
        boot.authority,
    );
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "ReleaseFunds",
        &release,
        &[],
        &exit_needles_anyone(),
        &exit_programs(),
        ListForm::NativeLot,
    )
    .await;
    send(&mut ctx, release, &[])
        .await
        .expect("ReleaseFunds returns Ok");

    // OpenAscendingFromMandate
    let t_man = token_id_from_parts(NAMESPACE, 9);
    mint_and_verify(
        &mut ctx,
        &owner,
        &seller,
        t_man,
        boot.passport_cfg,
        boot.gw_cfg,
    )
    .await;
    send(
        &mut ctx,
        grant_ix(owner.pubkey(), t_man, agent.pubkey(), boot.authority),
        &[&owner],
    )
    .await
    .unwrap();
    let from_m = open_from_mandate_ix(
        agent.pubkey(),
        boot.cfg,
        boot.passport_cfg,
        t_man,
        boot.authority,
    );
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "OpenAscendingFromMandate",
        &from_m,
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
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "SourceUnanswerable",
            "IncorrectProgramId",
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
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            Some("SourceUnanswerable"),
            None,
            Some("IncorrectProgramId"),
        ],
        ListForm::NativeLot,
    )
    .await;
    refuse_stranger(
        &mut ctx,
        from_m.clone(),
        0,
        &stranger,
        &[&agent],
        "OpenAscendingFromMandate stranger",
    )
    .await;
    send(&mut ctx, from_m, &[&agent])
        .await
        .expect("OpenAscendingFromMandate returns Ok");
    bid_and_hold(&mut ctx, &boot, &bidder, t_man).await;
    send(
        &mut ctx,
        hold_exit_ix(
            AscendingIx::ConfirmReceipt { token_id: t_man },
            bidder.pubkey(),
            true,
            boot.cfg,
            boot.passport_cfg,
            t_man,
            boot.platform,
            owner.pubkey(),
            agent.pubkey(),
            boot.authority,
            boot.authority,
        ),
        &[&bidder],
    )
    .await
    .unwrap();

    // Token lot: first bid, outbid, settle, confirm, claim
    let buyer_ata = Keypair::new();
    let buyer2_ata = Keypair::new();
    let bidder_payout = associated_token_address(&bidder.pubkey(), &mint_kp.pubkey());
    let platform_ata = associated_token_address(&boot.platform, &mint_kp.pubkey());
    let seller_ata = associated_token_address(&owner.pubkey(), &mint_kp.pubkey());
    create_token_account(&mut ctx, &buyer_ata, mint_kp.pubkey(), bidder.pubkey()).await;
    create_token_account(&mut ctx, &buyer2_ata, mint_kp.pubkey(), bidder2.pubkey()).await;
    plant_token_account(&mut ctx, bidder_payout, mint_kp.pubkey(), bidder.pubkey(), 0).await;
    plant_token_account(&mut ctx, platform_ata, mint_kp.pubkey(), boot.platform, 0).await;
    plant_token_account(&mut ctx, seller_ata, mint_kp.pubkey(), owner.pubkey(), 0).await;
    mint_to(&mut ctx, mint_kp.pubkey(), buyer_ata.pubkey(), 50_000_000).await;
    mint_to(&mut ctx, mint_kp.pubkey(), buyer2_ata.pubkey(), 50_000_000).await;

    let t_tok = token_id_from_parts(NAMESPACE, 10);
    mint_and_verify(
        &mut ctx,
        &owner,
        &seller,
        t_tok,
        boot.passport_cfg,
        boot.gw_cfg,
    )
    .await;
    let open_tok = open_direct_ix(
        owner.pubkey(),
        boot.cfg,
        boot.passport_cfg,
        t_tok,
        boot.authority,
        Some(pay_pda),
        mint_kp.pubkey().to_bytes(),
    );
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "OpenAscendingDirect",
        &open_tok,
        &[&owner],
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
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "SourceUnanswerable",
            "IncorrectProgramId",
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
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            Some("SourceUnanswerable"),
            None,
            Some("IncorrectProgramId"),
        ],
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(&mut ctx, open_tok, &[&owner])
        .await
        .expect("token OpenAscendingDirect Ok");

    let escrow = escrow_pda(&asc_id(), &t_tok).0;
    let escrow_ata = associated_token_address(&escrow, &mint_kp.pubkey());
    plant_token_account(&mut ctx, escrow_ata, mint_kp.pubkey(), escrow, 0).await;
    let mut first_tok = bid_native_ix(
        bidder.pubkey(),
        boot.cfg,
        t_tok,
        boot.authority,
        RESERVE,
    );
    first_tok.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata, false, true),
        meta(mint_kp.pubkey(), false, false),
        meta(token_program(), false, false),
    ]);
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "Bid",
        &first_tok,
        &[&bidder],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidAccountData",
            "IncorrectProgramId",
        ],
        &[
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        ListForm::TokenFirstBid,
    )
    .await;
    send(&mut ctx, first_tok, &[&bidder])
        .await
        .expect("token first Bid Ok");

    let claim_prev = claim_pda(&asc_id(), &bidder.pubkey(), &mint_kp.pubkey()).0;
    let cata_prev = claim_ata_pda(&asc_id(), &bidder.pubkey(), &mint_kp.pubkey()).0;
    let mut out_tok = bid_native_ix(
        bidder2.pubkey(),
        boot.cfg,
        t_tok,
        boot.authority,
        RESERVE + RESERVE * 300 / 10_000 + 1,
    );
    out_tok.accounts.extend([
        meta(buyer2_ata.pubkey(), false, true),
        meta(escrow_ata, false, true),
        meta(mint_kp.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(bidder.pubkey(), false, true),
        meta(bidder_payout, false, true),
        meta(claim_prev, false, true),
        meta(cata_prev, false, true),
    ]);
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "Bid",
        &out_tok,
        &[&bidder2],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidAccountData",
            "IncorrectProgramId",
            "InvalidAccountData",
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
            Some("IncorrectProgramId"),
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
        ],
        ListForm::TokenOutbid,
    )
    .await;
    send(&mut ctx, out_tok, &[&bidder2])
        .await
        .expect("token outbid Ok");
    end_auction(&mut ctx, boot.cfg, t_tok).await;
    let mut settle_tok = settle_native_ix(
        boot.authority,
        boot.passport_cfg,
        t_tok,
        bidder2.pubkey(),
        boot.authority,
    );
    settle_tok
        .accounts
        .push(meta(escrow_ata, false, false));
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "Settle",
        &settle_tok,
        &[],
        &[
            "",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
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
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
        ],
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(&mut ctx, settle_tok, &[])
        .await
        .expect("token Settle Ok");

    let claim_p = claim_pda(&asc_id(), &boot.platform, &mint_kp.pubkey()).0;
    let claim_s = claim_pda(&asc_id(), &owner.pubkey(), &mint_kp.pubkey()).0;
    let cata_p = claim_ata_pda(&asc_id(), &boot.platform, &mint_kp.pubkey()).0;
    let cata_s = claim_ata_pda(&asc_id(), &owner.pubkey(), &mint_kp.pubkey()).0;
    let mut confirm_tok = confirm_ix(
        bidder2.pubkey(),
        boot.cfg,
        boot.passport_cfg,
        t_tok,
        boot.platform,
        owner.pubkey(),
        boot.authority,
        boot.authority,
    );
    confirm_tok.accounts.extend([
        meta(escrow_ata, false, true),
        meta(mint_kp.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(platform_ata, false, true),
        meta(claim_p, false, true),
        meta(cata_p, false, true),
        meta(seller_ata, false, true),
        meta(claim_s, false, true),
        meta(cata_s, false, true),
    ]);
    prove_rows_form(
        &mut ctx,
        "kar-ascending",
        "ConfirmReceipt",
        &confirm_tok,
        &[&bidder2],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
            "InvalidSeeds",
            "InvalidAccountData",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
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
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
        ],
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(&mut ctx, confirm_tok, &[&bidder2])
        .await
        .expect("token ConfirmReceipt Ok");

    // Unreachable seller payout creates a claim; dest ATA then exists for withdraw.
    let t_claim = token_id_from_parts(NAMESPACE, 11);
    mint_and_verify(
        &mut ctx,
        &owner,
        &seller,
        t_claim,
        boot.passport_cfg,
        boot.gw_cfg,
    )
    .await;
    send(
        &mut ctx,
        open_direct_ix(
            owner.pubkey(),
            boot.cfg,
            boot.passport_cfg,
            t_claim,
            boot.authority,
            Some(pay_pda),
            mint_kp.pubkey().to_bytes(),
        ),
        &[&owner],
    )
    .await
    .unwrap();
    let escrow_c = escrow_pda(&asc_id(), &t_claim).0;
    let escrow_ata_c = associated_token_address(&escrow_c, &mint_kp.pubkey());
    plant_token_account(&mut ctx, escrow_ata_c, mint_kp.pubkey(), escrow_c, 0).await;
    let mut bid_c = bid_native_ix(
        bidder.pubkey(),
        boot.cfg,
        t_claim,
        boot.authority,
        RESERVE,
    );
    bid_c.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata_c, false, true),
        meta(mint_kp.pubkey(), false, false),
        meta(token_program(), false, false),
    ]);
    send(&mut ctx, bid_c, &[&bidder]).await.unwrap();
    end_auction(&mut ctx, boot.cfg, t_claim).await;
    let mut settle_c = settle_native_ix(
        boot.authority,
        boot.passport_cfg,
        t_claim,
        bidder.pubkey(),
        boot.authority,
    );
    settle_c
        .accounts
        .push(meta(escrow_ata_c, false, false));
    send(&mut ctx, settle_c, &[]).await.unwrap();
    // Missing seller ATA at the derived address: payout becomes a claim.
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
    let mut confirm_c = confirm_ix(
        bidder.pubkey(),
        boot.cfg,
        boot.passport_cfg,
        t_claim,
        boot.platform,
        owner.pubkey(),
        boot.authority,
        boot.authority,
    );
    confirm_c.accounts.extend([
        meta(escrow_ata_c, false, true),
        meta(mint_kp.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(platform_ata, false, true),
        meta(claim_p, false, true),
        meta(cata_p, false, true),
        meta(seller_ata, false, true),
        meta(claim_s, false, true),
        meta(cata_s, false, true),
    ]);
    send(&mut ctx, confirm_c, &[&bidder])
        .await
        .expect("unreachable seller payout Ok");
    plant_token_account(&mut ctx, seller_ata, mint_kp.pubkey(), owner.pubkey(), 0).await;
    let withdraw_claim = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(owner.pubkey(), true, true),
            meta(claim_s, false, true),
            meta(cata_s, false, true),
            meta(seller_ata, false, true),
            meta(mint_kp.pubkey(), false, false),
            meta(token_program(), false, false),
        ],
        data: borsh::to_vec(&AscendingIx::WithdrawClaim).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
        "WithdrawClaim",
        &withdraw_claim,
        &[&owner],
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
    refuse_stranger(
        &mut ctx,
        withdraw_claim.clone(),
        0,
        &stranger,
        &[&owner],
        "WithdrawClaim stranger",
    )
    .await;
    send(&mut ctx, withdraw_claim, &[&owner])
        .await
        .expect("WithdrawClaim returns Ok");

    let set_guardian = Instruction {
        program_id: asc_id(),
        accounts: vec![meta(boot.authority, true, false), meta(boot.cfg, false, true)],
        data: borsh::to_vec(&AscendingIx::SetGuardian {
            new_guardian: guardian.pubkey().to_bytes(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-ascending",
        "SetGuardian",
        &set_guardian,
        &[],
        &["NotEnoughSigners", "InvalidSeeds"],
        &[None, Some("IncorrectProgramId")],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_guardian.clone(),
        0,
        &stranger,
        &[],
        "SetGuardian stranger",
    )
    .await;
    send(&mut ctx, set_guardian, &[])
        .await
        .expect("SetGuardian returns Ok");

    prove_token_exit_rows(
        &mut ctx,
        &owner,
        &seller,
        &judge,
        &agent,
        &bidder,
        &boot,
        &mint_kp,
        pay_pda,
    )
    .await;

    let _ = (
        AccountSharedData::default(),
        seller.pubkey(),
        INTENT_LEAVE_CHAIN,
    );
}

#[tokio::test]
async fn ascending_named_callers_refuse_another_signer() {
    let mut ctx = setup().await;
    let owner = Keypair::new();
    let seller = Keypair::new();
    let judge = Keypair::new();
    let agent = Keypair::new();
    let guardian = Keypair::new();
    let stranger = Keypair::new();
    let boot = boot(
        &mut ctx,
        &owner,
        &seller,
        &judge,
        &agent,
        &guardian,
        Pubkey::new_from_array([0x44; 32]),
    )
    .await;
    fund(&mut ctx, &stranger.pubkey(), 1_000_000_000).await;
    refuse_other_signer(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![meta(guardian.pubkey(), true, false), meta(boot.cfg, false, true)],
            data: borsh::to_vec(&AscendingIx::Pause).unwrap(),
        },
        0,
        &stranger,
        &[],
        "NotGuardian",
        "Pause stranger",
    )
    .await;
    let token_id = token_id_from_parts(NAMESPACE, 1);
    mint_and_verify(
        &mut ctx,
        &owner,
        &seller,
        token_id,
        boot.passport_cfg,
        boot.gw_cfg,
    )
    .await;
    refuse_other_signer(
        &mut ctx,
        open_direct_ix(
            owner.pubkey(),
            boot.cfg,
            boot.passport_cfg,
            token_id,
            boot.authority,
            None,
            [0; 32],
        ),
        0,
        &stranger,
        &[],
        "SourceUnanswerable",
        "OpenAscendingDirect stranger",
    )
    .await;
}

async fn token_amount(ctx: &mut ProgramTestContext, account: Pubkey) -> u64 {
    let acc = ctx.banks_client.get_account(account).await.unwrap().unwrap();
    u64::from_le_bytes(acc.data[64..72].try_into().unwrap())
}

#[tokio::test]
async fn multi_bid_auction_pays_and_reverses_in_full() {
    let mut ctx = setup().await;
    let owner = Keypair::new();
    let seller = Keypair::new();
    let judge = Keypair::new();
    let agent = Keypair::new();
    let bidder = Keypair::new();
    let bidder2 = Keypair::new();
    let bidder3 = Keypair::new();
    let guardian = Keypair::new();
    let forfeit = Pubkey::new_from_array([0x44; 32]);
    fund(&mut ctx, &bidder.pubkey(), 20_000_000_000).await;
    fund(&mut ctx, &bidder2.pubkey(), 20_000_000_000).await;
    fund(&mut ctx, &bidder3.pubkey(), 20_000_000_000).await;
    fund(&mut ctx, &forfeit, 10_000_000).await;
    let boot = boot(
        &mut ctx, &owner, &seller, &judge, &agent, &guardian, forfeit,
    )
    .await;

    let mint = Keypair::new();
    create_mint(&mut ctx, &mint, 6).await;
    let (pay_pda, _) = payment_token_pda(&asc_id(), &mint.pubkey().to_bytes());
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(boot.authority, true, false),
                meta(boot.cfg, false, false),
                meta(mint.pubkey(), false, false),
                meta(pay_pda, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::ApprovePaymentToken).unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let pull1 = Keypair::new();
    let pull2 = Keypair::new();
    let pull3 = Keypair::new();
    create_token_account(&mut ctx, &pull1, mint.pubkey(), bidder.pubkey()).await;
    create_token_account(&mut ctx, &pull2, mint.pubkey(), bidder2.pubkey()).await;
    create_token_account(&mut ctx, &pull3, mint.pubkey(), bidder3.pubkey()).await;
    mint_to(&mut ctx, mint.pubkey(), pull1.pubkey(), 50_000_000).await;
    mint_to(&mut ctx, mint.pubkey(), pull2.pubkey(), 50_000_000).await;
    mint_to(&mut ctx, mint.pubkey(), pull3.pubkey(), 50_000_000).await;
    let pay1 = associated_token_address(&bidder.pubkey(), &mint.pubkey());
    let pay2 = associated_token_address(&bidder2.pubkey(), &mint.pubkey());
    let pay3 = associated_token_address(&bidder3.pubkey(), &mint.pubkey());
    let platform_ata = associated_token_address(&boot.platform, &mint.pubkey());
    let seller_ata = associated_token_address(&owner.pubkey(), &mint.pubkey());
    for (key, auth) in [
        (pay1, bidder.pubkey()),
        (pay2, bidder2.pubkey()),
        (pay3, bidder3.pubkey()),
        (platform_ata, boot.platform),
        (seller_ata, owner.pubkey()),
    ] {
        plant_token_account(&mut ctx, key, mint.pubkey(), auth, 0).await;
    }

    let step = |high: u64| high + high * 300 / 10_000 + 1;
    let bid1 = RESERVE;
    let bid2 = step(bid1);
    let bid3 = step(bid2);

    async fn open_token_lot(
        ctx: &mut ProgramTestContext,
        owner: &Keypair,
        seller: &Keypair,
        boot: &Boot,
        mint: Pubkey,
        pay_pda: Pubkey,
        seq: u128,
    ) -> ([u8; 32], Pubkey) {
        let token_id = token_id_from_parts(NAMESPACE, seq);
        mint_and_verify(ctx, owner, seller, token_id, boot.passport_cfg, boot.gw_cfg).await;
        send(
            ctx,
            open_direct_ix(
                owner.pubkey(),
                boot.cfg,
                boot.passport_cfg,
                token_id,
                boot.authority,
                Some(pay_pda),
                mint.to_bytes(),
            ),
            &[owner],
        )
        .await
        .unwrap();
        let escrow = escrow_pda(&asc_id(), &token_id).0;
        let escrow_ata = associated_token_address(&escrow, &mint);
        plant_token_account(ctx, escrow_ata, mint, escrow, 0).await;
        (token_id, escrow_ata)
    }

    let (t_pay, escrow_pay) = open_token_lot(
        &mut ctx, &owner, &seller, &boot, mint.pubkey(), pay_pda, 1,
    )
    .await;
    let mut first = bid_native_ix(bidder.pubkey(), boot.cfg, t_pay, boot.authority, bid1);
    first.accounts.extend([
        meta(pull1.pubkey(), false, true),
        meta(escrow_pay, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
    ]);
    send(&mut ctx, first, &[&bidder]).await.unwrap();
    let mut second = bid_native_ix(bidder2.pubkey(), boot.cfg, t_pay, boot.authority, bid2);
    second.accounts.extend([
        meta(pull2.pubkey(), false, true),
        meta(escrow_pay, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(bidder.pubkey(), false, true),
        meta(pay1, false, true),
        meta(claim_pda(&asc_id(), &bidder.pubkey(), &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&asc_id(), &bidder.pubkey(), &mint.pubkey()).0, false, true),
    ]);
    send(&mut ctx, second, &[&bidder2]).await.unwrap();
    let mut third = bid_native_ix(bidder3.pubkey(), boot.cfg, t_pay, boot.authority, bid3);
    third.accounts.extend([
        meta(pull3.pubkey(), false, true),
        meta(escrow_pay, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(bidder2.pubkey(), false, true),
        meta(pay2, false, true),
        meta(claim_pda(&asc_id(), &bidder2.pubkey(), &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&asc_id(), &bidder2.pubkey(), &mint.pubkey()).0, false, true),
    ]);
    send(&mut ctx, third, &[&bidder3]).await.unwrap();
    assert_eq!(token_amount(&mut ctx, escrow_pay).await, bid3);
    assert_eq!(token_amount(&mut ctx, pay1).await, bid1);
    assert_eq!(token_amount(&mut ctx, pay2).await, bid2);

    end_auction(&mut ctx, boot.cfg, t_pay).await;
    let mut settle = settle_native_ix(
        boot.authority,
        boot.passport_cfg,
        t_pay,
        bidder3.pubkey(),
        boot.authority,
    );
    settle.accounts.push(meta(escrow_pay, false, false));
    send(&mut ctx, settle, &[]).await.unwrap();
    assert_eq!(token_amount(&mut ctx, escrow_pay).await, bid3);
    let mut confirm = confirm_ix(
        bidder3.pubkey(),
        boot.cfg,
        boot.passport_cfg,
        t_pay,
        boot.platform,
        owner.pubkey(),
        boot.authority,
        boot.authority,
    );
    confirm.accounts.extend([
        meta(escrow_pay, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(platform_ata, false, true),
        meta(claim_pda(&asc_id(), &boot.platform, &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&asc_id(), &boot.platform, &mint.pubkey()).0, false, true),
        meta(seller_ata, false, true),
        meta(claim_pda(&asc_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&asc_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
    ]);
    send(&mut ctx, confirm, &[&bidder3]).await.unwrap();
    let platform_got = token_amount(&mut ctx, platform_ata).await;
    let seller_got = token_amount(&mut ctx, seller_ata).await;
    assert_eq!(platform_got + seller_got, bid3);
    assert_eq!(token_amount(&mut ctx, escrow_pay).await, 0);

    let (t_rev, escrow_rev) = open_token_lot(
        &mut ctx, &owner, &seller, &boot, mint.pubkey(), pay_pda, 2,
    )
    .await;
    let mut first = bid_native_ix(bidder.pubkey(), boot.cfg, t_rev, boot.authority, bid1);
    first.accounts.extend([
        meta(pull1.pubkey(), false, true),
        meta(escrow_rev, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
    ]);
    send(&mut ctx, first, &[&bidder]).await.unwrap();
    let mut second = bid_native_ix(bidder2.pubkey(), boot.cfg, t_rev, boot.authority, bid2);
    second.accounts.extend([
        meta(pull2.pubkey(), false, true),
        meta(escrow_rev, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(bidder.pubkey(), false, true),
        meta(pay1, false, true),
        meta(claim_pda(&asc_id(), &bidder.pubkey(), &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&asc_id(), &bidder.pubkey(), &mint.pubkey()).0, false, true),
    ]);
    send(&mut ctx, second, &[&bidder2]).await.unwrap();
    let mut third = bid_native_ix(bidder3.pubkey(), boot.cfg, t_rev, boot.authority, bid3);
    third.accounts.extend([
        meta(pull3.pubkey(), false, true),
        meta(escrow_rev, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
        meta(bidder2.pubkey(), false, true),
        meta(pay2, false, true),
        meta(claim_pda(&asc_id(), &bidder2.pubkey(), &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&asc_id(), &bidder2.pubkey(), &mint.pubkey()).0, false, true),
    ]);
    send(&mut ctx, third, &[&bidder3]).await.unwrap();
    assert_eq!(token_amount(&mut ctx, escrow_rev).await, bid3);
    end_auction(&mut ctx, boot.cfg, t_rev).await;
    let mut settle = settle_native_ix(
        boot.authority,
        boot.passport_cfg,
        t_rev,
        bidder3.pubkey(),
        boot.authority,
    );
    settle.accounts.push(meta(escrow_rev, false, false));
    send(&mut ctx, settle, &[]).await.unwrap();
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder3.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_rev).0, false, false),
                meta(hold_pda(&asc_id(), &t_rev).0, false, true),
                meta(challenge_pda(&asc_id(), &t_rev).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_rev }).unwrap(),
        },
        &[&bidder3],
    )
    .await
    .unwrap();
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(judge.pubkey(), true, false),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_rev).0, false, true),
                meta(hold_pda(&asc_id(), &t_rev).0, false, true),
                meta(challenge_pda(&asc_id(), &t_rev).0, false, true),
                meta(bidder3.pubkey(), false, true),
                meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
                meta(staking_id(), false, false),
                meta(escrow_pda(&asc_id(), &t_rev).0, false, true),
                meta(boot.platform, false, true),
                meta(owner.pubkey(), false, true),
                meta(Pubkey::default(), false, true),
                system_meta(),
                meta(boot.authority, true, true),
                meta(boot.binding, false, false),
                meta(boot.passport_cfg, false, false),
                meta(answer(&t_rev, INTENT_LEAVE_CHAIN), false, true),
                meta(answer(&t_rev, INTENT_OPEN_CONSIGNMENT), false, true),
                meta(boot.authority, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::JudgeChallenge {
                token_id: t_rev,
                outcome: 0,
            })
            .unwrap(),
        },
        &[&judge],
    )
    .await
    .unwrap();
    let before = token_amount(&mut ctx, pay3).await;
    send(
        &mut ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder3.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_rev).0, false, true),
                meta(hold_pda(&asc_id(), &t_rev).0, false, true),
                meta(boot.binding, false, false),
                meta(boot.passport_cfg, false, false),
                meta(asset_pda(&passport_id(), &t_rev).0, false, true),
                meta(owner.pubkey(), false, false),
                meta(escrow_pda(&asc_id(), &t_rev).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
                meta(mpl_core::ID, false, false),
                meta(answer(&t_rev, INTENT_LEAVE_CHAIN), false, true),
                meta(answer(&t_rev, INTENT_OPEN_CONSIGNMENT), false, true),
                meta(boot.authority, false, true),
                meta(pay3, false, true),
                meta(escrow_rev, false, true),
                meta(mint.pubkey(), false, false),
                meta(token_program(), false, false),
                meta(claim_pda(&asc_id(), &bidder3.pubkey(), &mint.pubkey()).0, false, true),
                meta(claim_ata_pda(&asc_id(), &bidder3.pubkey(), &mint.pubkey()).0, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::CompleteReversal { token_id: t_rev }).unwrap(),
        },
        &[&bidder3],
    )
    .await
    .unwrap();
    assert_eq!(token_amount(&mut ctx, pay3).await, before + bid3);
    assert_eq!(token_amount(&mut ctx, escrow_rev).await, 0);
}

fn token_payout_needles() -> [&'static str; 9] {
    [
        "InvalidSeeds",
        "InvalidAccountData",
        "IncorrectProgramId",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
    ]
}
fn token_payout_programs() -> [Option<&'static str>; 9] {
    [
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
    ]
}

fn append_needles<const N: usize, const M: usize>(
    base: [&'static str; N],
    extra: [&'static str; M],
) -> Vec<&'static str> {
    let mut out = base.to_vec();
    out.extend(extra);
    out
}
fn append_programs<const N: usize, const M: usize>(
    base: [Option<&'static str>; N],
    extra: [Option<&'static str>; M],
) -> Vec<Option<&'static str>> {
    let mut out = base.to_vec();
    out.extend(extra);
    out
}

async fn open_token_hold(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    seller: &Keypair,
    bidder: &Keypair,
    boot: &Boot,
    mint: &Keypair,
    pay_pda: Pubkey,
    token_id: [u8; 32],
) -> Pubkey {
    mint_and_verify(ctx, owner, seller, token_id, boot.passport_cfg, boot.gw_cfg).await;
    send(
        ctx,
        open_direct_ix(
            owner.pubkey(),
            boot.cfg,
            boot.passport_cfg,
            token_id,
            boot.authority,
            Some(pay_pda),
            mint.pubkey().to_bytes(),
        ),
        &[owner],
    )
    .await
    .unwrap();
    let escrow = escrow_pda(&asc_id(), &token_id).0;
    let escrow_ata = associated_token_address(&escrow, &mint.pubkey());
    plant_token_account(ctx, escrow_ata, mint.pubkey(), escrow, 0).await;
    let buyer_ata = Keypair::new();
    create_token_account(ctx, &buyer_ata, mint.pubkey(), bidder.pubkey()).await;
    mint_to(ctx, mint.pubkey(), buyer_ata.pubkey(), 50_000_000).await;
    let mut bid = bid_native_ix(bidder.pubkey(), boot.cfg, token_id, boot.authority, RESERVE);
    bid.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
    ]);
    send(ctx, bid, &[bidder]).await.unwrap();
    end_auction(ctx, boot.cfg, token_id).await;
    let mut settle = settle_native_ix(
        boot.authority,
        boot.passport_cfg,
        token_id,
        bidder.pubkey(),
        boot.authority,
    );
    settle.accounts.push(meta(escrow_ata, false, false));
    send(ctx, settle, &[]).await.unwrap();
    escrow_ata
}

async fn open_agent_token_hold(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    seller: &Keypair,
    agent: &Keypair,
    bidder: &Keypair,
    boot: &Boot,
    mint: &Keypair,
    pay_pda: Pubkey,
    token_id: [u8; 32],
) -> Pubkey {
    mint_and_verify(ctx, owner, seller, token_id, boot.passport_cfg, boot.gw_cfg).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(owner.pubkey(), true, false),
                meta(passport_binding_pda(&asc_id()).0, false, false),
                meta(asset_pda(&passport_id(), &token_id).0, false, false),
                meta(mandate_pda(&asc_id(), &token_id).0, false, true),
                meta(consignment_pda(&asc_id(), &token_id).0, false, false),
                meta(custody_authority_pda(&asc_id()).0, false, false),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::Grant {
                token_id,
                agent: agent.pubkey().to_bytes(),
                expiry: u64::MAX,
                asset_mint: mint.pubkey().to_bytes(),
                denom_kind: 0,
                currency_code: [0; 32],
                floor: 1,
                form: 0,
                commission_bps: 500,
            })
            .unwrap(),
        },
        &[owner],
    )
    .await
    .unwrap();
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(agent.pubkey(), true, false),
                meta(boot.cfg, false, false),
                meta(mandate_pda(&asc_id(), &token_id).0, false, false),
                meta(pay_pda, false, false),
                meta(passport_binding_pda(&asc_id()).0, false, false),
                meta(boot.passport_cfg, false, false),
                meta(asset_pda(&passport_id(), &token_id).0, false, true),
                meta(challenge_pda_for(&passport_id(), &token_id).0, false, false),
                meta(answer(&token_id, INTENT_OPEN_CONSIGNMENT), false, false),
                meta(state_pda(&passport_id(), &token_id).0, false, false),
                meta(consignment_pda(&asc_id(), &token_id).0, false, true),
                meta(custody_authority_pda(&asc_id()).0, false, false),
                system_meta(),
                meta(boot.authority, true, true),
                meta(mpl_core::ID, false, false),
                meta(stake_pda(&staking_id(), &agent.pubkey().to_bytes()).0, false, false),
                meta(staking_id(), false, false),
                meta(auction_pda(&asc_id(), &token_id).0, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenAscendingFromMandate {
                token_id,
                reserve: RESERVE,
                duration: MIN_DURATION,
                protection_window: MIN_PROTECTION_WINDOW,
            })
            .unwrap(),
        },
        &[agent],
    )
    .await
    .unwrap();
    let escrow = escrow_pda(&asc_id(), &token_id).0;
    let escrow_ata = associated_token_address(&escrow, &mint.pubkey());
    plant_token_account(ctx, escrow_ata, mint.pubkey(), escrow, 0).await;
    let buyer_ata = Keypair::new();
    create_token_account(ctx, &buyer_ata, mint.pubkey(), bidder.pubkey()).await;
    mint_to(ctx, mint.pubkey(), buyer_ata.pubkey(), 50_000_000).await;
    let mut bid = bid_native_ix(bidder.pubkey(), boot.cfg, token_id, boot.authority, RESERVE);
    bid.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
    ]);
    send(ctx, bid, &[bidder]).await.unwrap();
    end_auction(ctx, boot.cfg, token_id).await;
    let mut settle = settle_native_ix(
        boot.authority,
        boot.passport_cfg,
        token_id,
        bidder.pubkey(),
        boot.authority,
    );
    settle.accounts.push(meta(escrow_ata, false, false));
    send(ctx, settle, &[]).await.unwrap();
    escrow_ata
}

fn plant_exit_atas(
    ctx_platform: Pubkey,
    seller: Pubkey,
    mint: Pubkey,
) -> (Pubkey, Pubkey) {
    (
        associated_token_address(&ctx_platform, &mint),
        associated_token_address(&seller, &mint),
    )
}

async fn prove_token_exit_rows(
    ctx: &mut ProgramTestContext,
    owner: &Keypair,
    seller: &Keypair,
    judge: &Keypair,
    agent: &Keypair,
    bidder: &Keypair,
    boot: &Boot,
    mint: &Keypair,
    pay_pda: Pubkey,
) {
    let (platform_ata, seller_ata) = plant_exit_atas(boot.platform, owner.pubkey(), mint.pubkey());
    plant_token_account(ctx, platform_ata, mint.pubkey(), boot.platform, 0).await;
    plant_token_account(ctx, seller_ata, mint.pubkey(), owner.pubkey(), 0).await;

    let payout = |ix: &mut Instruction, token_id: [u8; 32], escrow_ata: Pubkey| {
        ix.accounts.extend([
            meta(escrow_ata, false, true),
            meta(mint.pubkey(), false, false),
            meta(token_program(), false, false),
            meta(platform_ata, false, true),
            meta(claim_pda(&asc_id(), &boot.platform, &mint.pubkey()).0, false, true),
            meta(claim_ata_pda(&asc_id(), &boot.platform, &mint.pubkey()).0, false, true),
            meta(seller_ata, false, true),
            meta(claim_pda(&asc_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
            meta(claim_ata_pda(&asc_id(), &owner.pubkey(), &mint.pubkey()).0, false, true),
        ]);
        let _ = token_id;
    };

    // ConfirmReceipt agent leg on a token lot.
    let t_agent = token_id_from_parts(NAMESPACE, 12);
    mint_and_verify(ctx, owner, seller, t_agent, boot.passport_cfg, boot.gw_cfg).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(owner.pubkey(), true, false),
                meta(passport_binding_pda(&asc_id()).0, false, false),
                meta(asset_pda(&passport_id(), &t_agent).0, false, false),
                meta(mandate_pda(&asc_id(), &t_agent).0, false, true),
                meta(consignment_pda(&asc_id(), &t_agent).0, false, false),
                meta(custody_authority_pda(&asc_id()).0, false, false),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::Grant {
                token_id: t_agent,
                agent: agent.pubkey().to_bytes(),
                expiry: u64::MAX,
                asset_mint: mint.pubkey().to_bytes(),
                denom_kind: 0,
                currency_code: [0; 32],
                floor: 1,
                form: 0,
                commission_bps: 500,
            })
            .unwrap(),
        },
        &[owner],
    )
    .await
    .unwrap();
    let mut from_m = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(agent.pubkey(), true, false),
            meta(boot.cfg, false, false),
            meta(mandate_pda(&asc_id(), &t_agent).0, false, false),
            meta(pay_pda, false, false),
            meta(passport_binding_pda(&asc_id()).0, false, false),
            meta(boot.passport_cfg, false, false),
            meta(asset_pda(&passport_id(), &t_agent).0, false, true),
            meta(challenge_pda_for(&passport_id(), &t_agent).0, false, false),
            meta(answer(&t_agent, INTENT_OPEN_CONSIGNMENT), false, false),
            meta(state_pda(&passport_id(), &t_agent).0, false, false),
            meta(consignment_pda(&asc_id(), &t_agent).0, false, true),
            meta(custody_authority_pda(&asc_id()).0, false, false),
            system_meta(),
            meta(boot.authority, true, true),
            meta(mpl_core::ID, false, false),
            meta(stake_pda(&staking_id(), &agent.pubkey().to_bytes()).0, false, false),
            meta(staking_id(), false, false),
            meta(auction_pda(&asc_id(), &t_agent).0, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::OpenAscendingFromMandate {
            token_id: t_agent,
            reserve: RESERVE,
            duration: MIN_DURATION,
            protection_window: MIN_PROTECTION_WINDOW,
        })
        .unwrap(),
    };
    prove_rows_form(
        ctx,
        "kar-ascending",
        "OpenAscendingFromMandate",
        &from_m,
        &[agent],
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
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "SourceUnanswerable",
            "IncorrectProgramId",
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
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            Some("SourceUnanswerable"),
            None,
            Some("IncorrectProgramId"),
        ],
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(ctx, from_m.clone(), &[agent])
        .await
        .expect("token OpenAscendingFromMandate Ok");
    let _ = &mut from_m;
    let escrow_a = escrow_pda(&asc_id(), &t_agent).0;
    let escrow_ata_a = associated_token_address(&escrow_a, &mint.pubkey());
    plant_token_account(ctx, escrow_ata_a, mint.pubkey(), escrow_a, 0).await;
    let buyer_ata = Keypair::new();
    create_token_account(ctx, &buyer_ata, mint.pubkey(), bidder.pubkey()).await;
    mint_to(ctx, mint.pubkey(), buyer_ata.pubkey(), 50_000_000).await;
    let mut bid = bid_native_ix(bidder.pubkey(), boot.cfg, t_agent, boot.authority, RESERVE);
    bid.accounts.extend([
        meta(buyer_ata.pubkey(), false, true),
        meta(escrow_ata_a, false, true),
        meta(mint.pubkey(), false, false),
        meta(token_program(), false, false),
    ]);
    send(ctx, bid, &[bidder]).await.unwrap();
    end_auction(ctx, boot.cfg, t_agent).await;
    let mut settle = settle_native_ix(
        boot.authority,
        boot.passport_cfg,
        t_agent,
        bidder.pubkey(),
        boot.authority,
    );
    settle.accounts.push(meta(escrow_ata_a, false, false));
    send(ctx, settle, &[]).await.unwrap();
    let agent_ata = associated_token_address(&agent.pubkey(), &mint.pubkey());
    plant_token_account(ctx, agent_ata, mint.pubkey(), agent.pubkey(), 0).await;
    let mut confirm = hold_exit_ix(
        AscendingIx::ConfirmReceipt { token_id: t_agent },
        bidder.pubkey(),
        true,
        boot.cfg,
        boot.passport_cfg,
        t_agent,
        boot.platform,
        owner.pubkey(),
        agent.pubkey(),
        boot.authority,
        boot.authority,
    );
    payout(&mut confirm, t_agent, escrow_ata_a);
    confirm.accounts.extend([
        meta(agent_ata, false, true),
        meta(claim_pda(&asc_id(), &agent.pubkey(), &mint.pubkey()).0, false, true),
        meta(claim_ata_pda(&asc_id(), &agent.pubkey(), &mint.pubkey()).0, false, true),
    ]);
    let confirm_needles = append_needles(
        [
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
        ],
        token_payout_needles(),
    );
    let mut confirm_needles = confirm_needles;
    confirm_needles.extend(["InvalidSeeds", "InvalidSeeds", "InvalidSeeds"]);
    let confirm_programs = append_programs(exit_programs(), token_payout_programs());
    let mut confirm_programs = confirm_programs;
    confirm_programs.extend([
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
    ]);
    prove_rows_form(
        ctx,
        "kar-ascending",
        "ConfirmReceipt",
        &confirm,
        &[bidder],
        &confirm_needles,
        &confirm_programs,
        ListForm::TokenLot { agent: true },
    )
    .await;
    send(ctx, confirm, &[bidder])
        .await
        .expect("agent token ConfirmReceipt Ok");

    // ReleaseFunds token lot.
    let t_rel = token_id_from_parts(NAMESPACE, 13);
    let escrow_rel = open_token_hold(ctx, owner, seller, bidder, boot, mint, pay_pda, t_rel).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(boot.authority, true, false),
                meta(boot.cfg, false, false),
                meta(hold_pda(&asc_id(), &t_rel).0, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::ForceHoldClock {
                token_id: t_rel,
                protection_ends_at: 1,
                frozen_remaining: 0,
                abandonment_deadline: u64::MAX,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let mut release = hold_exit_ix(
        AscendingIx::ReleaseFunds { token_id: t_rel },
        boot.authority,
        false,
        boot.cfg,
        boot.passport_cfg,
        t_rel,
        boot.platform,
        owner.pubkey(),
        Pubkey::default(),
        boot.authority,
        boot.authority,
    );
    payout(&mut release, t_rel, escrow_rel);
    let rel_needles = append_needles(exit_needles_anyone(), token_payout_needles());
    let rel_programs = append_programs(exit_programs(), token_payout_programs());
    prove_rows_form(
        ctx,
        "kar-ascending",
        "ReleaseFunds",
        &release,
        &[],
        &rel_needles,
        &rel_programs,
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(ctx, release, &[])
        .await
        .expect("token ReleaseFunds Ok");

    // JudgeChallenge token lot that pays.
    let t_judge = token_id_from_parts(NAMESPACE, 14);
    let escrow_j = open_token_hold(ctx, owner, seller, bidder, boot, mint, pay_pda, t_judge).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_judge).0, false, false),
                meta(hold_pda(&asc_id(), &t_judge).0, false, true),
                meta(challenge_pda(&asc_id(), &t_judge).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_judge }).unwrap(),
        },
        &[bidder],
    )
    .await
    .unwrap();
    let mut judge_ix = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(judge.pubkey(), true, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_judge).0, false, true),
            meta(hold_pda(&asc_id(), &t_judge).0, false, true),
            meta(challenge_pda(&asc_id(), &t_judge).0, false, true),
            meta(boot.forfeit, false, true),
            meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
            meta(staking_id(), false, false),
            meta(escrow_pda(&asc_id(), &t_judge).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(Pubkey::default(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_judge, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_judge, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::JudgeChallenge {
            token_id: t_judge,
            outcome: 1,
        })
        .unwrap(),
    };
    payout(&mut judge_ix, t_judge, escrow_j);
    let judge_needles = append_needles(
        [
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "SourceUnanswerable",
            "IncorrectProgramId",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
        ],
        token_payout_needles(),
    );
    let judge_programs = append_programs(
        [
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            Some("SourceUnanswerable"),
            None,
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        token_payout_programs(),
    );
    prove_rows_form(
        ctx,
        "kar-ascending",
        "JudgeChallenge",
        &judge_ix,
        &[judge],
        &judge_needles,
        &judge_programs,
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(ctx, judge_ix, &[judge])
        .await
        .expect("token JudgeChallenge Ok");

    // ConcludeChallenge token lot.
    let t_con = token_id_from_parts(NAMESPACE, 15);
    let escrow_c = open_token_hold(ctx, owner, seller, bidder, boot, mint, pay_pda, t_con).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_con).0, false, false),
                meta(hold_pda(&asc_id(), &t_con).0, false, true),
                meta(challenge_pda(&asc_id(), &t_con).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_con }).unwrap(),
        },
        &[bidder],
    )
    .await
    .unwrap();
    let mut clock = ctx.banks_client.get_sysvar::<solana_program::sysvar::clock::Clock>().await.unwrap();
    clock.unix_timestamp += 61;
    ctx.set_sysvar(&clock);
    let mut conclude = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, false, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_con).0, false, true),
            meta(hold_pda(&asc_id(), &t_con).0, false, true),
            meta(challenge_pda(&asc_id(), &t_con).0, false, true),
            meta(boot.forfeit, false, true),
            meta(escrow_pda(&asc_id(), &t_con).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(Pubkey::default(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_con, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_con, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::ConcludeChallenge { token_id: t_con }).unwrap(),
    };
    payout(&mut conclude, t_con, escrow_c);
    let conclude_needles = append_needles(
        [
            "",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
        ],
        token_payout_needles(),
    );
    let conclude_programs = append_programs(
        [
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        token_payout_programs(),
    );
    prove_rows_form(
        ctx,
        "kar-ascending",
        "ConcludeChallenge",
        &conclude,
        &[],
        &conclude_needles,
        &conclude_programs,
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(ctx, conclude, &[])
        .await
        .expect("token ConcludeChallenge Ok");

    // CompleteReversal token lot.
    let t_rev = token_id_from_parts(NAMESPACE, 16);
    let escrow_r = open_token_hold(ctx, owner, seller, bidder, boot, mint, pay_pda, t_rev).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_rev).0, false, false),
                meta(hold_pda(&asc_id(), &t_rev).0, false, true),
                meta(challenge_pda(&asc_id(), &t_rev).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_rev }).unwrap(),
        },
        &[bidder],
    )
    .await
    .unwrap();
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(judge.pubkey(), true, false),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_rev).0, false, true),
                meta(hold_pda(&asc_id(), &t_rev).0, false, true),
                meta(challenge_pda(&asc_id(), &t_rev).0, false, true),
                meta(bidder.pubkey(), false, true),
                meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
                meta(staking_id(), false, false),
                meta(escrow_pda(&asc_id(), &t_rev).0, false, true),
                meta(boot.platform, false, true),
                meta(owner.pubkey(), false, true),
                meta(Pubkey::default(), false, true),
                system_meta(),
                meta(boot.authority, true, true),
                meta(boot.binding, false, false),
                meta(boot.passport_cfg, false, false),
                meta(answer(&t_rev, INTENT_LEAVE_CHAIN), false, true),
                meta(answer(&t_rev, INTENT_OPEN_CONSIGNMENT), false, true),
                meta(boot.authority, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::JudgeChallenge {
                token_id: t_rev,
                outcome: 0,
            })
            .unwrap(),
        },
        &[judge],
    )
    .await
    .unwrap();
    let buyer_ata_r = associated_token_address(&bidder.pubkey(), &mint.pubkey());
    plant_token_account(ctx, buyer_ata_r, mint.pubkey(), bidder.pubkey(), 0).await;
    let mut complete = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(bidder.pubkey(), true, true),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_rev).0, false, true),
            meta(hold_pda(&asc_id(), &t_rev).0, false, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(asset_pda(&passport_id(), &t_rev).0, false, true),
            meta(owner.pubkey(), false, false),
            meta(escrow_pda(&asc_id(), &t_rev).0, false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(mpl_core::ID, false, false),
            meta(answer(&t_rev, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_rev, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
            meta(buyer_ata_r, false, true),
            meta(escrow_r, false, true),
            meta(mint.pubkey(), false, false),
            meta(token_program(), false, false),
            meta(claim_pda(&asc_id(), &bidder.pubkey(), &mint.pubkey()).0, false, true),
            meta(claim_ata_pda(&asc_id(), &bidder.pubkey(), &mint.pubkey()).0, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::CompleteReversal { token_id: t_rev }).unwrap(),
    };
    let _ = &mut complete;
    prove_rows_form(
        ctx,
        "kar-ascending",
        "CompleteReversal",
        &complete,
        &[bidder],
        &[
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "InvalidSeeds",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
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
            None,
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
        ],
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(ctx, complete, &[bidder])
        .await
        .expect("token CompleteReversal Ok");

    // AbandonReversal token lot.
    let t_ab = token_id_from_parts(NAMESPACE, 17);
    let escrow_ab = open_token_hold(ctx, owner, seller, bidder, boot, mint, pay_pda, t_ab).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_ab).0, false, false),
                meta(hold_pda(&asc_id(), &t_ab).0, false, true),
                meta(challenge_pda(&asc_id(), &t_ab).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_ab }).unwrap(),
        },
        &[bidder],
    )
    .await
    .unwrap();
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(judge.pubkey(), true, false),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_ab).0, false, true),
                meta(hold_pda(&asc_id(), &t_ab).0, false, true),
                meta(challenge_pda(&asc_id(), &t_ab).0, false, true),
                meta(bidder.pubkey(), false, true),
                meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
                meta(staking_id(), false, false),
                meta(escrow_pda(&asc_id(), &t_ab).0, false, true),
                meta(boot.platform, false, true),
                meta(owner.pubkey(), false, true),
                meta(Pubkey::default(), false, true),
                system_meta(),
                meta(boot.authority, true, true),
                meta(boot.binding, false, false),
                meta(boot.passport_cfg, false, false),
                meta(answer(&t_ab, INTENT_LEAVE_CHAIN), false, true),
                meta(answer(&t_ab, INTENT_OPEN_CONSIGNMENT), false, true),
                meta(boot.authority, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::JudgeChallenge {
                token_id: t_ab,
                outcome: 0,
            })
            .unwrap(),
        },
        &[judge],
    )
    .await
    .unwrap();
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(boot.authority, true, false),
                meta(boot.cfg, false, false),
                meta(hold_pda(&asc_id(), &t_ab).0, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::ForceHoldClock {
                token_id: t_ab,
                protection_ends_at: 0,
                frozen_remaining: 0,
                abandonment_deadline: 1,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let mut abandon = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, false, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_ab).0, false, true),
            meta(hold_pda(&asc_id(), &t_ab).0, false, true),
            meta(escrow_pda(&asc_id(), &t_ab).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(Pubkey::default(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_ab, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_ab, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::AbandonReversal { token_id: t_ab }).unwrap(),
    };
    payout(&mut abandon, t_ab, escrow_ab);
    let abandon_needles = append_needles(
        [
            "",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
        ],
        token_payout_needles(),
    );
    let abandon_programs = append_programs(
        [
            None,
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
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        token_payout_programs(),
    );
    prove_rows_form(
        ctx,
        "kar-ascending",
        "AbandonReversal",
        &abandon,
        &[],
        &abandon_needles,
        &abandon_programs,
        ListForm::TokenLot { agent: false },
    )
    .await;
    send(ctx, abandon, &[])
        .await
        .expect("token AbandonReversal Ok");

    let agent_ata = associated_token_address(&agent.pubkey(), &mint.pubkey());
    plant_token_account(ctx, agent_ata, mint.pubkey(), agent.pubkey(), 0).await;
    let agent_payout = |ix: &mut Instruction| {
        ix.accounts.extend([
            meta(agent_ata, false, true),
            meta(claim_pda(&asc_id(), &agent.pubkey(), &mint.pubkey()).0, false, true),
            meta(claim_ata_pda(&asc_id(), &agent.pubkey(), &mint.pubkey()).0, false, true),
        ]);
    };
    let agent_needles = ["InvalidSeeds", "InvalidSeeds", "InvalidSeeds"];
    let agent_programs = [
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
    ];

    // ReleaseFunds on an agented token lot.
    let t_rel_a = token_id_from_parts(NAMESPACE, 18);
    let escrow_rel_a =
        open_agent_token_hold(ctx, owner, seller, agent, bidder, boot, mint, pay_pda, t_rel_a).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(boot.authority, true, false),
                meta(boot.cfg, false, false),
                meta(hold_pda(&asc_id(), &t_rel_a).0, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::ForceHoldClock {
                token_id: t_rel_a,
                protection_ends_at: 1,
                frozen_remaining: 0,
                abandonment_deadline: u64::MAX,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let mut release_a = hold_exit_ix(
        AscendingIx::ReleaseFunds { token_id: t_rel_a },
        boot.authority,
        false,
        boot.cfg,
        boot.passport_cfg,
        t_rel_a,
        boot.platform,
        owner.pubkey(),
        agent.pubkey(),
        boot.authority,
        boot.authority,
    );
    payout(&mut release_a, t_rel_a, escrow_rel_a);
    agent_payout(&mut release_a);
    let mut rel_a_needles = append_needles(exit_needles_anyone(), token_payout_needles());
    rel_a_needles.extend(agent_needles);
    let mut rel_a_programs = append_programs(exit_programs(), token_payout_programs());
    rel_a_programs.extend(agent_programs);
    prove_rows_form(
        ctx,
        "kar-ascending",
        "ReleaseFunds",
        &release_a,
        &[],
        &rel_a_needles,
        &rel_a_programs,
        ListForm::TokenLot { agent: true },
    )
    .await;
    send(ctx, release_a, &[])
        .await
        .expect("agent token ReleaseFunds Ok");

    // JudgeChallenge on an agented token lot that pays.
    let t_judge_a = token_id_from_parts(NAMESPACE, 19);
    let escrow_j_a =
        open_agent_token_hold(ctx, owner, seller, agent, bidder, boot, mint, pay_pda, t_judge_a).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_judge_a).0, false, false),
                meta(hold_pda(&asc_id(), &t_judge_a).0, false, true),
                meta(challenge_pda(&asc_id(), &t_judge_a).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge {
                token_id: t_judge_a,
            })
            .unwrap(),
        },
        &[bidder],
    )
    .await
    .unwrap();
    let mut judge_a = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(judge.pubkey(), true, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_judge_a).0, false, true),
            meta(hold_pda(&asc_id(), &t_judge_a).0, false, true),
            meta(challenge_pda(&asc_id(), &t_judge_a).0, false, true),
            meta(boot.forfeit, false, true),
            meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
            meta(staking_id(), false, false),
            meta(escrow_pda(&asc_id(), &t_judge_a).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(agent.pubkey(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_judge_a, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_judge_a, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::JudgeChallenge {
            token_id: t_judge_a,
            outcome: 1,
        })
        .unwrap(),
    };
    payout(&mut judge_a, t_judge_a, escrow_j_a);
    agent_payout(&mut judge_a);
    let mut judge_a_needles = append_needles(
        [
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "SourceUnanswerable",
            "IncorrectProgramId",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
        ],
        token_payout_needles(),
    );
    judge_a_needles.extend(agent_needles);
    let mut judge_a_programs = append_programs(
        [
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            Some("SourceUnanswerable"),
            None,
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        token_payout_programs(),
    );
    judge_a_programs.extend(agent_programs);
    prove_rows_form(
        ctx,
        "kar-ascending",
        "JudgeChallenge",
        &judge_a,
        &[judge],
        &judge_a_needles,
        &judge_a_programs,
        ListForm::TokenLot { agent: true },
    )
    .await;
    send(ctx, judge_a, &[judge])
        .await
        .expect("agent token JudgeChallenge Ok");

    // ConcludeChallenge on an agented token lot.
    let t_con_a = token_id_from_parts(NAMESPACE, 20);
    let escrow_c_a =
        open_agent_token_hold(ctx, owner, seller, agent, bidder, boot, mint, pay_pda, t_con_a).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_con_a).0, false, false),
                meta(hold_pda(&asc_id(), &t_con_a).0, false, true),
                meta(challenge_pda(&asc_id(), &t_con_a).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge {
                token_id: t_con_a,
            })
            .unwrap(),
        },
        &[bidder],
    )
    .await
    .unwrap();
    let mut clock = ctx
        .banks_client
        .get_sysvar::<solana_program::sysvar::clock::Clock>()
        .await
        .unwrap();
    clock.unix_timestamp += 61;
    ctx.set_sysvar(&clock);
    let mut conclude_a = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, false, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_con_a).0, false, true),
            meta(hold_pda(&asc_id(), &t_con_a).0, false, true),
            meta(challenge_pda(&asc_id(), &t_con_a).0, false, true),
            meta(boot.forfeit, false, true),
            meta(escrow_pda(&asc_id(), &t_con_a).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(agent.pubkey(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_con_a, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_con_a, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::ConcludeChallenge {
            token_id: t_con_a,
        })
        .unwrap(),
    };
    payout(&mut conclude_a, t_con_a, escrow_c_a);
    agent_payout(&mut conclude_a);
    let mut conclude_a_needles = append_needles(
        [
            "",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
        ],
        token_payout_needles(),
    );
    conclude_a_needles.extend(agent_needles);
    let mut conclude_a_programs = append_programs(
        [
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        token_payout_programs(),
    );
    conclude_a_programs.extend(agent_programs);
    prove_rows_form(
        ctx,
        "kar-ascending",
        "ConcludeChallenge",
        &conclude_a,
        &[],
        &conclude_a_needles,
        &conclude_a_programs,
        ListForm::TokenLot { agent: true },
    )
    .await;
    send(ctx, conclude_a, &[])
        .await
        .expect("agent token ConcludeChallenge Ok");

    // AbandonReversal on an agented token lot.
    let t_ab_a = token_id_from_parts(NAMESPACE, 21);
    let escrow_ab_a =
        open_agent_token_hold(ctx, owner, seller, agent, bidder, boot, mint, pay_pda, t_ab_a).await;
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(bidder.pubkey(), true, true),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_ab_a).0, false, false),
                meta(hold_pda(&asc_id(), &t_ab_a).0, false, true),
                meta(challenge_pda(&asc_id(), &t_ab_a).0, false, true),
                system_meta(),
                meta(boot.authority, true, true),
            ],
            data: borsh::to_vec(&AscendingIx::OpenChallenge { token_id: t_ab_a }).unwrap(),
        },
        &[bidder],
    )
    .await
    .unwrap();
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(judge.pubkey(), true, false),
                meta(boot.cfg, false, false),
                meta(consignment_pda(&asc_id(), &t_ab_a).0, false, true),
                meta(hold_pda(&asc_id(), &t_ab_a).0, false, true),
                meta(challenge_pda(&asc_id(), &t_ab_a).0, false, true),
                meta(bidder.pubkey(), false, true),
                meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
                meta(staking_id(), false, false),
                meta(escrow_pda(&asc_id(), &t_ab_a).0, false, true),
                meta(boot.platform, false, true),
                meta(owner.pubkey(), false, true),
                meta(agent.pubkey(), false, true),
                system_meta(),
                meta(boot.authority, true, true),
                meta(boot.binding, false, false),
                meta(boot.passport_cfg, false, false),
                meta(answer(&t_ab_a, INTENT_LEAVE_CHAIN), false, true),
                meta(answer(&t_ab_a, INTENT_OPEN_CONSIGNMENT), false, true),
                meta(boot.authority, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::JudgeChallenge {
                token_id: t_ab_a,
                outcome: 0,
            })
            .unwrap(),
        },
        &[judge],
    )
    .await
    .unwrap();
    send(
        ctx,
        Instruction {
            program_id: asc_id(),
            accounts: vec![
                meta(boot.authority, true, false),
                meta(boot.cfg, false, false),
                meta(hold_pda(&asc_id(), &t_ab_a).0, false, true),
            ],
            data: borsh::to_vec(&AscendingIx::ForceHoldClock {
                token_id: t_ab_a,
                protection_ends_at: 0,
                frozen_remaining: 0,
                abandonment_deadline: 1,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let mut abandon_a = Instruction {
        program_id: asc_id(),
        accounts: vec![
            meta(boot.authority, false, false),
            meta(boot.cfg, false, false),
            meta(consignment_pda(&asc_id(), &t_ab_a).0, false, true),
            meta(hold_pda(&asc_id(), &t_ab_a).0, false, true),
            meta(escrow_pda(&asc_id(), &t_ab_a).0, false, true),
            meta(boot.platform, false, true),
            meta(owner.pubkey(), false, true),
            meta(agent.pubkey(), false, true),
            system_meta(),
            meta(boot.authority, true, true),
            meta(boot.binding, false, false),
            meta(boot.passport_cfg, false, false),
            meta(answer(&t_ab_a, INTENT_LEAVE_CHAIN), false, true),
            meta(answer(&t_ab_a, INTENT_OPEN_CONSIGNMENT), false, true),
            meta(boot.authority, false, true),
        ],
        data: borsh::to_vec(&AscendingIx::AbandonReversal { token_id: t_ab_a }).unwrap(),
    };
    payout(&mut abandon_a, t_ab_a, escrow_ab_a);
    agent_payout(&mut abandon_a);
    let mut abandon_a_needles = append_needles(
        [
            "",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongPlatformRecipient",
            "WrongSellerRecipient",
            "WrongAgentRecipient",
            "IncorrectProgramId",
            "NotEnoughSigners",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "WrongAnswerFunder",
        ],
        token_payout_needles(),
    );
    abandon_a_needles.extend(agent_needles);
    let mut abandon_a_programs = append_programs(
        [
            None,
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
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
        ],
        token_payout_programs(),
    );
    abandon_a_programs.extend(agent_programs);
    prove_rows_form(
        ctx,
        "kar-ascending",
        "AbandonReversal",
        &abandon_a,
        &[],
        &abandon_a_needles,
        &abandon_a_programs,
        ListForm::TokenLot { agent: true },
    )
    .await;
    send(ctx, abandon_a, &[])
        .await
        .expect("agent token AbandonReversal Ok");
}
