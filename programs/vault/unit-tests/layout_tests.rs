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
        "proposalLen": size_of::<Proposal>(),
        "vault": {
            "tag": offset_of!(Vault, tag), "bump": offset_of!(Vault, bump),
            "lockedDown": offset_of!(Vault, locked_down), "exiting": offset_of!(Vault, exiting),
            "passkeyCount": offset_of!(Vault, passkey_count), "destinationCount": offset_of!(Vault, destination_count),
            "sleeveCount": offset_of!(Vault, sleeve_count), "hasRecovery": offset_of!(Vault, has_recovery),
            "active": offset_of!(Vault, active), "unprovenCount": offset_of!(Vault, unproven_count),
            "unproven": offset_of!(Vault, unproven), "configHash": offset_of!(Vault, config_hash),
            "reserveWindows": offset_of!(Vault, reserve_windows),
            "creator": offset_of!(Vault, creator),
            "network": offset_of!(Vault, network), "proposer": offset_of!(Vault, proposer),
            "executor": offset_of!(Vault, executor), "recovery": offset_of!(Vault, recovery),
            "recoveryDelay": offset_of!(Vault, recovery_delay),
            "executionWindow": offset_of!(Vault, execution_window), "actionCounter": offset_of!(Vault, action_counter),
            "proposalSeq": offset_of!(Vault, proposal_seq), "exitDestination": offset_of!(Vault, exit_destination),
            "passkeys": offset_of!(Vault, passkeys), "destinations": offset_of!(Vault, destinations),
            "sleeves": offset_of!(Vault, sleeves),
            "proposal": offset_of!(Vault, proposal), "swap": offset_of!(Vault, swap),
        },
        "passkey": { "pubkey": offset_of!(Passkey, pubkey), "rpIdHash": offset_of!(Passkey, rp_id_hash),
            "originLen": offset_of!(Passkey, origin_len), "origin": offset_of!(Passkey, origin),
            "proven": offset_of!(Passkey, proven), "enrolledSeq": offset_of!(Passkey, enrolled_seq) },
        "sleeve": { "reserveMint": offset_of!(Sleeve, reserve_mint), "strict": offset_of!(Sleeve, strict),
            "tokenCount": offset_of!(Sleeve, token_count), "bump": offset_of!(Sleeve, bump), "tokens": offset_of!(Sleeve, tokens),
            "positions": offset_of!(Sleeve, positions) },
        "positionLen": size_of::<Position>(),
        "position": { "mint": offset_of!(Position, mint), "held": offset_of!(Position, held), "cost": offset_of!(Position, cost) },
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
    layout["vault"]["sales"] = offset_of!(Vault, sales).into();
    layout["vault"]["dayLimits"] = offset_of!(Vault, day_limits).into();
    layout["dayLimitLen"] = size_of::<DayLimit>().into();
    layout["dayLimit"] = serde_json::json!({ "maximum": offset_of!(DayLimit, maximum), "current": offset_of!(DayLimit, current),
        "raise": offset_of!(DayLimit, raise), "raiseAt": offset_of!(DayLimit, raise_at) });
    layout["window"] = serde_json::json!({ "hour": offset_of!(Window, hour), "spent": offset_of!(Window, spent) });
    layout["salesLen"] = size_of::<SaleList>().into();
    layout["sales"] = serde_json::json!({
        "state": offset_of!(SaleList, status), "count": offset_of!(SaleList, count), "left": offset_of!(SaleList, left),
        "baseSeq": offset_of!(SaleList, base_seq), "recordedAt": offset_of!(SaleList, recorded_at),
        "approveBy": offset_of!(SaleList, approve_by), "approvedAt": offset_of!(SaleList, approved_at),
        "entries": offset_of!(SaleList, entries),
    });
    layout["saleLen"] = size_of::<SaleEntry>().into();
    layout["sale"] = serde_json::json!({
        "used": offset_of!(SaleEntry, used), "sleeve": offset_of!(SaleEntry, sleeve),
        "inputDecimals": offset_of!(SaleEntry, input_decimals), "outputDecimals": offset_of!(SaleEntry, output_decimals),
        "inputMint": offset_of!(SaleEntry, input_mint), "outputMint": offset_of!(SaleEntry, output_mint),
        "amount": offset_of!(SaleEntry, amount), "minOut": offset_of!(SaleEntry, min_out),
    });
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

/// Every tag a vault account has had, with the first eight bytes of the
/// SHA-256 of its layout (`layout()` as JSON; not recorded for the first).
/// The last is the current one. Only ever add to this list: when the test
/// below fails because the layout changed, give `VAULT_TAG` a new value (and
/// the client's `layout.js`) and add a line for it. A change `layout()` does
/// not show, such as another number type or a new meaning for a value, needs a new tag too.
const TAGS: [(&[u8; 8], Option<[u8; 8]>); 2] = [
    (b"vault/v1", None),
    (b"vault/v2", Some([163, 55, 93, 159, 217, 73, 173, 227])),
];

#[test]
fn a_changed_layout_has_a_new_tag() {
    let hash = super::sha256(layout().to_string().as_bytes());
    let mut now = [0; 8];
    now.copy_from_slice(&hash[..8]);
    assert_eq!(TAGS.last(), Some(&(&VAULT_TAG, Some(now))), "the layout or the tag changed: see TAGS");
    for (i, (tag, _)) in TAGS.iter().enumerate() {
        assert!(TAGS[..i].iter().all(|(earlier, _)| earlier != tag), "a tag is used once");
    }
}

#[test]
fn the_vault_is_4628_bytes() {
    use crate::limits::{MAX_DESTINATIONS, MAX_PASSKEYS, MAX_SLEEVES};
    assert_eq!(VAULT_LEN, 4628);
    assert_eq!((MAX_PASSKEYS, MAX_DESTINATIONS, MAX_SLEEVES), (1, 1, 4));
}

/// The one `unsafe` cast (`vault_from_bytes_mut`): refused at any other
/// length, and at any alignment of the bytes, a write through the `Vault`
/// lands at its published offset and nowhere else. Run under Miri to check
/// alignment, bounds and aliasing (`programs/vault/README.md`).
#[test]
fn vault_cast_reads_and_writes_the_account_bytes() {
    let mut buf = vec![0u8; VAULT_LEN + 8];
    for len in [0, 1, VAULT_LEN - 1, VAULT_LEN + 1] {
        assert!(vault_from_bytes_mut(&mut buf[..len]).is_err());
    }
    let counter = offset_of!(Vault, action_counter);
    let out = offset_of!(Vault, swap) + offset_of!(SwapState, output_before);
    for start in 0..8 {
        buf.fill(0);
        let data = &mut buf[start..start + VAULT_LEN];
        data[counter] = 7;
        let v = vault_from_bytes_mut(data).unwrap();
        assert_eq!(v.action_counter.get(), 7);
        v.action_counter.set(0x0102_0304_0506_0708);
        v.swap.output_before.set(u64::MAX);
        let data = &buf[start..start + VAULT_LEN];
        assert_eq!(data[counter..counter + 8], [8, 7, 6, 5, 4, 3, 2, 1]);
        assert_eq!(data[out..out + 8], [0xff; 8]);
        let changed = data.iter().filter(|&&b| b != 0).count();
        assert_eq!(changed, 8 + 8, "only the two fields changed");
    }
}
