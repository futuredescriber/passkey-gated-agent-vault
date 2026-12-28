//! `remove_token` and sleeves without a list: the pure rules in `vault_core::listing` on a vault built
//! in memory. (`add_token`'s are in `move_tests.rs`.)

use crate::state::*;
use vault_core::proposal::Terms;
use vault_core::{listing, position, proposal, sales, Error};

const WSOL: [u8; 32] = vault_core::sweep::WSOL_MINT;
const AGENT: [u8; 32] = [5; 32];
const NOW: i64 = 150;

fn token(i: u8) -> [u8; 32] {
    [20 + i; 32]
}

/// A treasury and two expandable sleeves, each listing tokens 0 to 2 and
/// holding none. Approvals last 120 seconds.
fn vault(data: &mut [u8]) -> &mut Vault {
    data.fill(0);
    let v = vault_from_bytes_mut(data).unwrap();
    v.sleeve_count = 3;
    v.active = 1;
    v.opened = 1;
    v.creator_confirmed = 1;
    v.execution_window.set(120);
    v.proposer = AGENT;
    v.executor = AGENT;
    v.day_limits[1].maximum.set(500);
    v.day_limits[1].current.set(100);
    for s in v.sleeves[..3].iter_mut() {
        s.reserve_mint = WSOL;
        s.strict = 1;
    }
    for s in v.sleeves[1..3].iter_mut() {
        s.strict = 2;
        for i in 0..3 {
            listing::add_token(s, &token(i)).unwrap();
        }
    }
    v
}

fn buy(sleeve: u8, i: u8) -> Terms {
    Terms {
        kind: KIND_SWAP, sleeve, to_sleeve: sleeve, amount: 10, min_out: 1, approve_by: 200,
        input_mint: WSOL, output_mint: token(i), input_decimals: 9, output_decimals: 6,
    }
}

fn sale(sleeve: u8, i: u8) -> Terms {
    Terms {
        input_mint: token(i), output_mint: WSOL, input_decimals: 6, output_decimals: 9, ..buy(sleeve, i)
    }
}

fn hold(v: &mut Vault, sleeve: usize, i: u8) {
    position::record_buy(&mut v.sleeves[sleeve].positions, &token(i), 10, 10).unwrap();
}

fn check(v: &Vault, sleeve: u8, i: u8) -> Result<(), Error> {
    listing::check_remove_token(v, NOW, sleeve, &token(i))
}

#[test]
fn removing_keeps_the_order_and_clears_the_freed_slot() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    for i in 0..3 {
        assert_eq!(check(v, 1, i), Ok(()));
    }
    listing::remove_token(v, 1, &token(1));
    assert_eq!(v.sleeves[1].listed_tokens(), [token(0), token(2)]);
    assert_eq!(v.sleeves[1].tokens[2..], [[0; 32]; 6]);
    assert_eq!(v.sleeves[2].token_count, 3, "the other sleeve keeps its list");
    assert_eq!(check(v, 1, 1), Err(Error::TokenNotListed));
    assert_eq!(proposal::record(v, NOW, &buy(1, 1)), Err(Error::TokenNotListed));
    // It can be listed again, at the end.
    listing::add_token(&mut v.sleeves[1], &token(1)).unwrap();
    assert_eq!(v.sleeves[1].listed_tokens(), [token(0), token(2), token(1)]);
}

#[test]
fn removing_makes_room_in_a_full_list() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    for i in 3..8 {
        listing::add_token(&mut v.sleeves[1], &token(i)).unwrap();
    }
    assert_eq!(listing::add_token(&mut v.sleeves[1], &token(8)), Err(Error::ListFull));
    listing::remove_token(v, 1, &token(7));
    listing::add_token(&mut v.sleeves[1], &token(8)).unwrap();
    assert_eq!(v.sleeves[1].tokens[7], token(8));
    for i in [0, 1, 2, 3, 4, 5, 6, 8] {
        listing::remove_token(v, 1, &token(i));
    }
    assert_eq!((v.sleeves[1].token_count, v.sleeves[1].tokens), (0, [[0; 32]; 8]));
}

#[test]
fn removing_needs_an_expandable_sleeve_of_a_working_vault_and_a_listed_token_it_holds_none_of() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    assert_eq!(check(v, 0, 0), Err(Error::BadConfig), "the treasury");
    assert_eq!(check(v, 3, 0), Err(Error::InvalidInstruction));
    v.sleeves[1].strict = 1;
    assert_eq!(check(v, 1, 0), Err(Error::BadConfig), "a fixed list");
    v.sleeves[1].strict = 2;
    assert_eq!(check(v, 1, 3), Err(Error::TokenNotListed));
    assert_eq!(listing::check_remove_token(v, NOW, 1, &WSOL), Err(Error::TokenNotListed), "the reserve");
    hold(v, 1, 0);
    assert_eq!(check(v, 1, 0), Err(Error::TokenHeld));
    assert_eq!((check(v, 1, 1), check(v, 2, 0)), (Ok(()), Ok(())), "another token, another sleeve");
    position::remove(&mut v.sleeves[1].positions, &token(0), 9).unwrap();
    assert_eq!(check(v, 1, 0), Err(Error::TokenHeld));
    position::remove(&mut v.sleeves[1].positions, &token(0), 1).unwrap();
    assert_eq!(check(v, 1, 0), Ok(()));
    v.locked_down = 1;
    assert_eq!(check(v, 1, 0), Err(Error::LockedDown));
    v.locked_down = 0;
    v.exiting = 1;
    assert_eq!(check(v, 1, 0), Err(Error::LockedDown));
}

#[test]
fn a_request_to_trade_the_token_is_cancelled_and_an_approval_in_time_refuses_the_removal() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    proposal::record(v, 100, &buy(1, 0)).unwrap();
    assert_eq!(check(v, 1, 0), Ok(()), "only asked for");
    proposal::approve(v, NOW);
    assert_eq!(check(v, 1, 0), Err(Error::ProposalSlotBusy));
    assert_eq!((check(v, 1, 1), check(v, 2, 0)), (Ok(()), Ok(())), "another token, another sleeve");
    assert_eq!(listing::check_remove_token(v, NOW + 120, 1, &token(0)), Err(Error::ProposalSlotBusy));
    assert_eq!(listing::check_remove_token(v, NOW + 121, 1, &token(0)), Ok(()), "lapsed");
    // Removing another token, or the same one elsewhere, leaves the approval.
    listing::remove_token(v, 1, &token(1));
    listing::remove_token(v, 2, &token(0));
    assert_eq!(v.proposal.state, PROPOSAL_APPROVED);
    listing::remove_token(v, 1, &token(0));
    assert_eq!(v.proposal.state, PROPOSAL_NONE);
}

#[test]
fn a_move_is_no_trade_of_its_mint() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    let m = Terms { kind: KIND_MOVE, to_sleeve: 2, min_out: 0, output_mint: WSOL, ..buy(1, 0) };
    v.sleeves[1].tokens[0] = WSOL;
    v.sleeves[1].reserve_mint = [7; 32];
    proposal::record(v, 100, &m).unwrap();
    proposal::approve(v, NOW);
    assert_eq!(listing::check_remove_token(v, NOW, 1, &WSOL), Ok(()));
    listing::remove_token(v, 1, &WSOL);
    assert_eq!(v.proposal.state, PROPOSAL_APPROVED);
}

#[test]
fn a_sale_list_that_still_sells_the_token_counts_like_a_proposal() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    hold(v, 1, 0);
    hold(v, 1, 1);
    let mut terms = [sale(1, 0); MAX_SALES];
    terms[1] = sale(1, 1);
    sales::record(v, 100, 200, &terms, 2).unwrap();
    // As if the units had been sold (two entries may each sell the whole holding).
    v.sleeves[1].positions = Default::default();
    assert_eq!(check(v, 1, 1), Ok(()), "only asked for");
    sales::approve(v, NOW);
    assert_eq!(check(v, 1, 1), Err(Error::ProposalSlotBusy));
    assert_eq!((check(v, 1, 2), check(v, 2, 1)), (Ok(()), Ok(())), "another token, another sleeve");
    assert_eq!(listing::check_remove_token(v, NOW + 121, 1, &token(1)), Ok(()), "lapsed");
    // An entry already loaded no longer counts.
    sales::load(v, 1).unwrap();
    v.proposal.state = PROPOSAL_NONE;
    assert_eq!(check(v, 1, 1), Ok(()));
    listing::remove_token(v, 1, &token(1));
    assert_eq!(v.sales.status, PROPOSAL_APPROVED, "the other sale stays");
    listing::remove_token(v, 1, &token(0));
    assert_eq!(v.sales.status, PROPOSAL_NONE);
}

#[test]
fn a_sleeve_without_a_list_trades_any_token_and_keeps_every_other_limit() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    assert_eq!(proposal::check_swap(v, NOW, &buy(1, 9)), Err(Error::TokenNotListed));
    v.sleeves[1].strict = 0;
    v.sleeves[1].token_count = 0;
    assert_eq!(proposal::check_swap(v, NOW, &buy(1, 9)), Ok(()));
    assert_eq!(proposal::check_swap(v, NOW, &Terms { amount: 101, ..buy(1, 9) }), Err(Error::WindowCap));
    assert_eq!(proposal::check_swap(v, NOW, &Terms { input_mint: token(8), ..buy(1, 9) }), Err(Error::ReserveNotOnOneSide));
    assert!(proposal::check_swap(v, NOW, &sale(1, 9)).is_err(), "nothing bought, nothing to sell");
    // At most eight different tokens at a time.
    for i in 0..8 {
        hold(v, 1, i);
    }
    assert_eq!(proposal::check_swap(v, NOW, &sale(1, 7)), Ok(()));
    assert_eq!(proposal::check_swap(v, NOW, &buy(1, 9)), Err(Error::ListFull));
    // There is no list to change.
    assert_eq!(listing::check_add_token(v, 1), Err(Error::BadConfig));
    assert_eq!(check(v, 1, 0), Err(Error::BadConfig));
}
