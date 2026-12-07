//! The plain-data rules of `withdraw` (tag 7).
//!
//! The program's `ix/transfer.rs` reads the accounts (vault, sleeve authority,
//! mint, treasury and destination token accounts, including the destination's
//! program and associated-token address), then calls `withdraw` below, then
//! checks the passkey approval of mint | amount | decimals | destination, and
//! only then stores the updated positions and performs the returned `Payout`
//! with `transfer_checked`.
//! The passkey check, account reads and CPI are outside this crate.

use crate::payout::{check_destination_fields, is_enrolled, DestinationAccount};
use crate::position;
use crate::{Error, Key};

/// The transfer a withdrawal performs: `amount` units into the destination
/// token account, whose checked owner is `beneficiary`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Payout {
    pub beneficiary: Key,
    pub amount: u64,
}

/// Checks a withdrawal of `amount` units of `mint` to `destination`, paid
/// into `account`, retires the withdrawn units from the treasury's
/// `positions`, and returns the transfer to perform. In order: the amount is
/// not zero, the destination is enrolled, and the token account is owned by
/// the destination, holds `mint` and is initialised.
pub fn withdraw(
    destinations: &[Key],
    destination: &Key,
    account: &DestinationAccount,
    mint: &Key,
    amount: u64,
    positions: &mut position::Positions,
) -> Result<Payout, Error> {
    if amount == 0 {
        return Err(Error::InvalidInstruction);
    }
    if !is_enrolled(destinations, destination) {
        return Err(Error::DestinationNotEnrolled);
    }
    check_destination_fields(account, destination, mint)?;
    // Withdrawn units leave the treasury's position.
    position::remove(positions, mint, amount)?;
    Ok(Payout { beneficiary: account.owner, amount })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::position::{Position, Positions};
    use crate::LeU64;

    const WALLET: Key = [7; 32];
    const MINT: Key = [9; 32];

    fn account(owner: Key, mint: Key, state: u8) -> DestinationAccount {
        DestinationAccount { owner, mint, state }
    }

    fn holding(held: u64, cost: u64) -> Positions {
        let mut p = Positions::default();
        p[3] = Position { mint: MINT, held: LeU64(held.to_le_bytes()), cost: LeU64(cost.to_le_bytes()) };
        p
    }

    #[test]
    fn refusals_come_in_order() {
        let mut p = holding(10, 10);
        let good = account(WALLET, MINT, 1);
        assert_eq!(withdraw(&[WALLET], &WALLET, &good, &MINT, 0, &mut p), Err(Error::InvalidInstruction));
        assert_eq!(withdraw(&[], &WALLET, &good, &MINT, 1, &mut p), Err(Error::DestinationNotEnrolled));
        assert_eq!(withdraw(&[[1; 32]], &WALLET, &good, &MINT, 1, &mut p), Err(Error::DestinationNotEnrolled));
        for bad in [account([1; 32], MINT, 1), account(WALLET, [1; 32], 1), account(WALLET, MINT, 0), account(WALLET, MINT, 2)] {
            assert_eq!(withdraw(&[WALLET], &WALLET, &bad, &MINT, 1, &mut p), Err(Error::WrongTokenAccount));
        }
        assert_eq!(p[3].held.get(), 10); // nothing retired by a refusal
    }

    #[test]
    fn retires_withdrawn_units_rounding_the_cost_down() {
        let mut p = holding(10, 7);
        let paid = Payout { beneficiary: WALLET, amount: 4 };
        assert_eq!(withdraw(&[WALLET], &WALLET, &account(WALLET, MINT, 1), &MINT, 4, &mut p), Ok(paid));
        assert_eq!((p[3].held.get(), p[3].cost.get()), (6, 5)); // 7 * 4 / 10 = 2 retired
        assert_eq!(withdraw(&[WALLET], &WALLET, &account(WALLET, MINT, 1), &MINT, 100, &mut p).map(|x| x.amount), Ok(100));
        assert_eq!((p[3].mint, p[3].held.get(), p[3].cost.get()), ([0; 32], 0, 0)); // slot freed
        // Units never bought (deposited) can still be withdrawn.
        assert_eq!(withdraw(&[WALLET], &WALLET, &account(WALLET, MINT, 1), &MINT, 5, &mut p).map(|x| x.amount), Ok(5));
    }
}
