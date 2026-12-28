//! The plain-data rules of `sweep` (tag 11), `sweep_sol` (12),
//! `sweep_stray` (27) and `sweep_in` (23). (`wrap_sol` (17) reads only the
//! sleeve index from the vault, `Vault::sleeve_bump`.)
//!
//! The program's wrappers (`ix/exit.rs`, `ix/stray.rs`, `ix/open.rs`) check
//! the account count, writability, the instruction data, the program
//! accounts, the sleeve, deposit and vault addresses, the mint and the token
//! accounts' programs and addresses, and perform the transfers and closes
//! the returned `Plan` names. A sweep's destination token account is checked
//! only when tokens move, by `payout::check_destination_fields`.

use crate::position::{self, Positions};
use crate::state::Vault;
use crate::{Error, Key};

/// Wrapped SOL, the classic token program's native mint (the program's
/// `limits::WSOL_MINT`, checked equal there).
pub const WSOL_MINT: Key = [
    6, 155, 136, 87, 254, 171, 129, 132, 251, 104, 127, 99, 70, 24, 192, 53, 218, 196, 57, 220, 26, 235, 59, 85,
    152, 160, 240, 0, 0, 0, 0, 1,
];
/// The classic token program (the program's `token::TOKEN_PROGRAM`, checked
/// equal there).
pub const TOKEN_PROGRAM: Key = [
    6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237, 95, 91, 55,
    145, 58, 140, 245, 133, 126, 255, 0, 169,
];

/// The fields of the token account a sweep empties, as the program parsed
/// them (`token::parse_token_account`).
#[derive(Clone, Copy)]
pub struct HeldAccount {
    pub owner: Key,
    pub mint: Key,
    pub amount: u64,
}

/// What a sweep does once its checks pass, in this order: `unwrap` closes a
/// wrapped-SOL account straight to the wallet and nothing else happens;
/// otherwise `transfer` units (if not zero) go to the wallet's token account,
/// and `close` closes the emptied account to the wallet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Plan {
    pub unwrap: bool,
    pub transfer: u64,
    pub close: bool,
}

/// The plan for emptying an account of `mint` (of token program `program`)
/// that holds `amount` units, closing it if `close`. Wrapped SOL is always
/// unwrapped, whatever `close` says, so it reaches the wallet as plain SOL,
/// with no token account in between.
pub fn plan(mint: &Key, program: &Key, amount: u64, close: bool) -> Plan {
    if mint == &WSOL_MINT && program == &TOKEN_PROGRAM {
        return Plan { unwrap: true, transfer: 0, close: false };
    }
    Plan { unwrap: false, transfer: amount, close }
}

/// `sweep` and `sweep_sol`: an exit is in effect.
pub fn check_exiting(v: &Vault) -> Result<(), Error> {
    if v.exiting != 1 {
        return Err(Error::NotExiting);
    }
    Ok(())
}

/// `sweep` and `sweep_sol`: `wallet` is the exit destination.
pub fn check_exit_wallet(v: &Vault, wallet: &Key) -> Result<(), Error> {
    if wallet != &v.exit_destination {
        return Err(Error::DestinationNotEnrolled);
    }
    Ok(())
}

/// `sweep_sol`, before the sleeve address check: in order, an exit is in
/// effect and `wallet` is its destination.
pub fn check_sweep_sol(v: &Vault, wallet: &Key) -> Result<(), Error> {
    check_exiting(v)?;
    check_exit_wallet(v, wallet)
}

/// `sweep`, after the account reads: the token account is owned by the
/// sleeve authority `sleeve` and holds `mint`. Its units leave the sleeve's
/// `positions`. Returns the plan.
pub fn take(
    positions: &mut Positions,
    account: &HeldAccount,
    sleeve: &Key,
    mint: &Key,
    program: &Key,
    close: bool,
) -> Result<Plan, Error> {
    if !(&account.owner == sleeve && &account.mint == mint) {
        return Err(Error::WrongTokenAccount);
    }
    position::remove(positions, mint, account.amount)?;
    Ok(plan(mint, program, account.amount, close))
}

/// `sweep_stray`, before the authority check: in order, the vault is opened,
/// its creator confirmed, and `wallet` is the opening wallet. The first two
/// are backstops: `wallet_open` sets both.
pub fn check_stray(v: &Vault, wallet: &Key) -> Result<(), Error> {
    if v.opened != 1 {
        return Err(Error::VaultNotOpened);
    }
    if v.creator_confirmed != 1 {
        return Err(Error::CreatorNotConfirmed);
    }
    if wallet != &v.creator_wallet {
        return Err(Error::DestinationNotEnrolled);
    }
    Ok(())
}

/// `sweep_stray`, after the account reads: the token account is owned by
/// `authority` and holds `mint`, and it is not empty unless it is closed.
/// Returns the plan.
pub fn check_stray_account(
    account: &HeldAccount,
    authority: &Key,
    mint: &Key,
    program: &Key,
    close: bool,
) -> Result<Plan, Error> {
    if !(&account.owner == authority && &account.mint == mint) {
        return Err(Error::WrongTokenAccount);
    }
    if !(account.amount > 0 || close) {
        return Err(Error::WrongTokenAccount);
    }
    Ok(plan(mint, program, account.amount, close))
}

/// `sweep_sol` for sleeve 0, after the sleeve's transfer: the vault
/// account's lamports above its rent-exempt `minimum`, which move to the
/// exit destination (none if it holds no more).
pub fn vault_excess(lamports: u64, minimum: u64) -> u64 {
    if lamports > minimum {
        lamports - minimum
    } else {
        0
    }
}

/// `sweep_in`: the vault is opened.
pub fn check_sweep_in(v: &Vault) -> Result<(), Error> {
    if v.opened != 1 {
        return Err(Error::VaultNotOpened);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINT: Key = [9; 32];
    const SLEEVE: Key = [5; 32];

    #[test]
    fn plan_always_unwraps_wrapped_sol_of_the_classic_program() {
        let unwrap = Plan { unwrap: true, transfer: 0, close: false };
        assert_eq!(plan(&WSOL_MINT, &TOKEN_PROGRAM, 7, true), unwrap);
        assert_eq!(plan(&WSOL_MINT, &TOKEN_PROGRAM, 7, false), unwrap);
        assert_eq!(plan(&WSOL_MINT, &[1; 32], 7, true), Plan { unwrap: false, transfer: 7, close: true });
        assert_eq!(plan(&MINT, &TOKEN_PROGRAM, 0, true), Plan { unwrap: false, transfer: 0, close: true });
    }

    #[test]
    fn vault_excess_is_saturating_sub() {
        for (l, m) in [(0, 0), (5, 3), (3, 5), (7, 7), (u64::MAX, 0), (0, u64::MAX)] {
            assert_eq!(vault_excess(l, m), l.saturating_sub(m));
        }
    }

    #[test]
    fn account_checks_come_in_order() {
        let mut p = Positions::default();
        let good = HeldAccount { owner: SLEEVE, mint: MINT, amount: 3 };
        for bad in [HeldAccount { owner: [1; 32], ..good }, HeldAccount { mint: [1; 32], ..good }] {
            assert_eq!(take(&mut p, &bad, &SLEEVE, &MINT, &TOKEN_PROGRAM, false), Err(Error::WrongTokenAccount));
            assert_eq!(check_stray_account(&bad, &SLEEVE, &MINT, &TOKEN_PROGRAM, false), Err(Error::WrongTokenAccount));
        }
        let empty = HeldAccount { amount: 0, ..good };
        assert_eq!(check_stray_account(&empty, &SLEEVE, &MINT, &TOKEN_PROGRAM, false), Err(Error::WrongTokenAccount));
        assert!(check_stray_account(&empty, &SLEEVE, &MINT, &TOKEN_PROGRAM, true).is_ok());
        assert!(take(&mut p, &empty, &SLEEVE, &MINT, &TOKEN_PROGRAM, false).is_ok());
    }
}
