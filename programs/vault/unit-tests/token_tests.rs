//! Token checks: mint layouts and Token-2022 extensions, token accounts.

use crate::error::VaultError;
use crate::token::*;

fn base_mint(decimals: u8) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    d[44] = decimals;
    d[45] = 1; // initialised
    d
}

/// A Token-2022 mint with the given extensions (type, value length).
fn mint_2022(extensions: &[(u16, usize)]) -> Vec<u8> {
    let mut d = base_mint(6);
    d.resize(165, 0);
    d.push(1); // account type: mint
    for &(kind, len) in extensions {
        d.extend_from_slice(&kind.to_le_bytes());
        d.extend_from_slice(&(len as u16).to_le_bytes());
        d.extend(core::iter::repeat_n(0xab, len));
    }
    d
}

#[test]
fn classic_and_plain_2022_mints_pass() {
    assert_eq!(check_mint_data(false, &base_mint(6)), Ok(6));
    assert_eq!(check_mint_data(true, &base_mint(9)), Ok(9));
}

#[test]
fn harmless_extensions_pass() {
    // Pump.fun-style Token-2022 mint: metadata pointer and token metadata.
    assert_eq!(check_mint_data(true, &mint_2022(&[(18, 64), (19, 120)])), Ok(6));
    assert_eq!(check_mint_data(true, &mint_2022(&[(20, 64), (21, 80), (22, 64), (23, 72)])), Ok(6));
    // Trailing uninitialised space ends the list.
    let mut d = mint_2022(&[(18, 64)]);
    d.extend_from_slice(&[0; 12]);
    assert_eq!(check_mint_data(true, &d), Ok(6));
}

#[test]
fn every_refused_extension_is_refused_whatever_its_setting() {
    // Transfer fee, confidential transfer, default account state,
    // non-transferable, interest-bearing, permanent delegate, transfer hook,
    // confidential transfer fee, confidential mint/burn, scaled UI amount,
    // pausable, permissioned burn, and unknown future types.
    for kind in [1u16, 3, 4, 6, 9, 10, 12, 14, 16, 24, 25, 26, 28, 29, 200, 65533] {
        assert_eq!(check_mint_data(true, &mint_2022(&[(kind, 8)])), Err(VaultError::RefusedToken), "type {kind}");
        // Also when hidden behind allowed ones.
        assert_eq!(
            check_mint_data(true, &mint_2022(&[(18, 64), (19, 30), (kind, 0)])),
            Err(VaultError::RefusedToken),
            "type {kind} after metadata"
        );
    }
}

#[test]
fn malformed_mints_are_refused() {
    let mut uninit = base_mint(6);
    uninit[45] = 0;
    assert_eq!(check_mint_data(false, &uninit), Err(VaultError::WrongMint));
    assert_eq!(check_mint_data(false, &[0u8; 81]), Err(VaultError::WrongMint));
    // A classic mint never has extensions.
    assert_eq!(check_mint_data(false, &mint_2022(&[(18, 64)])), Err(VaultError::WrongMint));
    // A Token-2022 account (type 2) is not a mint.
    let mut account = mint_2022(&[]);
    account[165] = 2;
    assert_eq!(check_mint_data(true, &account), Err(VaultError::WrongMint));
    // Length between the base layout and the type byte.
    assert_eq!(check_mint_data(true, &base_mint(6).iter().copied().chain([0u8; 20]).collect::<Vec<_>>()), Err(VaultError::WrongMint));
}

fn token_account(delegate: bool, state: u8, native: bool, close: bool) -> Vec<u8> {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(&[1; 32]);
    d[32..64].copy_from_slice(&[2; 32]);
    d[64..72].copy_from_slice(&500u64.to_le_bytes());
    if delegate {
        d[72] = 1;
    }
    d[108] = state;
    if native {
        d[109] = 1;
    }
    if close {
        d[129] = 1;
    }
    d
}

#[test]
fn token_account_fields() {
    let t = parse_token_account(false, &token_account(false, 1, false, false)).unwrap();
    assert_eq!((t.mint, t.owner, t.amount, t.state), ([1; 32], [2; 32], 500, 1));
    assert!(!t.has_delegate && !t.has_close_authority && !t.is_native);
    let t = parse_token_account(false, &token_account(true, 2, true, true)).unwrap();
    assert!(t.has_delegate && t.has_close_authority && t.is_native && t.state == 2);
}

#[test]
fn token_account_lengths() {
    let mut d = token_account(false, 1, false, false);
    assert!(parse_token_account(true, &d).is_ok());
    d.push(2); // Token-2022 account with extensions: type byte 2
    d.extend_from_slice(&[7, 0, 0, 0]); // ImmutableOwner
    assert!(parse_token_account(true, &d).is_ok());
    assert_eq!(parse_token_account(false, &d).err(), Some(VaultError::WrongTokenAccount));
    d[165] = 1; // a mint is not an account
    assert_eq!(parse_token_account(true, &d).err(), Some(VaultError::WrongTokenAccount));
    assert_eq!(parse_token_account(false, &[0u8; 82]).err(), Some(VaultError::WrongTokenAccount));
}

#[test]
fn a_receiving_account_has_no_extension_but_immutable_owner() {
    use vault_core::{account::check_receiving_data, Error};
    let base = token_account(false, 1, false, false);
    let with = |tail: &[u8]| [&base[..], tail].concat();
    assert_eq!(check_receiving_data(&base), Ok(()));
    assert_eq!(check_receiving_data(&with(&[2, 7, 0, 0, 0])), Ok(()));
    for tail in [
        &[2][..],
        &[1, 7, 0, 0, 0],
        &[2, 13, 0, 0, 0],                // NonTransferableAccount
        &[2, 7, 1, 0, 0],                 // another type: 7 + 256
        &[2, 7, 0, 1, 0],
        &[2, 7, 0, 0, 1],
        &[2, 7, 0, 0, 0, 0],
        &[2, 7, 0, 0, 0, 13, 0, 0, 0],    // ImmutableOwner, then NonTransferableAccount
        &[2, 7, 0, 0, 0, 27, 0, 0, 0],    // then PausableAccount
        &[2, 7, 0, 0, 0, 15, 0, 1, 0, 0], // then TransferHookAccount
    ] {
        assert_eq!(check_receiving_data(&with(tail)), Err(Error::RefusedToken), "{tail:?}");
    }
}
