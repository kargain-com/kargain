//! kar-pro-pass binding-table proofs.
//! Mint and ClosePass return Ok only when staking signs with its config PDA;
//! those valid lists are the staking Join and ClosePass instructions that CPI them.

use kar_pro_pass::instruction::PassIx;
use kar_pro_pass::seeds::{config_pda as pass_config_pda, freeze_pda, pass_asset_pda, pass_meta_pda};
use kar_pro_staking::instruction::StakingIx;
use kar_pro_staking::seeds::{config_pda, stake_pda};
use kargain_binding_table::adr::{adr_instructions, adr_rows, manifest_instructions};
use kargain_binding_table::harness::{
    add_core, assert_err_contains, meta, prove_rows, refuse_stranger, send, system_meta,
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

#[tokio::test]
async fn pass_binding_table_every_row() {
    assert_eq!(
        adr_instructions("kar-pro-pass"),
        manifest_instructions("kar-pro-pass")
    );
    assert_eq!(
        adr_rows("kar-pro-pass").len(),
        3 + 9 + 10,
        "Initialize 3 + Mint 9 + ClosePass 10"
    );

    let (mut ctx, verifier) = setup().await;
    let authority = ctx.payer.pubkey();
    let (pass_cfg, _) = pass_config_pda(&pass_id());
    let (stake_cfg, _) = config_pda(&staking_id());

    let init = init_pass_ix(authority, pass_cfg);
    prove_rows(
        &mut ctx,
        "kar-pro-pass",
        "Initialize",
        &init,
        &[],
        &["InvalidSeeds", "NotEnoughSigners", "IncorrectProgramId"],
        &[Some("IncorrectProgramId"), None, None],
    )
    .await;
    send(&mut ctx, init, &[])
        .await
        .expect("pass Initialize returns Ok");
    send(&mut ctx, init_staking_ix(authority, stake_cfg), &[])
        .await
        .expect("staking Initialize Ok");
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

    // Pass Mint account order mapped onto the Join list that CPIs Mint.
    let mint_on_join = [4usize, 0, 2, 5, 6, 7, 2, 8, 9];
    let mint_key = [
        "InvalidSeeds",
        "InvalidSeeds",
        "",
        "InvalidArgument",
        "InvalidSeeds",
        "InvalidSeeds",
        "NotEnoughSigners",
        "IncorrectProgramId",
        "IncorrectProgramId",
    ];
    let mint_program = [
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        None,
        Some("IncorrectProgramId"),
        None,
        None,
        None,
        None,
    ];
    let mint_rows: Vec<_> = adr_rows("kar-pro-pass")
        .into_iter()
        .filter(|r| r.ix == "Mint")
        .collect();
    assert_eq!(mint_rows.len(), mint_on_join.len());
    for (i, row) in mint_rows.iter().enumerate() {
        if row.any_key() && !row.proof.contains("signer") {
            continue;
        }
        let mut ix = join.clone();
        let idx = mint_on_join[i];
        kargain_binding_table::harness::expect_wrong_key(
            &mut ctx,
            ix.clone(),
            idx,
            &[&verifier],
            mint_key[i],
            &format!("Mint {} wrong key ({})", row.account, row.proof),
        )
        .await;
        if let Some(needle) = mint_program[i] {
            ix = join.clone();
            kargain_binding_table::harness::expect_wrong_program(
                &mut ctx,
                ix,
                join.accounts[idx].pubkey,
                &[&verifier],
                needle,
                &format!("Mint {} wrong program ({})", row.account, row.proof),
            )
            .await;
        }
    }
    let stranger = Keypair::new();
    send(
        &mut ctx,
        solana_program::system_instruction::transfer(&authority, &stranger.pubkey(), 1_000_000_000),
        &[],
    )
    .await
    .unwrap();
    let mint = Instruction {
        program_id: pass_id(),
        accounts: mint_on_join
            .iter()
            .enumerate()
            .map(|(i, idx)| {
                let mut m = join.accounts[*idx].clone();
                if i == 1 {
                    m.is_signer = true;
                }
                m
            })
            .collect(),
        data: borsh::to_vec(&PassIx::Mint {
            category: 0,
            name: "n".into(),
            metadata_uri: "u".into(),
        })
        .unwrap(),
    };
    refuse_stranger(
        &mut ctx,
        mint,
        1,
        &stranger,
        &[&verifier],
        "Mint stranger",
    )
    .await;
    send(&mut ctx, join, &[&verifier])
        .await
        .expect("Join / pass Mint returns Ok");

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
    // ClosePass pass accounts: config, staking_config, asset, meta, freeze, holder, rent_recipient, payer, core, system
    let close_on_join = [4usize, 0, 5, 6, 7, 2, 8, 2, 9, 10];
    let close_key = [
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "InvalidSeeds",
        "",
        "",
        "NotEnoughSigners",
        "IncorrectProgramId",
        "IncorrectProgramId",
    ];
    let close_program = [
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        None,
        None,
        None,
        None,
        None,
    ];
    let close_rows: Vec<_> = adr_rows("kar-pro-pass")
        .into_iter()
        .filter(|r| r.ix == "ClosePass")
        .collect();
    assert_eq!(close_rows.len(), close_on_join.len());
    for (i, row) in close_rows.iter().enumerate() {
        if row.any_key() && !row.proof.contains("signer") {
            continue;
        }
        let idx = close_on_join[i];
        kargain_binding_table::harness::expect_wrong_key(
            &mut ctx,
            close.clone(),
            idx,
            &[&verifier],
            close_key[i],
            &format!("ClosePass {} wrong key ({})", row.account, row.proof),
        )
        .await;
        if let Some(needle) = close_program[i] {
            kargain_binding_table::harness::expect_wrong_program(
                &mut ctx,
                close.clone(),
                close.accounts[idx].pubkey,
                &[&verifier],
                needle,
                &format!("ClosePass {} wrong program ({})", row.account, row.proof),
            )
            .await;
        }
    }
    let close_pass = Instruction {
        program_id: pass_id(),
        accounts: close_on_join
            .iter()
            .enumerate()
            .map(|(i, idx)| {
                let mut m = close.accounts[*idx].clone();
                if i == 1 {
                    m.is_signer = true;
                }
                m
            })
            .collect(),
        data: borsh::to_vec(&PassIx::ClosePass {
            holder: wallet,
        })
        .unwrap(),
    };
    refuse_stranger(
        &mut ctx,
        close_pass,
        1,
        &stranger,
        &[&verifier],
        "ClosePass stranger",
    )
    .await;
    send(&mut ctx, close, &[&verifier])
        .await
        .expect("staking ClosePass / pass ClosePass returns Ok");
}

#[tokio::test]
async fn pass_named_caller_refuses_another_signer() {
    let (mut ctx, _verifier) = setup().await;
    let authority = ctx.payer.pubkey();
    let (pass_cfg, _) = pass_config_pda(&pass_id());
    send(&mut ctx, init_pass_ix(authority, pass_cfg), &[])
        .await
        .unwrap();

    let stranger = Keypair::new();
    let mint = Instruction {
        program_id: pass_id(),
        accounts: vec![
            meta(pass_cfg, false, false),
            meta(config_pda(&staking_id()).0, false, false),
            meta(stranger.pubkey(), false, false),
            meta(pass_asset_pda(&pass_id(), &stranger.pubkey().to_bytes()).0, false, true),
            meta(pass_meta_pda(&pass_id(), &stranger.pubkey().to_bytes()).0, false, true),
            meta(freeze_pda(&pass_id()).0, false, false),
            meta(stranger.pubkey(), true, true),
            meta(mpl_core::ID, false, false),
            system_meta(),
        ],
        data: borsh::to_vec(&PassIx::Mint {
            category: 0,
            name: "n".into(),
            metadata_uri: "u".into(),
        })
        .unwrap(),
    };
    assert_err_contains(
        send(&mut ctx, mint, &[&stranger]).await,
        "OnlyStaking",
        "Mint stranger is not staking",
    );
}
