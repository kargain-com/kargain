//! kar-pro-staking binding-table proofs: valid Ok list, then every ADR row.

use kar_pro_pass::instruction::PassIx;
use kar_pro_pass::seeds::{config_pda as pass_config_pda, freeze_pda, pass_asset_pda, pass_meta_pda};
use kar_pro_staking::instruction::StakingIx;
use kar_pro_staking::seeds::{config_pda, stake_pda};
use kargain_binding_table::adr::{adr_instructions, adr_rows, manifest_instructions};
use kargain_binding_table::harness::{
    add_core, assert_err_contains, meta, prove_rows, send, system_meta,
};
use solana_keypair::Keypair;
use solana_program::instruction::Instruction;
use solana_program::pubkey::Pubkey;
use solana_program_test::{processor, tokio, ProgramTest};
use solana_signer::Signer;

fn staking_id() -> Pubkey {
    Pubkey::new_from_array([0x51; 32])
}
fn pass_id() -> Pubkey {
    Pubkey::new_from_array([0x52; 32])
}

async fn setup() -> (solana_program_test::ProgramTestContext, Keypair) {
    let mut pt = ProgramTest::new(
        "kar_pro_staking",
        staking_id(),
        processor!(kar_pro_staking::process_instruction),
    );
    pt.prefer_bpf(false);
    pt.add_program(
        "kar_pro_pass",
        pass_id(),
        processor!(kar_pro_pass::process_instruction),
    );
    add_core(&mut pt);
    let ctx = pt.start_with_context().await;
    (ctx, Keypair::new())
}

fn init_staking_ix(authority: Pubkey, config: Pubkey) -> Instruction {
    Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(config, false, true),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&StakingIx::Initialize {
            pass_program: pass_id().to_bytes(),
            min_stake_lamports: 1,
            min_stake_floor_lamports: 1,
            unbonding_period_secs: 1,
        })
        .unwrap(),
    }
}

fn init_pass_ix(authority: Pubkey, config: Pubkey) -> Instruction {
    Instruction {
        program_id: pass_id(),
        accounts: vec![
            meta(config, false, true),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&PassIx::Initialize {
            staking_program: staking_id().to_bytes(),
        })
        .unwrap(),
    }
}

#[tokio::test]
async fn staking_binding_table_every_row() {
    assert_eq!(
        adr_instructions("kar-pro-staking"),
        manifest_instructions("kar-pro-staking")
    );
    assert_eq!(adr_rows("kar-pro-staking").len(), 35);

    let (mut ctx, verifier) = setup().await;
    let authority = ctx.payer.pubkey();
    let (pass_cfg, _) = pass_config_pda(&pass_id());
    let (stake_cfg, _) = config_pda(&staking_id());

    let init = init_staking_ix(authority, stake_cfg);
    prove_rows(
        &mut ctx,
        "kar-pro-staking",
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

    send(&mut ctx, init_pass_ix(authority, pass_cfg), &[])
        .await
        .expect("pass Initialize Ok");

    send(
        &mut ctx,
        solana_program::system_instruction::transfer(&authority, &verifier.pubkey(), 10_000_000_000),
        &[],
    )
    .await
    .unwrap();

    let wallet = verifier.pubkey().to_bytes();
    let (stake, _) = stake_pda(&staking_id(), &wallet);
    let (pass_asset, _) = pass_asset_pda(&pass_id(), &wallet);
    let (pass_meta, _) = pass_meta_pda(&pass_id(), &wallet);
    let (pass_freeze, _) = freeze_pda(&pass_id());

    let join = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(verifier.pubkey(), true, true),
            meta(pass_id(), false, false),
            meta(pass_cfg, false, true),
            meta(pass_asset, false, true),
            meta(pass_meta, false, true),
            meta(pass_freeze, false, false),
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
    };
    prove_rows(
        &mut ctx,
        "kar-pro-staking",
        "Join",
        &join,
        &[&verifier],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidArgument",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
        ],
    )
    .await;
    send(&mut ctx, join, &[&verifier])
        .await
        .expect("Join returns Ok");

    let set_fee = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(verifier.pubkey(), true, false),
        ],
        data: borsh::to_vec(&StakingIx::SetVerificationFee { fee: 1 }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-pro-staking",
        "SetVerificationFee",
        &set_fee,
        &[&verifier],
        &["InvalidSeeds", "InvalidSeeds", "NotEnoughSigners"],
        &[Some("IncorrectProgramId"), Some("IncorrectProgramId"), None],
    )
    .await;
    send(&mut ctx, set_fee, &[&verifier])
        .await
        .expect("SetVerificationFee returns Ok");

    let set_min = Instruction {
        program_id: staking_id(),
        accounts: vec![meta(stake_cfg, false, true), meta(authority, true, false)],
        data: borsh::to_vec(&StakingIx::SetMinStakeNative { lamports: 1 }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-pro-staking",
        "SetMinStakeNative",
        &set_min,
        &[],
        &["InvalidSeeds", "NotEnoughSigners"],
        &[Some("IncorrectProgramId"), None],
    )
    .await;
    send(&mut ctx, set_min, &[])
        .await
        .expect("SetMinStakeNative returns Ok");

    let leave = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(verifier.pubkey(), true, false),
        ],
        data: borsh::to_vec(&StakingIx::Leave).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-pro-staking",
        "Leave",
        &leave,
        &[&verifier],
        &["InvalidSeeds", "InvalidSeeds", "NotEnoughSigners"],
        &[Some("IncorrectProgramId"), Some("IncorrectProgramId"), None],
    )
    .await;
    send(&mut ctx, leave, &[&verifier])
        .await
        .expect("Leave returns Ok");

    let close = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(verifier.pubkey(), true, true),
            meta(pass_id(), false, false),
            meta(pass_cfg, false, true),
            meta(pass_asset, false, true),
            meta(pass_meta, false, true),
            meta(pass_freeze, false, false),
            meta(authority, false, true),
            meta(mpl_core::ID, false, false),
            system_meta(),
        ],
        data: borsh::to_vec(&StakingIx::ClosePass).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-pro-staking",
        "ClosePass",
        &close,
        &[&verifier],
        &[
            "InvalidSeeds",
            "InvalidSeeds",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "",
            "IncorrectProgramId",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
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
    send(&mut ctx, close, &[&verifier])
        .await
        .expect("ClosePass returns Ok");

    let mut clock = ctx
        .banks_client
        .get_sysvar::<solana_program::clock::Clock>()
        .await
        .unwrap();
    clock.unix_timestamp = clock.unix_timestamp.saturating_add(10);
    ctx.set_sysvar(&clock);
    let claim = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(verifier.pubkey(), true, true),
        ],
        data: borsh::to_vec(&StakingIx::ClaimStake).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-pro-staking",
        "ClaimStake",
        &claim,
        &[&verifier],
        &["InvalidSeeds", "InvalidSeeds", "NotEnoughSigners"],
        &[Some("IncorrectProgramId"), Some("IncorrectProgramId"), None],
    )
    .await;
    send(&mut ctx, claim, &[&verifier])
        .await
        .expect("ClaimStake returns Ok");
}

#[tokio::test]
async fn staking_named_caller_refuses_another_signer() {
    let (mut ctx, verifier) = setup().await;
    let authority = ctx.payer.pubkey();
    let (pass_cfg, _) = pass_config_pda(&pass_id());
    let (stake_cfg, _) = config_pda(&staking_id());
    send(&mut ctx, init_pass_ix(authority, pass_cfg), &[])
        .await
        .unwrap();
    send(&mut ctx, init_staking_ix(authority, stake_cfg), &[])
        .await
        .unwrap();
    send(
        &mut ctx,
        solana_program::system_instruction::transfer(&authority, &verifier.pubkey(), 10_000_000_000),
        &[],
    )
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

    let set_min = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, true),
            meta(stranger.pubkey(), true, false),
        ],
        data: borsh::to_vec(&StakingIx::SetMinStakeNative { lamports: 2 }).unwrap(),
    };
    assert_err_contains(
        send(&mut ctx, set_min, &[&stranger]).await,
        "Custom",
        "SetMinStakeNative stranger",
    );

    let wallet = verifier.pubkey().to_bytes();
    let (stake, _) = stake_pda(&staking_id(), &wallet);
    let (pass_asset, _) = pass_asset_pda(&pass_id(), &wallet);
    let (pass_meta, _) = pass_meta_pda(&pass_id(), &wallet);
    let (pass_freeze, _) = freeze_pda(&pass_id());
    let join = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(verifier.pubkey(), true, true),
            meta(pass_id(), false, false),
            meta(pass_cfg, false, true),
            meta(pass_asset, false, true),
            meta(pass_meta, false, true),
            meta(pass_freeze, false, false),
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
    };
    let mut join_as_stranger = join.clone();
    join_as_stranger.accounts[2] = meta(stranger.pubkey(), true, true);
    assert_err_contains(
        send(&mut ctx, join_as_stranger, &[&stranger]).await,
        "InvalidSeeds",
        "Join stranger",
    );

    send(&mut ctx, join, &[&verifier]).await.unwrap();

    let set_fee = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(stranger.pubkey(), true, false),
        ],
        data: borsh::to_vec(&StakingIx::SetVerificationFee { fee: 2 }).unwrap(),
    };
    assert_err_contains(
        send(&mut ctx, set_fee, &[&stranger]).await,
        "InvalidSeeds",
        "SetVerificationFee stranger",
    );

    let leave = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(stranger.pubkey(), true, false),
        ],
        data: borsh::to_vec(&StakingIx::Leave).unwrap(),
    };
    assert_err_contains(
        send(&mut ctx, leave, &[&stranger]).await,
        "InvalidSeeds",
        "Leave stranger",
    );

    send(
        &mut ctx,
        Instruction {
            program_id: staking_id(),
            accounts: vec![
                meta(stake_cfg, false, false),
                meta(stake, false, true),
                meta(verifier.pubkey(), true, false),
            ],
            data: borsh::to_vec(&StakingIx::Leave).unwrap(),
        },
        &[&verifier],
    )
    .await
    .unwrap();

    let close = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(stranger.pubkey(), true, true),
            meta(pass_id(), false, false),
            meta(pass_cfg, false, true),
            meta(pass_asset, false, true),
            meta(pass_meta, false, true),
            meta(pass_freeze, false, false),
            meta(authority, false, true),
            meta(mpl_core::ID, false, false),
            system_meta(),
        ],
        data: borsh::to_vec(&StakingIx::ClosePass).unwrap(),
    };
    assert_err_contains(
        send(&mut ctx, close, &[&stranger]).await,
        "InvalidSeeds",
        "ClosePass stranger",
    );

    let mut clock = ctx
        .banks_client
        .get_sysvar::<solana_program::clock::Clock>()
        .await
        .unwrap();
    clock.unix_timestamp = clock.unix_timestamp.saturating_add(10);
    ctx.set_sysvar(&clock);
    let claim = Instruction {
        program_id: staking_id(),
        accounts: vec![
            meta(stake_cfg, false, false),
            meta(stake, false, true),
            meta(stranger.pubkey(), true, true),
        ],
        data: borsh::to_vec(&StakingIx::ClaimStake).unwrap(),
    };
    assert_err_contains(
        send(&mut ctx, claim, &[&stranger]).await,
        "InvalidSeeds",
        "ClaimStake stranger",
    );
}
