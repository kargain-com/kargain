//! kar-gateway binding-table proofs, including both Send forms.

use kar_gateway::endpoint_v2::production_endpoint_v2;
use kar_gateway::instruction::GatewayIx;
use kar_gateway::lz_receive_types::{
    MOCK_LZ_RECEIVE_ACCOUNTS, PRODUCTION_LZ_RECEIVE_ACCOUNTS,
};
use kar_gateway::lz_receive_v2::{
    lz_receive_types_pda, IX_LZ_RECEIVE_ANCHOR, IX_LZ_RECEIVE_TYPES_INFO,
    IX_LZ_RECEIVE_TYPES_V2, LzReceiveParams,
};
use kar_gateway::peer::{peer_pda, HUB_EID};
use kar_gateway::seeds::{config_pda, freeze_pda};
use kar_passport::instruction::PassportIx;
use kar_passport::seeds::{asset_pda, config_pda as passport_config_pda, state_pda};
use kar_passport::state::token_id_from_parts;
use kargain_binding_table::adr::{adr_instructions, manifest_instructions};
use kargain_binding_table::harness::{
    add_core, meta, prove_rows, prove_rows_form, refuse_other_signer, refuse_stranger, send, system_meta, ListForm,
};
use kargain_onft_codec::{abi_encode_string, encode};
use solana_account::{Account, AccountSharedData};
use solana_keypair::Keypair;
use solana_program::instruction::Instruction;
use solana_program::program_error::ProgramError;
use solana_program::pubkey::Pubkey;
use solana_program_test::{processor, tokio, ProgramTest, ProgramTestContext};
use solana_signer::Signer;

const NAMESPACE: u128 = 7;

fn gateway_id() -> Pubkey {
    Pubkey::new_from_array([0x62; 32])
}
fn passport_id() -> Pubkey {
    Pubkey::new_from_array([0x61; 32])
}
fn mock_endpoint_id() -> Pubkey {
    Pubkey::new_from_array([0x33; 32])
}
fn send_library_id() -> Pubkey {
    Pubkey::new_from_array([0x44; 32])
}

/// Addresses of the pinned LayerZero SDK (`@layerzerolabs/lz-solana-sdk-v2` 3.0.168).
/// Send metas follow `getSendIXAccountMetaForCPI`: the message library is
/// `[MessageLib]` under the send-library program, then `[MessageLib, message library]`
/// under the endpoint. The event authority is `[__event_authority]` and is not created.
fn sdk_pda(program: &Pubkey, seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}
fn sdk_send_accounts(
    endpoint: &Pubkey,
    oapp: &Pubkey,
    dst_eid: u32,
    peer: &[u8; 32],
    send_library_program: &Pubkey,
) -> [Pubkey; 6] {
    let dst = dst_eid.to_be_bytes();
    let message_library = sdk_pda(send_library_program, &[b"MessageLib"]);
    [
        sdk_pda(endpoint, &[b"SendLibraryConfig", oapp.as_ref(), &dst]),
        sdk_pda(endpoint, &[b"SendLibraryConfig", &dst]),
        sdk_pda(endpoint, &[b"MessageLib", message_library.as_ref()]),
        sdk_pda(endpoint, &[b"Endpoint"]),
        sdk_pda(endpoint, &[b"Nonce", oapp.as_ref(), &dst, peer]),
        sdk_pda(endpoint, &[b"__event_authority"]),
    ]
}
fn sdk_clear_accounts(
    endpoint: &Pubkey,
    receiver: &Pubkey,
    src_eid: u32,
    sender: &[u8; 32],
    nonce: u64,
) -> [Pubkey; 5] {
    let src = src_eid.to_be_bytes();
    let nonce_bytes = nonce.to_be_bytes();
    [
        sdk_pda(endpoint, &[b"OApp", receiver.as_ref()]),
        sdk_pda(endpoint, &[b"Nonce", receiver.as_ref(), &src, sender]),
        sdk_pda(
            endpoint,
            &[b"PayloadHash", receiver.as_ref(), &src, sender, &nonce_bytes],
        ),
        sdk_pda(endpoint, &[b"Endpoint"]),
        sdk_pda(endpoint, &[b"__event_authority"]),
    ]
}

fn test_endpoint(
    _program_id: &Pubkey,
    _accounts: &[solana_program::account_info::AccountInfo],
    _data: &[u8],
) -> Result<(), ProgramError> {
    Ok(())
}

async fn setup_mock() -> ProgramTestContext {
    let mut pt = ProgramTest::new(
        "kar_gateway",
        gateway_id(),
        processor!(kar_gateway::process_instruction),
    );
    pt.prefer_bpf(false);
    pt.add_program(
        "kar_passport",
        passport_id(),
        processor!(kar_passport::process_instruction),
    );
    pt.add_program(
        "mock_endpoint",
        mock_endpoint_id(),
        processor!(mock_endpoint::process_instruction),
    );
    add_core(&mut pt);
    pt.start_with_context().await
}

async fn setup_production() -> ProgramTestContext {
    let mut pt = ProgramTest::new(
        "kar_gateway",
        gateway_id(),
        processor!(kar_gateway::process_instruction),
    );
    pt.prefer_bpf(false);
    pt.add_program(
        "kar_passport",
        passport_id(),
        processor!(kar_passport::process_instruction),
    );
    pt.add_program(
        "production_endpoint",
        production_endpoint_v2(),
        processor!(test_endpoint),
    );
    pt.add_program(
        "send_library",
        send_library_id(),
        processor!(test_endpoint),
    );
    add_core(&mut pt);
    pt.start_with_context().await
}

fn plant(ctx: &mut ProgramTestContext, key: Pubkey, owner: Pubkey) {
    ctx.set_account(
        &key,
        &AccountSharedData::from(Account {
            lamports: 1_000_000,
            data: vec![1],
            owner,
            executable: false,
            rent_epoch: 0,
        }),
    );
}

fn init_ix(authority: Pubkey, config: Pubkey, endpoint: Pubkey) -> Instruction {
    Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(config, false, true),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&GatewayIx::Initialize {
            local_eid: 40168,
            endpoint_program: endpoint.to_bytes(),
            passport_program: passport_id().to_bytes(),
            namespace: NAMESPACE,
        })
        .unwrap(),
    }
}

fn passport_init(authority: Pubkey) -> Instruction {
    Instruction {
        program_id: passport_id(),
        accounts: vec![
            meta(passport_config_pda(&passport_id()).0, false, true),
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

#[tokio::test]
async fn gateway_binding_table_admin_instructions() {
    assert_eq!(
        adr_instructions("kar-gateway"),
        manifest_instructions("kar-gateway")
    );
    assert_eq!(manifest_instructions("kar-gateway").len(), 8);

    let mut ctx = setup_mock().await;
    let authority = ctx.payer.pubkey();
    let (cfg, _) = config_pda(&gateway_id());
    let stranger = Keypair::new();
    send(&mut ctx, solana_program::system_instruction::transfer(&authority, &stranger.pubkey(), 1_000_000_000), &[]).await.unwrap();
    let init = init_ix(authority, cfg, mock_endpoint_id());
    prove_rows(
        &mut ctx,
        "kar-gateway",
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

    let (peer, _) = peer_pda(&gateway_id(), &cfg, HUB_EID);
    let set_peer = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(authority, true, false),
            meta(peer, false, true),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&GatewayIx::SetPeer {
            remote_eid: HUB_EID,
            peer: [0x55; 32],
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "SetPeer",
        &set_peer,
        &[],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "InvalidSeeds",
            "NotEnoughSigners",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            None,
            None,
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        set_peer.clone(),
        1,
        &stranger,
        &[],
        "SetPeer every-row stranger",
    )
    .await;
    send(&mut ctx, set_peer, &[])
        .await
        .expect("SetPeer returns Ok");

    let (types, _) = lz_receive_types_pda(&gateway_id(), &cfg);
    let init_types = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(authority, true, false),
            meta(types, false, true),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&GatewayIx::InitLzReceiveTypes).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "InitLzReceiveTypes",
        &init_types,
        &[],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "InvalidSeeds",
            "NotEnoughSigners",
            "IncorrectProgramId",
        ],
        &[
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            None,
            None,
        ],
    )
    .await;
    refuse_stranger(
        &mut ctx,
        init_types.clone(),
        1,
        &stranger,
        &[],
        "InitLzReceiveTypes stranger",
    )
    .await;
    send(&mut ctx, init_types, &[])
        .await
        .expect("InitLzReceiveTypes returns Ok");

    let (message, _) = encode([0x66; 32], [0x01; 32], None);
    let types_ix = Instruction {
        program_id: gateway_id(),
        accounts: vec![meta(cfg, false, false)],
        data: borsh::to_vec(&GatewayIx::LzReceiveTypes { message }).unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "LzReceiveTypes",
        &types_ix,
        &[],
        &["InvalidSeeds"],
        &[Some("IncorrectProgramId")],
    )
    .await;
    send(&mut ctx, types_ix, &[])
        .await
        .expect("LzReceiveTypes returns Ok");

    let info = Instruction {
        program_id: gateway_id(),
        accounts: vec![meta(cfg, false, false), meta(types, false, false)],
        data: IX_LZ_RECEIVE_TYPES_INFO.to_vec(),
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "lz_receive_types_info",
        &info,
        &[],
        &["InvalidSeeds", "InvalidSeeds"],
        &[Some("IncorrectProgramId"), Some("IncorrectProgramId")],
    )
    .await;
    send(&mut ctx, info, &[])
        .await
        .expect("lz_receive_types_info returns Ok");
}

async fn boot_passport_gateway(
    ctx: &mut ProgramTestContext,
    endpoint: Pubkey,
    owner: &Keypair,
    token_id: [u8; 32],
) -> (Pubkey, Pubkey, Pubkey, Pubkey) {
    let authority = ctx.payer.pubkey();
    send(ctx, passport_init(authority), &[]).await.unwrap();
    let (cfg, _) = config_pda(&gateway_id());
    send(ctx, init_ix(authority, cfg, endpoint), &[])
        .await
        .unwrap();
    send(
        ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(passport_config_pda(&passport_id()).0, false, true),
                meta(authority, true, false),
            ],
            data: borsh::to_vec(&PassportIx::SetBridgeGateway {
                gateway: cfg.to_bytes(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    send(
        ctx,
        solana_program::system_instruction::transfer(&authority, &owner.pubkey(), 5_000_000_000),
        &[],
    )
    .await
    .unwrap();
    let (asset, _) = asset_pda(&passport_id(), &token_id);
    let (state, _) = state_pda(&passport_id(), &token_id);
    let (freeze, _) = freeze_pda(&gateway_id());
    send(
        ctx,
        Instruction {
            program_id: passport_id(),
            accounts: vec![
                meta(passport_config_pda(&passport_id()).0, false, true),
                meta(asset, false, true),
                meta(state, false, true),
                meta(owner.pubkey(), true, true),
                meta(owner.pubkey(), false, false),
                meta(freeze, false, false),
                meta(cfg, false, false),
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
                meta(passport_config_pda(&passport_id()).0, false, true),
                meta(authority, true, false),
                meta(authority, true, true),
                system_meta(),
            ],
            data: borsh::to_vec(&PassportIx::AddEncumbranceSource {
                program_id: [0x71; 32],
                seed_prefix: b"ans".to_vec(),
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    (cfg, asset, state, freeze)
}

#[tokio::test]
async fn gateway_send_mock_every_row() {
    let mut ctx = setup_mock().await;
    let owner = Keypair::new();
    let stranger = Keypair::new();
    let payer = ctx.payer.pubkey();
    send(&mut ctx, solana_program::system_instruction::transfer(&payer, &stranger.pubkey(), 1_000_000_000), &[]).await.unwrap();
    let token_id = token_id_from_parts(NAMESPACE, 1);
    let (cfg, asset, state, freeze) =
        boot_passport_gateway(&mut ctx, mock_endpoint_id(), &owner, token_id).await;
    let (challenge, _) = kar_passport::challenge::challenge_pda_for(&passport_id(), &token_id);
    let (answer, _) = kargain_encumbrance::derive_encumbrance_answer_pda(
        &Pubkey::new_from_array([0x71; 32]),
        b"ans",
        &token_id,
        0,
    )
    .unwrap();
    let send_ix = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, true),
            meta(owner.pubkey(), true, false),
            meta(owner.pubkey(), true, true),
            meta(passport_id(), false, false),
            meta(passport_config_pda(&passport_id()).0, false, false),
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
    prove_rows_form(
        &mut ctx,
        "kar-gateway",
        "Send",
        &send_ix,
        &[&owner],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
            "InvalidSeeds",
            "SourceUnanswerable",
        ],
        &[
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
        ],
        ListForm::MockEndpoint,
    )
    .await;
    refuse_stranger(
        &mut ctx,
        send_ix.clone(),
        1,
        &stranger,
        &[&owner],
        "mock Send stranger",
    )
    .await;
    send(&mut ctx, send_ix, &[&owner])
        .await
        .expect("mock Send returns Ok");
}

#[tokio::test]
async fn gateway_send_production_every_row() {
    let mut ctx = setup_production().await;
    let owner = Keypair::new();
    let stranger = Keypair::new();
    let payer = ctx.payer.pubkey();
    send(&mut ctx, solana_program::system_instruction::transfer(&payer, &stranger.pubkey(), 1_000_000_000), &[]).await.unwrap();
    let token_id = token_id_from_parts(NAMESPACE, 1);
    let endpoint = production_endpoint_v2();
    let (cfg, asset, state, freeze) =
        boot_passport_gateway(&mut ctx, endpoint, &owner, token_id).await;
    let authority = ctx.payer.pubkey();
    let (peer, _) = peer_pda(&gateway_id(), &cfg, HUB_EID);
    send(
        &mut ctx,
        Instruction {
            program_id: gateway_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(authority, true, false),
                meta(peer, false, true),
                meta(authority, true, true),
                system_meta(),
            ],
            data: borsh::to_vec(&GatewayIx::SetPeer {
                remote_eid: HUB_EID,
                peer: [0x55; 32],
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();
    let send_lib = send_library_id();
    let pdas = sdk_send_accounts(&endpoint, &cfg, HUB_EID, &[0x55; 32], &send_lib);
    for key in [pdas[0], pdas[1], pdas[2], pdas[3], pdas[4]] {
        plant(&mut ctx, key, endpoint);
    }
    let event_authority = pdas[5];
    let (challenge, _) = kar_passport::challenge::challenge_pda_for(&passport_id(), &token_id);
    let (answer, _) = kargain_encumbrance::derive_encumbrance_answer_pda(
        &Pubkey::new_from_array([0x71; 32]),
        b"ans",
        &token_id,
        0,
    )
    .unwrap();
    let send_ix = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, true),
            meta(owner.pubkey(), true, false),
            meta(owner.pubkey(), true, true),
            meta(passport_id(), false, false),
            meta(passport_config_pda(&passport_id()).0, false, false),
            meta(asset, false, true),
            meta(state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            system_meta(),
            meta(challenge, false, false),
            meta(answer, false, false),
            meta(peer, false, false),
            meta(send_lib, false, false),
            meta(pdas[0], false, false),
            meta(pdas[1], false, false),
            meta(pdas[2], false, false),
            meta(pdas[3], false, true),
            meta(pdas[4], false, true),
            meta(event_authority, false, false),
            meta(endpoint, false, false),
        ],
        data: borsh::to_vec(&GatewayIx::Send {
            dst_eid: HUB_EID,
            to: [0x77; 32],
            token_id,
            native_fee: 0,
            options: vec![],
        })
        .unwrap(),
    };
    let mut other_endpoint = send_ix.clone();
    let last = other_endpoint.accounts.len() - 1;
    other_endpoint.accounts[last] = meta(mock_endpoint_id(), false, false);
    kargain_binding_table::harness::assert_err_contains(
        send(&mut ctx, other_endpoint, &[&owner]).await,
        "NotEnoughAccountKeys",
        "production Send another endpoint program",
    );
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "Send",
        &send_ix,
        &[&owner],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
            "InvalidSeeds",
            "SourceUnanswerable",
            "InvalidSeeds",
            "IncorrectProgramId",
            "InvalidArgument",
            "InvalidArgument",
            "InvalidArgument",
            "InvalidArgument",
            "InvalidArgument",
            "InvalidArgument",
            "NotEnoughAccountKeys",
        ],
        &[
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
            None,
            None,
            None,
            Some("IncorrectProgramId"),
            Some("SourceUnanswerable"),
            Some("IncorrectProgramId"),
            None,
            Some("IncorrectProgramId"),
            Some("IncorrectProgramId"),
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
        send_ix.clone(),
        1,
        &stranger,
        &[&owner],
        "production Send stranger",
    )
    .await;
    send(&mut ctx, send_ix.clone(), &[&owner])
        .await
        .expect("production Send returns Ok");
}

fn receive_message(to: Pubkey, token_id: [u8; 32]) -> Vec<u8> {
    let (message, _) = encode(to.to_bytes(), token_id, Some(&abi_encode_string("uri")));
    message
}

#[tokio::test]
async fn gateway_receive_mock_and_recover() {
    let mut ctx = setup_mock().await;
    let owner = Keypair::new();
    let token_id = token_id_from_parts(NAMESPACE, 1);
    let (cfg, asset, state, freeze) =
        boot_passport_gateway(&mut ctx, mock_endpoint_id(), &owner, token_id).await;
    let authority = ctx.payer.pubkey();
    let stranger = Keypair::new();
    send(&mut ctx, solana_program::system_instruction::transfer(&authority, &stranger.pubkey(), 1_000_000_000), &[]).await.unwrap(); // gateway_receive_mock_and_recover stranger setup

    // Home send locks the asset so recover can return Ok.
    let (challenge, _) = kar_passport::challenge::challenge_pda_for(&passport_id(), &token_id);
    let (answer, _) = kargain_encumbrance::derive_encumbrance_answer_pda(
        &Pubkey::new_from_array([0x71; 32]),
        b"ans",
        &token_id,
        0,
    )
    .unwrap();
    send(
        &mut ctx,
        Instruction {
            program_id: gateway_id(),
            accounts: vec![
                meta(cfg, false, true),
                meta(owner.pubkey(), true, false),
                meta(owner.pubkey(), true, true),
                meta(passport_id(), false, false),
                meta(passport_config_pda(&passport_id()).0, false, false),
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
        },
        &[&owner],
    )
    .await
    .expect("home Send Ok");

    let recover = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, true),
            meta(authority, true, false),
            meta(authority, true, true),
            meta(passport_id(), false, false),
            meta(passport_config_pda(&passport_id()).0, false, false),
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
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "RecoverLockedHome",
        &recover,
        &[],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
            "InvalidArgument",
        ],
        &[
            Some("IncorrectProgramId"),
            None,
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
    refuse_stranger(
        &mut ctx,
        recover.clone(),
        1,
        &stranger,
        &[],
        "RecoverLockedHome stranger",
    )
    .await;
    send(&mut ctx, recover, &[])
        .await
        .expect("RecoverLockedHome returns Ok");

    // Foreign mint receive on a fresh token.
    let foreign = token_id_from_parts(NAMESPACE + 1, 2);
    let (f_asset, _) = asset_pda(&passport_id(), &foreign);
    let (f_state, _) = state_pda(&passport_id(), &foreign);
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
    let sender = [0x88; 32];
    let nonce = 1u64;
    let (receipt, _) = mock_endpoint::clear_pda(&mock_endpoint_id(), 40245, &sender, nonce);
    let to = owner.pubkey();
    let message = receive_message(to, foreign);
    let _ = MOCK_LZ_RECEIVE_ACCOUNTS;
    let recv = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, true),
            meta(authority, true, true),
            meta(mock_endpoint_id(), false, false),
            meta(ep_cfg, false, false),
            meta(receipt, false, true),
            system_meta(),
            meta(passport_id(), false, false),
            meta(passport_config_pda(&passport_id()).0, false, true),
            meta(f_asset, false, true),
            meta(f_state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            meta(to, false, false),
        ],
        data: borsh::to_vec(&GatewayIx::LzReceive {
            src_eid: 40245,
            sender,
            nonce,
            guid: [0x99; 32],
            message: message.clone(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "LzReceive mock",
        &recv,
        &[],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidArgument",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidArgument",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "InvalidArgument",
        ],
        &[
            Some("IncorrectProgramId"),
            None,
            None,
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
    send(&mut ctx, recv.clone(), &[])
        .await
        .expect("mock LzReceive returns Ok");

    let mut anchor_data = IX_LZ_RECEIVE_ANCHOR.to_vec();
    anchor_data.extend(
        borsh::to_vec(&LzReceiveParams {
            src_eid: 40245,
            sender,
            nonce: 2,
            guid: [0x98; 32],
            message: receive_message(to, token_id_from_parts(NAMESPACE + 1, 3)),
            caller_params: vec![],
        })
        .unwrap(),
    );
    let foreign2 = token_id_from_parts(NAMESPACE + 1, 3);
    let (f2_asset, _) = asset_pda(&passport_id(), &foreign2);
    let (f2_state, _) = state_pda(&passport_id(), &foreign2);
    let (receipt2, _) = mock_endpoint::clear_pda(&mock_endpoint_id(), 40245, &sender, 2);
    let anchor = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, true),
            meta(authority, true, true),
            meta(mock_endpoint_id(), false, false),
            meta(ep_cfg, false, false),
            meta(receipt2, false, true),
            system_meta(),
            meta(passport_id(), false, false),
            meta(passport_config_pda(&passport_id()).0, false, true),
            meta(f2_asset, false, true),
            meta(f2_state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            meta(to, false, false),
        ],
        data: anchor_data,
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "lz_receive mock (Anchor)",
        &anchor,
        &[],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidArgument",
            "InvalidSeeds",
            "IncorrectProgramId",
            "IncorrectProgramId",
            "InvalidSeeds",
            "InvalidArgument",
            "InvalidSeeds",
            "InvalidSeeds",
            "IncorrectProgramId",
            "InvalidArgument",
        ],
        &[
            Some("IncorrectProgramId"),
            None,
            None,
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
    send(&mut ctx, anchor, &[])
        .await
        .expect("Anchor mock lz_receive returns Ok");
}

#[tokio::test]
async fn gateway_production_receive_register_and_types_v2() {
    let mut ctx = setup_production().await;
    let owner = Keypair::new();
    let token_id = token_id_from_parts(NAMESPACE, 1);
    let endpoint = production_endpoint_v2();
    let (cfg, _asset, _state, freeze) =
        boot_passport_gateway(&mut ctx, endpoint, &owner, token_id).await;
    let authority = ctx.payer.pubkey();
    let stranger = Keypair::new();
    send(&mut ctx, solana_program::system_instruction::transfer(&authority, &stranger.pubkey(), 1_000_000_000), &[]).await.unwrap(); // gateway_production_receive_register_and_types_v2 stranger setup
    let sender = [0x88; 32];
    let (peer, _) = peer_pda(&gateway_id(), &cfg, HUB_EID);
    send(
        &mut ctx,
        Instruction {
            program_id: gateway_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(authority, true, false),
                meta(peer, false, true),
                meta(authority, true, true),
                system_meta(),
            ],
            data: borsh::to_vec(&GatewayIx::SetPeer {
                remote_eid: HUB_EID,
                peer: sender,
            })
            .unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let oapp_reg = sdk_pda(&endpoint, &[b"OApp", cfg.as_ref()]);
    let event = sdk_pda(&endpoint, &[b"__event_authority"]);
    let register = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(authority, true, true),
            meta(endpoint, false, false),
            meta(oapp_reg, false, true),
            system_meta(),
            meta(event, false, false),
        ],
        data: borsh::to_vec(&GatewayIx::RegisterOApp {
            delegate: authority.to_bytes(),
        })
        .unwrap(),
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "RegisterOApp",
        &register,
        &[],
        &[
            "InvalidSeeds",
            "NotEnoughSigners",
            "IncorrectProgramId",
            "InvalidSeeds",
            "IncorrectProgramId",
            "InvalidSeeds",
        ],
        &[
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
        register.clone(),
        1,
        &stranger,
        &[],
        "RegisterOApp stranger",
    )
    .await;
    send(&mut ctx, register, &[])
        .await
        .expect("RegisterOApp returns Ok");

    let (types, _) = lz_receive_types_pda(&gateway_id(), &cfg);
    send(
        &mut ctx,
        Instruction {
            program_id: gateway_id(),
            accounts: vec![
                meta(cfg, false, false),
                meta(authority, true, false),
                meta(types, false, true),
                meta(authority, true, true),
                system_meta(),
            ],
            data: borsh::to_vec(&GatewayIx::InitLzReceiveTypes).unwrap(),
        },
        &[],
    )
    .await
    .unwrap();

    let foreign = token_id_from_parts(NAMESPACE + 1, 4);
    let message = receive_message(owner.pubkey(), foreign);
    let mut v2_data = IX_LZ_RECEIVE_TYPES_V2.to_vec();
    v2_data.extend(
        borsh::to_vec(&LzReceiveParams {
            src_eid: HUB_EID,
            sender,
            nonce: 7,
            guid: [0x11; 32],
            message: message.clone(),
            caller_params: vec![],
        })
        .unwrap(),
    );
    let v2 = Instruction {
        program_id: gateway_id(),
        accounts: vec![meta(cfg, false, false)],
        data: v2_data,
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "lz_receive_types_v2",
        &v2,
        &[],
        &["InvalidSeeds"],
        &[Some("IncorrectProgramId")],
    )
    .await;
    send(&mut ctx, v2, &[])
        .await
        .expect("lz_receive_types_v2 returns Ok");

    let nonce = 7u64;
    let clear = sdk_clear_accounts(&endpoint, &cfg, HUB_EID, &sender, nonce);
    for key in [clear[0], clear[1], clear[2], clear[3]] {
        plant(&mut ctx, key, endpoint);
    }
    let (f_asset, _) = asset_pda(&passport_id(), &foreign);
    let (f_state, _) = state_pda(&passport_id(), &foreign);
    let _ = PRODUCTION_LZ_RECEIVE_ACCOUNTS;
    let recv = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(authority, true, true),
            meta(cfg, false, true),
            system_meta(),
            meta(passport_id(), false, false),
            meta(passport_config_pda(&passport_id()).0, false, true),
            meta(f_asset, false, true),
            meta(f_state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            meta(owner.pubkey(), false, false),
            meta(endpoint, false, false),
            meta(cfg, false, true),
            meta(clear[0], false, false),
            meta(clear[1], false, true),
            meta(clear[2], false, true),
            meta(clear[3], false, true),
            meta(clear[4], false, false),
            meta(endpoint, false, false),
            meta(peer, false, false),
        ],
        data: borsh::to_vec(&GatewayIx::LzReceive {
            src_eid: HUB_EID,
            sender,
            nonce,
            guid: [0x11; 32],
            message,
        })
        .unwrap(),
    };
    let recv_needles = [
        "NotEnoughSigners",
        "InvalidArgument",
        "IncorrectProgramId",
        "IncorrectProgramId",
        "InvalidSeeds",
        "InvalidArgument",
        "InvalidSeeds",
        "InvalidSeeds",
        "IncorrectProgramId",
        "InvalidArgument",
        "IncorrectProgramId",
        "InvalidArgument",
        "InvalidArgument",
        "InvalidArgument",
        "InvalidArgument",
        "InvalidArgument",
        "InvalidArgument",
        "IncorrectProgramId",
        "InvalidSeeds",
    ];
    let recv_prog = [
        None,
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
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        Some("IncorrectProgramId"),
        None,
        Some("IncorrectProgramId"),
    ];
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "LzReceive production",
        &recv,
        &[],
        &recv_needles,
        &recv_prog,
    )
    .await;
    send(&mut ctx, recv, &[])
        .await
        .expect("production LzReceive returns Ok");

    let nonce = 8u64;
    let clear = sdk_clear_accounts(&endpoint, &cfg, HUB_EID, &sender, nonce);
    for key in [clear[0], clear[1], clear[2], clear[3]] {
        plant(&mut ctx, key, endpoint);
    }
    let foreign = token_id_from_parts(NAMESPACE + 1, 5);
    let message = receive_message(owner.pubkey(), foreign);
    let (f_asset, _) = asset_pda(&passport_id(), &foreign);
    let (f_state, _) = state_pda(&passport_id(), &foreign);
    let mut anchor_data = IX_LZ_RECEIVE_ANCHOR.to_vec();
    anchor_data.extend(
        borsh::to_vec(&LzReceiveParams {
            src_eid: HUB_EID,
            sender,
            nonce,
            guid: [0x12; 32],
            message,
            caller_params: vec![],
        })
        .unwrap(),
    );
    let anchor = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(authority, true, true),
            meta(cfg, false, true),
            system_meta(),
            meta(passport_id(), false, false),
            meta(passport_config_pda(&passport_id()).0, false, true),
            meta(f_asset, false, true),
            meta(f_state, false, true),
            meta(freeze, false, false),
            meta(mpl_core::ID, false, false),
            meta(owner.pubkey(), false, false),
            meta(endpoint, false, false),
            meta(cfg, false, true),
            meta(clear[0], false, false),
            meta(clear[1], false, true),
            meta(clear[2], false, true),
            meta(clear[3], false, true),
            meta(clear[4], false, false),
            meta(endpoint, false, false),
            meta(peer, false, false),
        ],
        data: anchor_data,
    };
    prove_rows(
        &mut ctx,
        "kar-gateway",
        "lz_receive production (Anchor)",
        &anchor,
        &[],
        &recv_needles,
        &recv_prog,
    )
    .await;
    send(&mut ctx, anchor, &[])
        .await
        .expect("production Anchor lz_receive returns Ok");
}

#[tokio::test]
async fn gateway_named_callers_refuse_another_signer() {
    let mut ctx = setup_mock().await;
    let authority = ctx.payer.pubkey();
    let (cfg, _) = config_pda(&gateway_id());
    send(&mut ctx, init_ix(authority, cfg, mock_endpoint_id()), &[])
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
    let (peer, _) = peer_pda(&gateway_id(), &cfg, HUB_EID);
    let set_peer = Instruction {
        program_id: gateway_id(),
        accounts: vec![
            meta(cfg, false, false),
            meta(authority, true, false),
            meta(peer, false, true),
            meta(authority, true, true),
            system_meta(),
        ],
        data: borsh::to_vec(&GatewayIx::SetPeer {
            remote_eid: HUB_EID,
            peer: [0x55; 32],
        })
        .unwrap(),
    };
    refuse_other_signer(
        &mut ctx,
        set_peer,
        1,
        &stranger,
        &[],
        "NotOwner",
        "SetPeer stranger",
    )
    .await;
}
