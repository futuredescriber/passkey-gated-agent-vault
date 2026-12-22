//! The plain-data rules of `withdraw` (tag 7).
//!
//! The program's `ix/transfer.rs` reads the accounts (vault, sleeve authority,
//! mint, treasury and destination token accounts, including the destination's
//! program and associated-token address), then calls `withdraw` below, then
//! checks the passkey approval of mint | amount | decimals | destination, and
//! only then performs the returned `Payout` with `transfer_checked`. The
//! treasury never trades, so it has no positions to update.
//! The passkey check, account reads and CPI are outside this crate.

use crate::payout::{check_destination_fields, is_enrolled, DestinationAccount};
use crate::{Error, Key};

/// The transfer a withdrawal performs: `amount` units into the destination
/// token account, whose checked owner is `beneficiary`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Payout {
    pub beneficiary: Key,
    pub amount: u64,
}

/// Checks a withdrawal of `amount` units of `mint` to `destination`, paid
/// into `account`, and returns the transfer to perform. In order: the amount
/// is not zero, the destination is enrolled, and the token account is owned
/// by the destination, holds `mint` and is initialised.
pub fn withdraw(
    destinations: &[Key],
    destination: &Key,
    account: &DestinationAccount,
    mint: &Key,
    amount: u64,
) -> Result<Payout, Error> {
    if amount == 0 {
        return Err(Error::InvalidInstruction);
    }
    if !is_enrolled(destinations, destination) {
        return Err(Error::DestinationNotEnrolled);
    }
    check_destination_fields(account, destination, mint)?;
    Ok(Payout { beneficiary: account.owner, amount })
}

#[cfg(test)]
mod tests {
    use super::*;

    const WALLET: Key = [7; 32];
    const MINT: Key = [9; 32];

    fn account(owner: Key, mint: Key, state: u8) -> DestinationAccount {
        DestinationAccount { owner, mint, state }
    }

    #[test]
    fn refusals_come_in_order_and_a_good_withdrawal_pays_its_amount() {
        let good = account(WALLET, MINT, 1);
        assert_eq!(withdraw(&[WALLET], &WALLET, &good, &MINT, 0), Err(Error::InvalidInstruction));
        assert_eq!(withdraw(&[], &WALLET, &good, &MINT, 1), Err(Error::DestinationNotEnrolled));
        assert_eq!(withdraw(&[[1; 32]], &WALLET, &good, &MINT, 1), Err(Error::DestinationNotEnrolled));
        for bad in [account([1; 32], MINT, 1), account(WALLET, [1; 32], 1), account(WALLET, MINT, 0), account(WALLET, MINT, 2)] {
            assert_eq!(withdraw(&[WALLET], &WALLET, &bad, &MINT, 1), Err(Error::WrongTokenAccount));
        }
        assert_eq!(withdraw(&[WALLET], &WALLET, &good, &MINT, 4), Ok(Payout { beneficiary: WALLET, amount: 4 }));
    }
}
