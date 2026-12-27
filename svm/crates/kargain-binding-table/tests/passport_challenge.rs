//! Passport verify, attestation, and challenge binding rows.

use kar_passport::challenge::challenge_pda_for;
use kar_passport::instruction::PassportIx;
use kar_passport::seeds::{asset_pda, config_pda, record_pda, state_pda};
use kar_passport::state::token_id_from_parts;
use kar_pro_pass::instruction::PassIx;
use kar_pro_pass::seeds::{config_pda as pass_config_pda, freeze_pda as pass_freeze, pass_asset_pda, pass_meta_pda};
use kar_pro_staking::instruction::StakingIx;
use kar_pro_staking::seeds::{config_pda as staking_config_pda, stake_pda};
use kargain_binding_table::harness::{add_core, meta, prove_rows, refuse_stranger, send, system_meta};
use solana_keypair::Keypair;
use solana_program::instruction::Instruction;
use solana_program::pubkey::Pubkey;
use solana_program_test::{processor, tokio, ProgramTest};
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

#[tokio::test]
async fn passport_verify_challenge_every_row() {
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
    let mut ctx = pt.start_with_context().await;
    let authority = ctx.payer.pubkey();
    let owner = Keypair::new();
    let verifier = Keypair::new();
    let judge = Keypair::new();
    let challenger = Keypair::new();
    let stranger = Keypair::new();
    for kp in [&owner, &verifier, &judge, &challenger, &stranger] { // passport challenge stranger
        send(
            &mut ctx,
            solana_program::system_instruction::transfer(&authority, &kp.pubkey(), 5_000_000_000),
            &[],
        )
        .await
        .unwrap();
    }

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
                endpoint_program: [0x33; 32],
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
    let (gw_cfg, _) = kar_gateway::seeds::config_pda(&gateway_id());
    send(
        &mut ctx,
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
                meta(kar_gateway::seeds::freeze_pda(&gateway_id()).0, false, false),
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

    let stake_v = stake_pda(&staking_id(), &verifier.pubkey().to_bytes()).0;
    let verify = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(asset, false, false),
            meta(state, false, true),
            meta(stake_v, false, false),
            meta(verifier.pubkey(), true, false),
        ],
        data: borsh::to_vec(&PassportIx::VerifyPassport { token_id }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "VerifyPassport",
        &verify,
        &[&verifier],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "SourceUnanswerable",
            "NotEnoughSigners",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
            None,
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        verify.clone(),
        4,
        &stranger,
        &[&verifier],
        "VerifyPassport stranger",
    )
    .await;
    send(&mut ctx, verify, &[&verifier])
        .await
        .expect("VerifyPassport returns Ok");

    let (record0, _) = record_pda(&passport_id(), &token_id, 0);
    let attest = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(asset, false, false),
            meta(state, false, true),
            meta(record0, false, true),
            meta(verifier.pubkey(), true, false),
            meta(stake_v, false, false),
            meta(verifier.pubkey(), true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&PassportIx::AppendAttestation {
            token_id,
            description: "d".into(),
            evidence_cid: "c".into(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "AppendAttestation",
        &attest,
        &[&verifier],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "NotEnoughSigners",
            "SourceUnanswerable",
            "NotEnoughSigners",
            "IncorrectProgramId",
        ],
        &[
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
        attest.clone(),
        4,
        &stranger,
        &[&verifier],
        "AppendAttestation stranger",
    )
    .await;
    send(&mut ctx, attest, &[&verifier])
        .await
        .expect("AppendAttestation returns Ok");

    let (challenge, _) = challenge_pda_for(&passport_id(), &token_id);
    let open = Instruction {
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
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "OpenChallenge",
        &open,
        &[&challenger],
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
        open.clone(),
        0,
        &stranger,
        &[&challenger],
        "OpenChallenge stranger",
    )
    .await;
    send(&mut ctx, open, &[&challenger])
        .await
        .expect("OpenChallenge returns Ok");

    let (record1, _) = record_pda(&passport_id(), &token_id, 1);
    let withdraw = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(challenger.pubkey(), true, true),
            meta(cfg, false, false),
            meta(asset, false, false),
            meta(state, false, true),
            meta(challenge, false, true),
            meta(record1, false, true),
            system_meta(),
            meta(challenger.pubkey(), true, true),
        ],
        data: borsh::to_vec(&PassportIx::WithdrawChallenge { token_id }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "WithdrawChallenge",
        &withdraw,
        &[&challenger],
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
    )
    .await;
    refuse_stranger(
        &mut ctx,
        withdraw.clone(),
        0,
        &stranger,
        &[&challenger],
        "WithdrawChallenge stranger",
    )
    .await;
    send(&mut ctx, withdraw, &[&challenger])
        .await
        .expect("WithdrawChallenge returns Ok");
}
