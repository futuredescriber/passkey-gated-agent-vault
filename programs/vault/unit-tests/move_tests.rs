//! Moves between sleeves, the treasury that never trades, the per-sleeve
//! token list, and the opening's sleeve shape: the pure rules in `vault_core::{proposal, moves, listing,
//! opening}` on a vault built in memory.

use crate::state::*;
use vault_core::trade::CEILINGS;
use vault_core::{listing, moves, opening, position, proposal, Error};

const WSOL: [u8; 32] = vault_core::sweep::WSOL_MINT;
fn usdc() -> [u8; 32] {
    CEILINGS[0].mint
}

/// A vault with `n` sleeves, active, with an approved move of `amount` wrapped
/// SOL from sleeve 0 to sleeve 1 approved at time 100 (window 120).
fn vault(data: &mut [u8], n: u8, amount: u64) -> &mut Vault {
    data.fill(0);
    let v = vault_from_bytes_mut(data).unwrap();
    v.sleeve_count = n;
    v.active = 1;
    v.execution_window.set(120);
    for i in 0..n as usize {
        v.sleeves[i].reserve_mint = WSOL;
        v.sleeves[i].strict = 1;
    }
    let p = &mut v.proposal;
    p.state = PROPOSAL_APPROVED;
    p.kind = KIND_MOVE;
    p.sleeve = 0;
    p.to_sleeve = 1;
    p.input_mint = WSOL;
    p.output_mint = WSOL;
    p.amount.set(amount);
    p.approved_at.set(100);
    v
}

fn terms(from: u8, to: u8, mint: [u8; 32]) -> proposal::Terms {
    proposal::Terms {
        kind: KIND_MOVE, sleeve: from, to_sleeve: to, amount: 5, min_out: 0, approve_by: 200,
        input_mint: mint, output_mint: mint, input_decimals: 9, output_decimals: 9,
    }
}

#[test]
fn a_move_is_between_two_sleeves_of_one_reserve_asset() {
    assert_eq!(proposal::check_move(&terms(0, 1, WSOL)), Ok(()));
    assert_eq!(proposal::check_move(&terms(3, 0, usdc())), Ok(()));
    assert_eq!(proposal::check_move(&terms(1, 1, WSOL)), Err(Error::InvalidInstruction));
    assert_eq!(proposal::check_move(&terms(0, 1, [7; 32])), Err(Error::WrongMint));
    let mut t = terms(0, 1, WSOL);
    t.output_mint = usdc();
    assert_eq!(proposal::check_move(&t), Err(Error::WrongMint));
    let mut t = terms(0, 1, WSOL);
    t.min_out = 1;
    assert_eq!(proposal::check_move(&t), Err(Error::InvalidInstruction));
    let mut t = terms(0, 1, WSOL);
    t.kind = 2; // the removed move kind is never a kind again
    assert_eq!(proposal::check_move(&t), Err(Error::InvalidInstruction));
}

#[test]
fn record_takes_the_move_terms_and_check_terms_keeps_both_sleeves_in_range() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data, 2, 0);
    v.proposal.state = PROPOSAL_NONE;
    assert_eq!(proposal::check_terms(v, 100, 0, 2, 5, 200), Err(Error::InvalidInstruction));
    assert_eq!(proposal::check_terms(v, 100, 2, 0, 5, 200), Err(Error::InvalidInstruction));
    assert_eq!(proposal::check_terms(v, 100, 1, 0, 5, 200), Ok(()));
    proposal::record(v, 100, &terms(1, 0, WSOL)).unwrap();
    let p = v.proposal;
    assert_eq!((p.state, p.kind, p.sleeve, p.to_sleeve, p.amount.get(), p.min_out.get()), (PROPOSAL_PENDING, KIND_MOVE, 1, 0, 5, 0));
    // A swap that names another sleeve as its destination is refused.
    let mut swap = terms(0, 1, WSOL);
    swap.kind = KIND_SWAP;
    swap.output_mint = [9; 32];
    swap.min_out = 1;
    assert_eq!(proposal::record(v, 100, &swap), Err(Error::InvalidInstruction));
}

/// No settings make the treasury trade: the same buy and sell that sleeve 1
/// may propose are refused in sleeve 0, even with caps, a listed token and a
/// position an opening would never give it.
#[test]
fn the_treasury_never_trades() {
    const TOKEN: [u8; 32] = [9; 32];
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data, 2, 0);
    v.proposal.state = PROPOSAL_NONE;
    for s in v.sleeves[..2].iter_mut() {
        s.per_trade_cap.set(100);
        s.day_cap.set(100);
        s.token_count = 1;
        s.tokens[0] = TOKEN;
        position::record_buy(&mut s.positions, &TOKEN, 40, 8).unwrap();
    }
    for (input_mint, output_mint) in [(WSOL, TOKEN), (TOKEN, WSOL)] {
        let swap = |sleeve| proposal::Terms { kind: KIND_SWAP, min_out: 1, input_mint, output_mint, ..terms(sleeve, sleeve, WSOL) };
        assert_eq!(proposal::record(v, 100, &swap(0)), Err(Error::InvalidInstruction));
        assert_eq!((v.proposal.state, v.proposal_seq.get()), (PROPOSAL_NONE, 0));
        assert_eq!(proposal::check_swap(&v.sleeves[1], &swap(1)), Ok(()));
    }
}

#[test]
fn execute_needs_an_approved_move_inside_its_window_and_runs_once() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data, 2, 10);
    assert_eq!(moves::check_execute(v, 220), Ok(()));
    assert_eq!(moves::check_execute(v, 221), Err(Error::ApprovalLapsed));
    v.proposal.state = PROPOSAL_PENDING;
    assert_eq!(moves::check_execute(v, 150), Err(Error::WrongProposalState));
    v.proposal.state = PROPOSAL_APPROVED;
    v.proposal.kind = KIND_SWAP;
    assert_eq!(moves::check_execute(v, 150), Err(Error::WrongProposalState));
    v.proposal.kind = KIND_MOVE;
    v.swap.open = 1;
    assert_eq!(moves::check_execute(v, 150), Err(Error::SwapSequence));
    v.swap.open = 0;
    v.exiting = 1;
    assert_eq!(moves::check_execute(v, 150), Err(Error::Exiting));
    v.locked_down = 1;
    assert_eq!(moves::check_execute(v, 150), Err(Error::LockedDown));
    v.locked_down = 0;
    v.exiting = 0;
    moves::execute(v).unwrap();
    assert_eq!(v.proposal.state, PROPOSAL_NONE);
    assert_eq!(moves::check_execute(v, 150), Err(Error::WrongProposalState));
}

#[test]
fn execute_refuses_a_move_outside_the_vaults_sleeves_and_retires_moved_units() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data, 2, 10);
    v.proposal.to_sleeve = 2;
    assert_eq!(moves::execute(v), Err(Error::InvalidInstruction));
    v.proposal.to_sleeve = 0;
    assert_eq!(moves::execute(v), Err(Error::InvalidInstruction));
    // Bought wrapped SOL in sleeve 1 (a USDC sleeve listing it), moved to sleeve 0.
    v.sleeves[1].reserve_mint = usdc();
    position::record_buy(&mut v.sleeves[1].positions, &WSOL, 40, 8).unwrap();
    v.proposal.sleeve = 1;
    v.proposal.amount.set(30);
    moves::execute(v).unwrap();
    let held: u64 = v.sleeves[1].positions.iter().filter(|p| p.mint == WSOL).map(|p| p.held.get()).sum();
    assert_eq!(held, 10, "the 30 moved units left the position");
}

#[test]
fn add_token_names_an_expandable_sleeve_of_the_vault() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data, 3, 0);
    v.creator_confirmed = 1;
    v.sleeves[2].strict = 2;
    assert_eq!(listing::check_add_token(v, 2), Ok(()));
    assert_eq!(listing::check_add_token(v, 1), Err(Error::BadConfig));
    assert_eq!(listing::check_add_token(v, 3), Err(Error::InvalidInstruction));
    v.exiting = 1;
    assert_eq!(listing::check_add_token(v, 2), Err(Error::LockedDown));
}

#[test]
fn the_opening_shape_allows_a_treasury_that_cannot_trade_and_up_to_three_trading_sleeves() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data, 4, 0);
    v.unproven_count = 1;
    v.has_recovery = 1;
    v.proposer = [5; 32];
    v.executor = [5; 32];
    v.recovery = [6; 32];
    v.sleeves[3].reserve_mint = usdc();
    v.sleeves[2].strict = 2;
    assert_eq!(opening::check_setup_shape(v), Ok(()));
    // Without a list, and then without a starting token.
    v.sleeves[3].strict = 0;
    assert_eq!(opening::check_setup_shape(v), Ok(()));
    v.sleeves[3].token_count = 1;
    assert_eq!(opening::check_setup_shape(v), Err(Error::BadConfig));
    v.sleeves[3].token_count = 0;
    v.sleeves[3].strict = 3;
    assert_eq!(opening::check_setup_shape(v), Err(Error::BadConfig));
    v.sleeves[3].strict = 1;
    v.sleeve_count = 5;
    assert_eq!(opening::check_setup_shape(v), Err(Error::BadConfig));
    v.sleeve_count = 0;
    assert_eq!(opening::check_setup_shape(v), Err(Error::BadConfig));
    v.sleeve_count = 4;
    // The treasury: wrapped SOL, and none of what a sleeve trades with.
    let treasury = v.sleeves[0];
    let changes: [fn(&mut Sleeve); 5] =
        [|s| s.reserve_mint = usdc(), |s| s.day_cap.set(1), |s| s.strict = 2, |s| s.strict = 0, |s| s.token_count = 1];
    for change in changes {
        change(&mut v.sleeves[0]);
        assert_eq!(opening::check_setup_shape(v), Err(Error::BadConfig));
        v.sleeves[0] = treasury;
    }
    assert_eq!(opening::check_setup_shape(v), Ok(()));
}
