//! Passport rows that return Ok only through the gateway, plus judge, conclude, and claim.

use kar_gateway::instruction::GatewayIx;
use kar_gateway::seeds::{config_pda as gateway_config_pda, freeze_pda};
use kar_passport::challenge::challenge_pda_for;
use kar_passport::instruction::PassportIx;
use kar_passport::seeds::{asset_pda, config_pda, state_pda};
use kar_passport::state::token_id_from_parts;
use kar_pro_pass::instruction::PassIx;
use kar_pro_pass::seeds::{
    config_pda as pass_config_pda, freeze_pda as pass_freeze, pass_asset_pda, pass_meta_pda,
};
use kar_pro_staking::instruction::StakingIx;
use kar_pro_staking::seeds::{config_pda as staking_config_pda, stake_pda};
use kargain_binding_table::harness::{
    add_core, meta, prove_mapped_rows, prove_rows, refuse_stranger, send, system_meta,
};
use kargain_claimable_payouts::{claim_pda, ClaimAccount};
use kargain_encumbrance::derive_encumbrance_answer_pda;
use kargain_onft_codec::{abi_encode_string, encode};
use solana_account::{Account, AccountSharedData};
use solana_keypair::Keypair;
use solana_program::instruction::Instruction;
use solana_program::pubkey::Pubkey;
use solana_program::sysvar::clock::Clock;
use solana_program_test::{processor, tokio, ProgramTest, ProgramTestContext};
use solana_signer::Signer;

const NAMESPACE: u128 = 7;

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
fn mock_endpoint_id() -> Pubkey {
    Pubkey::new_from_array([0x33; 32])
}
fn source_id() -> Pubkey {
    Pubkey::new_from_array([0x71; 32])
}

async fn fund(ctx: &mut ProgramTestContext, to: &Pubkey) {
    send(
        ctx,
        solana_program::system_instruction::transfer(&ctx.payer.pubkey(), to, 5_000_000_000),
        &[],
    )
    .await
    .unwrap();
}

async fn setup() -> ProgramTestContext {
    let mut pt = ProgramTest::new(
        "kar_passport",
        passport_id(),
        processor!(kar_passport::process_instruction),
    );
    pt.prefer_bpf(false);
    pt.add_program(
        "kar_gateway",
        gateway_id(),
        processor!(kar_gateway::process_instruction),
    );
    pt.add_program(
        "mock_endpoint",
        mock_endpoint_id(),
        processor!(mock_endpoint::process_instruction),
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
    pt.start_with_context().await
}

fn receive_message(to: Pubkey, token_id: [u8; 32]) -> Vec<u8> {
    let (message, _) = encode(to.to_bytes(), token_id, Some(&abi_encode_string("uri")));
    message
}

#[tokio::test]
async fn passport_gateway_signed_every_row() {
    let mut ctx = setup().await;
    let authority = ctx.payer.pubkey();
    let owner = Keypair::new();
    fund(&mut ctx, &owner.pubkey()).await;
    let (cfg, _) = config_pda(&passport_id());
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![meta(cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&PassportIx::Initialize {
                namespace: NAMESPACE,
                local_eid: 40168,
                endpoint_program: mock_endpoint_id().to_bytes(),
                dispute_deposit: 1_000_000,
                staking_program: staking_id().to_bytes(),
                forfeit_recipient: [0x44; 32],
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let (gw_cfg, _) = gateway_config_pda(&gateway_id());
    send(
        &mut ctx,
        Instruction {
            program_id: gateway_id(),
            accounts: vec![meta(gw_cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&GatewayIx::Initialize {
                local_eid: 40168,
                endpoint_program: mock_endpoint_id().to_bytes(),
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
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![meta(cfg, false, true), meta(authority, true, false)],
            data: borsh::to_vec(&PassportIx::SetBridgeGateway {
                gateway: gw_cfg.to_bytes(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, true),
                meta(authority, true, false),
                meta(authority, true, true),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::AddEncumbranceSource {
                program_id: source_id().to_bytes(),
                seed_prefix: b"ans".to_vec(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let (ep_cfg, _) = mock_endpoint::config_pda(&mock_endpoint_id());
    send(
        &mut ctx,
        Instruction {
            program_id: mock_endpoint_id(),
            accounts: vec![meta(ep_cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&mock_endpoint::MockEndpointIx::Initialize).unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let token_id = token_id_from_parts(NAMESPACE, 1);
    let (asset, _) = asset_pda(&passport_id(), &token_id);
    let (state, _) = state_pda(&passport_id(), &token_id);
    let (freeze, _) = freeze_pda(&gateway_id());
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, true),
                meta(asset, false, true),
                meta(state, false, true),
                meta(owner.pubkey(), true, true),
                meta(owner.pubkey(), false, false),
                meta(freeze, false, false),
                meta(gw_cfg, false, false),
                meta(mpl_core::ID, false, false),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::MintPassport { uri: "u".into() }).unwrap(),
        },
        &[&owner],
    )
    .await
    .unwrap();
    let stranger = Keypair::new();
    fund(&mut ctx, &stranger.pubkey()).await;
    refuse_stranger(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(gw_cfg, true, false),
                meta(asset, false, true),
                meta(state, false, true),
                meta(authority, true, true),
                meta(freeze, false, false),
                meta(mpl_core::ID, false, false),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::SetCustodyLock {
                token_id,
                locked: true,
            })
            .unwrap(),
        },
        1,
        &stranger,
        &[],
        "SetCustodyLock stranger",
    )
    .await;

    let (challenge, _) = challenge_pda_for(&passport_id(), &token_id);
    let (answer, _) =
        derive_encumbrance_answer_pda(&source_id(), b"ans", &token_id, 0).unwrap();
    let send_home = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(gw_cfg, false, true),
            meta(owner.pubkey(), true, false),
            meta(owner.pubkey(), true, true),
            meta(passport_id(), false, false),
            meta(cfg, false, false),
            meta(asset, false, true),
            meta(state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            system_meta(),
            meta(challenge, false, false),
            meta(answer, false, false),
        ],
        data: borsh::to_vec(&GatewayIx::Send {
            dst_eid: 40161,
            to: [0x77; 32],
            token_id,
            native_fee: 0,
            options: vec![],
        })
        .unwrap(),
    };
    prove_mapped_rows(
        &mut ctx,
        "kar-passport",
        "SetCustodyLock",
        &send_home,
        &[&owner],
        &[4, 0, 5, 6, 2, 7, 8, 9],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
        ],
    )
    .await;
    send(&mut ctx, send_home, &[&owner])
        .await
        .expect("home Send returns Ok");

    let recover = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(gw_cfg, false, true),
            meta(authority, true, false),
            meta(authority, true, true),
            meta(passport_id(), false, false),
            meta(cfg, false, false),
            meta(asset, false, true),
            meta(state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            system_meta(),
            meta(owner.pubkey(), false, false),
        ],
        data: borsh::to_vec(&GatewayIx::RecoverLockedHome {
            token_id,
            to: owner.pubkey().to_bytes(),
        })
        .unwrap(),
    };
    prove_mapped_rows(
        &mut ctx,
        "kar-passport",
        "BridgeResetOnUnlock",
        &recover,
        &[],
        &[4, 0, 5, 6, 2, 7, 8, 9],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
        ],
    )
    .await;
    send(&mut ctx, recover, &[])
        .await
        .expect("RecoverLockedHome returns Ok");
    refuse_stranger(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(gw_cfg, true, false),
                meta(asset, false, true),
                meta(state, false, true),
                meta(authority, true, true),
                meta(freeze, true, false),
                meta(mpl_core::ID, false, false),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::BridgeResetOnUnlock {
                token_id,
                uri: "u".into(),
            })
            .unwrap(),
        },
        1,
        &stranger,
        &[],
        "BridgeResetOnUnlock stranger",
    )
    .await;

    let foreign = token_id_from_parts(NAMESPACE + 1, 2);
    let (f_asset, _) = asset_pda(&passport_id(), &foreign);
    let (f_state, _) = state_pda(&passport_id(), &foreign);
    refuse_stranger(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(gw_cfg, true, false),
                meta(f_asset, false, true),
                meta(f_state, false, true),
                meta(authority, true, true),
                meta(owner.pubkey(), false, false),
                meta(freeze, false, false),
                meta(mpl_core::ID, false, false),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::BridgeMint {
                to: owner.pubkey().to_bytes(),
                token_id: foreign,
                uri: "u".into(),
            })
            .unwrap(),
        },
        1,
        &stranger,
        &[],
        "BridgeMint stranger",
    )
    .await;
    let sender = [0x88; 32];
    let nonce = 1u64;
    let (receipt, _) = mock_endpoint::clear_pda(&mock_endpoint_id(), 40245, &sender, nonce);
    let recv = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(gw_cfg, false, true),
            meta(authority, true, true),
            meta(mock_endpoint_id(), false, false),
            meta(ep_cfg, false, false),
            meta(receipt, false, true),
            system_meta(),
            meta(passport_id(), false, false),
            meta(cfg, false, true),
            meta(f_asset, false, true),
            meta(f_state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            meta(owner.pubkey(), false, false),
        ],
        data: borsh::to_vec(&GatewayIx::LzReceive {
            src_eid: 40245,
            sender,
            nonce,
            guid: [0x99; 32],
            message: receive_message(owner.pubkey(), foreign),
        })
        .unwrap(),
    };
    prove_mapped_rows(
        &mut ctx,
        "kar-passport",
        "BridgeMint",
        &recv,
        &[],
        &[7, 0, 8, 9, 1, 12, 10, 11, 5],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidArgument",
            "InvalidSeeds",
            "",
            "InvalidArgument",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
        ],
    )
    .await;
    send(&mut ctx, recv, &[])
        .await
        .expect("foreign LzReceive returns Ok");
    refuse_stranger(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(gw_cfg, true, false),
                meta(f_asset, false, true),
                meta(f_state, false, true),
                meta(authority, true, true),
                meta(owner.pubkey(), true, false),
                meta(freeze, true, false),
                meta(mpl_core::ID, false, false),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::BridgeBurn { token_id: foreign }).unwrap(),
        },
        1,
        &stranger,
        &[&owner],
        "BridgeBurn stranger",
    )
    .await;

    let (f_challenge, _) = challenge_pda_for(&passport_id(), &foreign);
    let (f_answer, _) =
        derive_encumbrance_answer_pda(&source_id(), b"ans", &foreign, 0).unwrap();
    let send_foreign = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(gw_cfg, false, true),
            meta(owner.pubkey(), true, false),
            meta(owner.pubkey(), true, true),
            meta(passport_id(), false, false),
            meta(cfg, false, false),
            meta(f_asset, false, true),
            meta(f_state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            system_meta(),
            meta(f_challenge, false, false),
            meta(f_answer, false, false),
        ],
        data: borsh::to_vec(&GatewayIx::Send {
            dst_eid: 40161,
            to: [0x77; 32],
            token_id: foreign,
            native_fee: 0,
            options: vec![],
        })
        .unwrap(),
    };
    prove_mapped_rows(
        &mut ctx,
        "kar-passport",
        "BridgeBurn",
        &send_foreign,
        &[&owner],
        &[4, 0, 5, 6, 2, 1, 7, 8, 9],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "",
            "NotEnoughSigners",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            None,
            None,
        ],
    )
    .await;
    send(&mut ctx, send_foreign, &[&owner])
        .await
        .expect("foreign Send returns Ok");
}

#[tokio::test]
async fn passport_judge_conclude_and_claim_every_row() {
    let mut ctx = setup().await;
    let authority = ctx.payer.pubkey();
    let owner = Keypair::new();
    let verifier = Keypair::new();
    let judge = Keypair::new();
    let challenger = Keypair::new();
    let stranger = Keypair::new();
    for kp in [&owner, &verifier, &judge, &challenger, &stranger] {
        fund(&mut ctx, &kp.pubkey()).await;
    } // passport judge stranger

    let (pass_cfg, _) = pass_config_pda(&pass_id());
    send(
        &mut ctx,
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
        &mut ctx,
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
    for v in [&verifier, &judge] {
        let wallet = v.pubkey().to_bytes();
        send(
            &mut ctx,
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

    let (cfg, _) = config_pda(&passport_id());
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![meta(cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&PassportIx::Initialize {
                namespace: NAMESPACE,
                local_eid: 40168,
                endpoint_program: mock_endpoint_id().to_bytes(),
                dispute_deposit: 1_000_000,
                staking_program: staking_id().to_bytes(),
                forfeit_recipient: [0x44; 32],
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let (gw_cfg, _) = gateway_config_pda(&gateway_id());
    send(
        &mut ctx,
        Instruction {
            program_id: gateway_id(),
            accounts: vec![meta(gw_cfg, false, true), meta(authority, true, true), system_meta()],
            data: borsh::to_vec(&GatewayIx::Initialize {
                local_eid: 40168,
                endpoint_program: mock_endpoint_id().to_bytes(),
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
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![meta(cfg, false, true), meta(authority, true, false)],
            data: borsh::to_vec(&PassportIx::SetBridgeGateway {
                gateway: gw_cfg.to_bytes(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let token_id = token_id_from_parts(NAMESPACE, 1);
    let (asset, _) = asset_pda(&passport_id(), &token_id);
    let (state, _) = state_pda(&passport_id(), &token_id);
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, true),
                meta(asset, false, true),
                meta(state, false, true),
                meta(owner.pubkey(), true, true),
                meta(owner.pubkey(), false, false),
                meta(freeze_pda(&gateway_id()).0, false, false),
                meta(gw_cfg, false, false),
                meta(mpl_core::ID, false, false),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::MintPassport { uri: "u".into() }).unwrap(),
        },
        &[&owner],
    )
    .await
    .unwrap();
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(asset, false, false),
                meta(state, false, true),
                meta(stake_pda(&staking_id(), &verifier.pubkey().to_bytes()).0, false, false),
                meta(verifier.pubkey(), true, false),
            ],
            data: borsh::to_vec(&PassportIx::VerifyPassport { token_id }).unwrap(),
        },
        &[&verifier],
    )
    .await
    .unwrap();

    let (challenge, _) = challenge_pda_for(&passport_id(), &token_id);
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(challenger.pubkey(), true, true),
                meta(cfg, false, false),
                meta(asset, false, false),
                meta(state, false, true),
                meta(challenge, false, true),
                system_meta(),
                meta(challenger.pubkey(), true, true),
            ],
            data: borsh::to_vec(&PassportIx::OpenChallenge { token_id }).unwrap(),
        },
        &[&challenger],
    )
    .await
    .unwrap();

    let forfeit = Pubkey::new_from_array([0x44; 32]);
    let judge_ix = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(judge.pubkey(), true, false),
            meta(cfg, false, false),
            meta(asset, false, false),
            meta(state, false, true),
            meta(challenge, false, true),
            meta(forfeit, false, true),
            meta(stake_pda(&staking_id(), &judge.pubkey().to_bytes()).0, false, false),
            meta(staking_id(), false, false),
            meta(authority, true, true),
        ],
        data: borsh::to_vec(&PassportIx::JudgeChallenge {
            token_id,
            outcome: 1,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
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
            "",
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
            None,
        ],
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

    let token2 = token_id_from_parts(NAMESPACE, 2);
    let (asset2, _) = asset_pda(&passport_id(), &token2);
    let (state2, _) = state_pda(&passport_id(), &token2);
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, true),
                meta(asset2, false, true),
                meta(state2, false, true),
                meta(owner.pubkey(), true, true),
                meta(owner.pubkey(), false, false),
                meta(freeze_pda(&gateway_id()).0, false, false),
                meta(gw_cfg, false, false),
                meta(mpl_core::ID, false, false),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::MintPassport { uri: "u".into() }).unwrap(),
        },
        &[&owner],
    )
    .await
    .unwrap();
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(asset2, false, false),
                meta(state2, false, true),
                meta(stake_pda(&staking_id(), &verifier.pubkey().to_bytes()).0, false, false),
                meta(verifier.pubkey(), true, false),
            ],
            data: borsh::to_vec(&PassportIx::VerifyPassport { token_id: token2 }).unwrap(),
        },
        &[&verifier],
    )
    .await
    .unwrap();
    let (challenge2, _) = challenge_pda_for(&passport_id(), &token2);
    send(
        &mut ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(challenger.pubkey(), true, true),
                meta(cfg, false, false),
                meta(asset2, false, false),
                meta(state2, false, true),
                meta(challenge2, false, true),
                system_meta(),
                meta(challenger.pubkey(), true, true),
            ],
            data: borsh::to_vec(&PassportIx::OpenChallenge { token_id: token2 }).unwrap(),
        },
        &[&challenger],
    )
    .await
    .unwrap();
    let mut clock = ctx.banks_client.get_sysvar::<Clock>().await.unwrap();
    clock.unix_timestamp += 1_209_601;
    ctx.set_sysvar(&clock);
    let conclude = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(asset2, false, false),
            meta(state2, false, true),
            meta(challenge2, false, true),
            meta(forfeit, false, true),
            meta(authority, true, true),
        ],
        data: borsh::to_vec(&PassportIx::ConcludeChallenge { token_id: token2 }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "ConcludeChallenge",
        &conclude,
        &[],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidAccountData",
            "",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
        ],
    )
    .await;
    send(&mut ctx, conclude, &[])
        .await
        .expect("ConcludeChallenge returns Ok");

    let mint = Pubkey::default();
    let (claim_key, bump) = claim_pda(&passport_id(), &challenger.pubkey(), &mint);
    let mut claim = ClaimAccount::new(challenger.pubkey().to_bytes(), mint.to_bytes(), bump);
    claim.amount = 1_000;
    let data = borsh::to_vec(&claim).unwrap();
    ctx.set_account(
        &claim_key,
        &AccountSharedData::from(Account {
            lamports: 2_000_000,
            data,
            owner: passport_id(),
            executable: false,
            rent_epoch: 0,
        }),
    );
    let withdraw = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(challenger.pubkey(), true, true),
            meta(claim_key, false, true),
            system_meta(),
        ],
        data: borsh::to_vec(&PassportIx::WithdrawClaim).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "WithdrawClaim",
        &withdraw,
        &[&challenger],
        &["NotEnoughSigners", "InvalidSeeds", "IncorrectProgramId"],
        &[None, Some("IncorrectProgramId"), None],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        withdraw.clone(),
        0,
        &stranger,
        &[&challenger],
        "WithdrawClaim stranger",
    )
    .await;
    send(&mut ctx, withdraw, &[&challenger])
        .await
        .expect("WithdrawClaim returns Ok");
}
