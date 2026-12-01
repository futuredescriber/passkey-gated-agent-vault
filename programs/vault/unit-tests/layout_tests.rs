//! The account layout is part of the interface: clients decode it. These
//! offsets are also checked by the JavaScript client's tests.

use crate::state::*;
use crate::window::Window;
use core::mem::{offset_of, size_of};

pub fn layout() -> serde_json::Value {
    let mut layout = serde_json::json!({
        "vaultLen": VAULT_LEN,
        "passkeyLen": size_of::<Passkey>(),
        "sleeveLen": size_of::<Sleeve>(),
        "windowLen": size_of::<Window>(),
        "pendingChangeLen": size_of::<PendingChange>(),
        "proposalLen": size_of::<Proposal>(),
        "vault": {
            "tag": offset_of!(Vault, tag), "bump": offset_of!(Vault, bump),
            "lockedDown": offset_of!(Vault, locked_down), "exiting": offset_of!(Vault, exiting),
            "passkeyCount": offset_of!(Vault, passkey_count), "destinationCount": offset_of!(Vault, destination_count),
            "sleeveCount": offset_of!(Vault, sleeve_count), "hasRecovery": offset_of!(Vault, has_recovery),
            "active": offset_of!(Vault, active), "unprovenCount": offset_of!(Vault, unproven_count),
            "unproven": offset_of!(Vault, unproven), "configHash": offset_of!(Vault, config_hash),
            "recoveryExitSeq": offset_of!(Vault, recovery_exit_seq), "reserveWindows": offset_of!(Vault, reserve_windows),
            "creator": offset_of!(Vault, creator),
            "network": offset_of!(Vault, network), "proposer": offset_of!(Vault, proposer),
            "executor": offset_of!(Vault, executor), "recovery": offset_of!(Vault, recovery),
            "settingsDelay": offset_of!(Vault, settings_delay), "recoveryDelay": offset_of!(Vault, recovery_delay),
            "executionWindow": offset_of!(Vault, execution_window), "actionCounter": offset_of!(Vault, action_counter),
            "proposalSeq": offset_of!(Vault, proposal_seq), "exitDestination": offset_of!(Vault, exit_destination),
            "recoveryExitAt": offset_of!(Vault, recovery_exit_at),
            "recoveryExitDestination": offset_of!(Vault, recovery_exit_destination),
            "passkeys": offset_of!(Vault, passkeys), "destinations": offset_of!(Vault, destinations),
            "sleeves": offset_of!(Vault, sleeves), "pending": offset_of!(Vault, pending),
            "proposal": offset_of!(Vault, proposal), "swap": offset_of!(Vault, swap),
        },
        "passkey": { "pubkey": offset_of!(Passkey, pubkey), "rpIdHash": offset_of!(Passkey, rp_id_hash),
            "originLen": offset_of!(Passkey, origin_len), "origin": offset_of!(Passkey, origin),
            "proven": offset_of!(Passkey, proven), "enrolledSeq": offset_of!(Passkey, enrolled_seq) },
        "sleeve": { "reserveMint": offset_of!(Sleeve, reserve_mint), "perTradeCap": offset_of!(Sleeve, per_trade_cap),
            "dayCap": offset_of!(Sleeve, day_cap), "window": offset_of!(Sleeve, window), "sellWindow": offset_of!(Sleeve, sell_window), "strict": offset_of!(Sleeve, strict),
            "tokenCount": offset_of!(Sleeve, token_count), "bump": offset_of!(Sleeve, bump), "tokens": offset_of!(Sleeve, tokens),
            "positions": offset_of!(Sleeve, positions) },
        "positionLen": size_of::<Position>(),
        "position": { "mint": offset_of!(Position, mint), "held": offset_of!(Position, held), "cost": offset_of!(Position, cost) },
        "pendingChange": { "id": offset_of!(PendingChange, id), "readyAt": offset_of!(PendingChange, ready_at),
            "kind": offset_of!(PendingChange, kind), "data": offset_of!(PendingChange, data) },
        "proposal": { "state": offset_of!(Proposal, state), "kind": offset_of!(Proposal, kind),
            "sleeve": offset_of!(Proposal, sleeve), "toSleeve": offset_of!(Proposal, to_sleeve),
            "inputDecimals": offset_of!(Proposal, input_decimals), "outputDecimals": offset_of!(Proposal, output_decimals),
            "seq": offset_of!(Proposal, seq), "inputMint": offset_of!(Proposal, input_mint),
            "outputMint": offset_of!(Proposal, output_mint), "amount": offset_of!(Proposal, amount),
            "minOut": offset_of!(Proposal, min_out), "recordedAt": offset_of!(Proposal, recorded_at),
            "approveBy": offset_of!(Proposal, approve_by), "approvedAt": offset_of!(Proposal, approved_at) },
        "swap": { "open": offset_of!(SwapState, open), "inputAccount": offset_of!(SwapState, input_account),
            "outputAccount": offset_of!(SwapState, output_account), "inputBefore": offset_of!(SwapState, input_before),
            "outputBefore": offset_of!(SwapState, output_before) },
    });
    // Added here because `json!` reaches its recursion limit with more keys.
    layout["vault"]["opened"] = offset_of!(Vault, opened).into();
    layout["vault"]["creatorWallet"] = offset_of!(Vault, creator_wallet).into();
    layout["vault"]["creatorConfirmed"] = offset_of!(Vault, creator_confirmed).into();
    layout
}

#[test]
fn layout_matches_the_published_offsets() {
    let expected: serde_json::Value = serde_json::from_str(include_str!("../test/fixtures/vault-layout.json")).unwrap();
    if std::env::var("WRITE_LAYOUT").is_ok() {
        std::fs::write("test/fixtures/vault-layout.json", serde_json::to_string_pretty(&layout()).unwrap() + "\n").unwrap();
        return;
    }
    assert_eq!(layout(), expected);
}
