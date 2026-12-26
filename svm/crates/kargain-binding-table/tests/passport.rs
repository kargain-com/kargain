//! kar-passport binding-table proofs for instructions a client can send to Ok.

use kar_passport::challenge::challenge_pda_for;
use kar_passport::instruction::PassportIx;
use kar_passport::seeds::{asset_pda, config_pda, record_pda, state_pda};
use kar_passport::state::token_id_from_parts;
use kargain_binding_table::adr::{adr_instructions, adr_rows, manifest_instructions};
use kargain_binding_table::harness::{add_core, meta, prove_rows, refuse_stranger, send, system_meta};
use kar_gateway::seeds::freeze_pda;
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

async fn setup() -> solana_program_test::ProgramTestContext {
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
    add_core(&mut pt);
    pt.start_with_context().await
}

fn passport_init(authority: Pubkey, config: Pubkey) -> Instruction {
    Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(config, false, true),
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
    }
}

fn gateway_init(authority: Pubkey) -> Instruction {
    let (config, _) = kar_gateway::seeds::config_pda(&gateway_id());
    Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(config, false, true),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&kar_gateway::instruction::GatewayIx::Initialize {
            local_eid: 40168,
            endpoint_program: [0x33; 32],
            passport_program: passport_id().to_bytes(),
            namespace: NAMESPACE,
        })
        .unwrap(),
    }
}

#[tokio::test]
async fn passport_binding_table_client_instructions() {
    assert_eq!(
        adr_instructions("kar-passport"),
        manifest_instructions("kar-passport")
    );
    assert_eq!(manifest_instructions("kar-passport").len(), 23);

    let mut ctx = setup().await;
    let authority = ctx.payer.pubkey();
    let (cfg, _) = config_pda(&passport_id());
    let stranger = Keypair::new();
    send(&mut ctx, solana_program::system_instruction::transfer(&authority, &stranger.pubkey(), 1_000_000_000), &[]).await.unwrap();

    let init = passport_init(authority, cfg);
    prove_rows(
        &mut ctx,
        "kar-passport",
        "Initialize",
        &init,
        &[],
        &["InvalidSeeds", "NotEnoughSigners", "IncorrectProgramId"],
        &[Some("IncorrectProgramId"), None, None],
    )
    .await;
    send(&mut ctx, init, &[])
        .await
        .expect("Initialize returns Ok");
    send(&mut ctx, gateway_init(authority), &[])
        .await
        .expect("gateway Initialize Ok");
    let (gw_cfg, _) = kar_gateway::seeds::config_pda(&gateway_id());

    let set_gw = Instruction {
        program_id: passport_id(),
        accounts: vec![meta(cfg, false, true), meta(authority, true, false)],
        data: borsh::to_vec(&PassportIx::SetBridgeGateway {
            gateway: gw_cfg.to_bytes(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "SetBridgeGateway",
        &set_gw,
        &[],
        &["InvalidSeeds", "NotEnoughSigners"],
        &[Some("IncorrectProgramId"), None],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_gw.clone(),
        1,
        &stranger,
        &[],
        "SetBridgeGateway every-row stranger",
    )
    .await;
    send(&mut ctx, set_gw, &[])
        .await
        .expect("SetBridgeGateway returns Ok");

    let token_id = token_id_from_parts(NAMESPACE, 1);
    let (asset, _) = asset_pda(&passport_id(), &token_id);
    let (state, _) = state_pda(&passport_id(), &token_id);
    let (freeze, _) = freeze_pda(&gateway_id());
    let owner = Keypair::new();
    send(
        &mut ctx,
        solana_program::system_instruction::transfer(&authority, &owner.pubkey(), 5_000_000_000),
        &[],
    )
    .await
    .unwrap();

    let mint = Instruction {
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
        data: borsh::to_vec(&PassportIx::MintPassport {
            uri: "u".into(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "MintPassport",
        &mint,
        &[&owner],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "NotEnoughSigners",
            "",
            "InvalidSeeds",
            "NotBridgeGateway",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            None,
            None,
        ],
    )
    .await;
    send(&mut ctx, mint, &[&owner])
        .await
        .expect("MintPassport returns Ok");

    let set_uri = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(asset, false, true),
            meta(state, false, true),
            meta(owner.pubkey(), true, false),
            meta(owner.pubkey(), true, true),
            meta(mpl_core::ID, false, false),
            system_meta(),
        ],
        data: borsh::to_vec(&PassportIx::SetPassportUri {
            token_id,
            uri: "u2".into(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "SetPassportUri",
        &set_uri,
        &[&owner],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "NotEnoughSigners",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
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
    refuse_stranger(
        &mut ctx,
        set_uri.clone(),
        3,
        &stranger,
        &[&owner],
        "SetPassportUri stranger",
    )
    .await;
    send(&mut ctx, set_uri, &[&owner])
        .await
        .expect("SetPassportUri returns Ok");

    let source = Pubkey::new_from_array([0x71; 32]);
    let add_src = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, true),
            meta(authority, true, false),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&PassportIx::AddEncumbranceSource {
            program_id: source.to_bytes(),
            seed_prefix: b"ans".to_vec(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "AddEncumbranceSource",
        &add_src,
        &[],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "NotEnoughSigners",
            "IncorrectProgramId",
        ],
        &[Some("IncorrectProgramId"), None, None, None],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        add_src.clone(),
        1,
        &stranger,
        &[],
        "AddEncumbranceSource stranger",
    )
    .await;
    send(&mut ctx, add_src, &[])
        .await
        .expect("AddEncumbranceSource returns Ok");

    let (challenge, _) = challenge_pda_for(&passport_id(), &token_id);
    let (answer, _) =
        kargain_encumbrance::derive_encumbrance_answer_pda(&source, b"ans", &token_id, 0).unwrap();
    let may = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(asset, false, false),
            meta(challenge, false, false),
            meta(answer, false, false),
        ],
        data: borsh::to_vec(&PassportIx::May {
            token_id,
            intent: 0,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "May",
        &may,
        &[],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "SourceUnanswerable",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
        ],
    )
    .await;
    send(&mut ctx, may, &[]).await.expect("May returns Ok");

    let (record0, _) = record_pda(&passport_id(), &token_id, 0);
    let append = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(asset, false, false),
            meta(state, false, true),
            meta(record0, false, true),
            meta(owner.pubkey(), true, false),
            meta(owner.pubkey(), true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&PassportIx::AppendRecord {
            token_id,
            record_type: "note".into(),
            description: "d".into(),
            evidence_cid: "c".into(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "AppendRecord",
        &append,
        &[&owner],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "NotEnoughSigners",
            "NotEnoughSigners",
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
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        append.clone(),
        4,
        &stranger,
        &[&owner],
        "AppendRecord stranger",
    )
    .await;
    send(&mut ctx, append, &[&owner])
        .await
        .expect("AppendRecord returns Ok");

    let set_stake = Instruction {
        program_id: passport_id(),
        accounts: vec![meta(cfg, false, true), meta(authority, true, false)],
        data: borsh::to_vec(&PassportIx::SetStakingProgram {
            staking_program: [0x52; 32],
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "SetStakingProgram",
        &set_stake,
        &[],
        &["InvalidSeeds", "NotEnoughSigners"],
        &[Some("IncorrectProgramId"), None],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_stake.clone(),
        1,
        &stranger,
        &[],
        "SetStakingProgram stranger",
    )
    .await;
    send(&mut ctx, set_stake, &[])
        .await
        .expect("SetStakingProgram returns Ok");

    let set_dep = Instruction {
        program_id: passport_id(),
        accounts: vec![meta(cfg, false, true), meta(authority, true, false)],
        data: borsh::to_vec(&PassportIx::SetDisputeDeposit {
            dispute_deposit: 2_000_000,
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "SetDisputeDeposit",
        &set_dep,
        &[],
        &["InvalidSeeds", "NotEnoughSigners"],
        &[Some("IncorrectProgramId"), None],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_dep.clone(),
        1,
        &stranger,
        &[],
        "SetDisputeDeposit stranger",
    )
    .await;
    send(&mut ctx, set_dep, &[])
        .await
        .expect("SetDisputeDeposit returns Ok");

    let (record1, _) = record_pda(&passport_id(), &token_id, 1);
    let report = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(asset, false, false),
            meta(state, false, true),
            meta(record1, false, true),
            meta(owner.pubkey(), true, false),
            meta(owner.pubkey(), true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&PassportIx::ReportDiscrepancy {
            token_id,
            description: "d".into(),
            evidence_cid: "c".into(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "ReportDiscrepancy",
        &report,
        &[&owner],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "NotEnoughSigners",
            "NotEnoughSigners",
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
        ],
    )
    .await;
    send(&mut ctx, report, &[&owner])
        .await
        .expect("ReportDiscrepancy returns Ok");

    let remove_src = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(cfg, false, true),
            meta(authority, true, false),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&PassportIx::RemoveEncumbranceSource {
            program_id: [0x71; 32],
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "RemoveEncumbranceSource",
        &remove_src,
        &[],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "NotEnoughSigners",
            "IncorrectProgramId",
        ],
        &[Some("IncorrectProgramId"), None, None, None],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        remove_src.clone(),
        1,
        &stranger,
        &[],
        "RemoveEncumbranceSource stranger",
    )
    .await;
    send(&mut ctx, remove_src, &[])
        .await
        .expect("RemoveEncumbranceSource returns Ok");

    let new_owner = Keypair::new();
    let transfer = Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(asset, false, true),
            meta(state, false, true),
            meta(owner.pubkey(), true, false),
            meta(new_owner.pubkey(), false, false),
            meta(owner.pubkey(), true, true),
            meta(mpl_core::ID, false, false),
            system_meta(),
        ],
        data: borsh::to_vec(&PassportIx::TransferPassport { token_id }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-passport",
        "TransferPassport",
        &transfer,
        &[&owner],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "NotEnoughSigners",
            "",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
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
    refuse_stranger(
        &mut ctx,
        transfer.clone(),
        2,
        &stranger,
        &[&owner],
        "TransferPassport stranger",
    )
    .await;
    send(&mut ctx, transfer, &[&owner])
        .await
        .expect("TransferPassport returns Ok");
}

#[tokio::test]
async fn passport_named_caller_refuses_another_signer() {
    let mut ctx = setup().await;
    let authority = ctx.payer.pubkey();
    let (cfg, _) = config_pda(&passport_id());
    send(&mut ctx, passport_init(authority, cfg), &[])
        .await
        .unwrap();
    let stranger = Keypair::new();
    send(
        &mut ctx,
        solana_program::system_instruction::transfer(&authority, &stranger.pubkey(), 1_000_000_000),
        &[],
    )
    .await
    .unwrap();
    let ix = Instruction {
        program_id: passport_id(),
        accounts: vec![meta(cfg, false, true), meta(stranger.pubkey(), true, false)],
        data: borsh::to_vec(&PassportIx::SetBridgeGateway {
            gateway: kar_gateway::seeds::config_pda(&gateway_id()).0.to_bytes(),
        })
        .unwrap(),
    };
    kargain_binding_table::harness::assert_err_contains(
        send(&mut ctx, ix, &[&stranger]).await,
        "NotOwner",
        "SetBridgeGateway stranger",
    );
}
