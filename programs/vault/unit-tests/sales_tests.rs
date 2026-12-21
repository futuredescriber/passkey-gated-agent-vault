//! The sale list: the pure rules in `vault_core::sales` (and what
//! `proposal`, `trade`, `lock` and `exit` do to a list) on a vault built in
//! memory.

use crate::state::*;
use vault_core::proposal::Terms;
use vault_core::{lock, position, proposal, sales, trade, Error, LeU64};

const WSOL: [u8; 32] = vault_core::sweep::WSOL_MINT;
const AGENT: [u8; 32] = [5; 32];
const CAP: u64 = 100;
const DAY: u64 = 500;

fn token(i: u8) -> [u8; 32] {
    [20 + i; 32]
}

/// A treasury and one trading sleeve holding 1,000 units of each of eight
/// listed tokens, each bought for `CAP` lamports.
fn vault(data: &mut [u8]) -> &mut Vault {
    data.fill(0);
    let v = vault_from_bytes_mut(data).unwrap();
    v.sleeve_count = 2;
    v.active = 1;
    v.opened = 1;
    v.creator_confirmed = 1;
    v.execution_window.set(120);
    v.proposer = AGENT;
    v.executor = AGENT;
    v.proposal_seq.set(41);
    for s in v.sleeves[..2].iter_mut() {
        s.reserve_mint = WSOL;
        s.strict = 1;
        s.per_trade_cap.set(CAP);
        s.day_cap.set(DAY);
        s.token_count = 8;
        for i in 0..8 {
            s.tokens[i] = token(i as u8);
            position::record_buy(&mut s.positions, &token(i as u8), 1_000, CAP).unwrap();
        }
    }
    v
}

fn sale(i: u8) -> Terms {
    Terms {
        kind: KIND_SWAP, sleeve: 1, to_sleeve: 1, amount: 1_000, min_out: 50 + i as u64, approve_by: 0,
        input_mint: token(i), output_mint: WSOL, input_decimals: 6, output_decimals: 9,
    }
}

fn eight() -> [Terms; MAX_SALES] {
    core::array::from_fn(|i| sale(i as u8))
}

/// Recorded at 100, to approve by 200, approved at 150: usable until 270.
fn approved(data: &mut [u8], terms: &[Terms; MAX_SALES], count: u8) {
    let v = vault(data);
    sales::record(v, 100, 200, terms, count).unwrap();
    sales::check_approve(v, 150).unwrap();
    sales::approve(v, 150);
}

/// Runs entry `i` as the program does: load, begin, finish.
fn sell(v: &mut Vault, now: i64, i: u8) -> Result<(), Error> {
    sales::check_load(v, &AGENT, now, i)?;
    sales::load(v, i)?;
    trade::check_begin(v, &AGENT, now)?;
    trade::charge(v, now)?;
    trade::open(v, &[1; 32], &[2; 32], 1_000, 0);
    trade::check_finish(v, &[1; 32], &[2; 32])?;
    trade::finish(v, 0, 1_000)
}

#[test]
fn eight_full_size_sales_run_once_each_from_one_approval() {
    let mut data = vec![0u8; VAULT_LEN];
    approved(&mut data, &eight(), 8);
    let v = vault_from_bytes_mut(&mut data).unwrap();
    assert_eq!((v.proposal_seq.get(), v.sales.base_seq.get()), (49, 41));
    // Any order; each keeps its own minimum and its own sequence number.
    for (done, i) in [3u8, 0, 7, 1, 2, 6, 5, 4].into_iter().enumerate() {
        assert_eq!(v.sales.left as usize, 8 - done);
        sales::check_load(v, &AGENT, 270, i).unwrap();
        let mut copy = data_of(v);
        let w = vault_from_bytes_mut(&mut copy).unwrap();
        sales::load(w, i).unwrap();
        let p = w.proposal;
        assert_eq!((p.state, p.kind, p.sleeve, p.to_sleeve), (PROPOSAL_APPROVED, KIND_SWAP, 1, 1));
        assert_eq!((p.seq.get(), p.min_out.get(), p.amount.get()), (42 + i as u64, 50 + i as u64, 1_000));
        assert_eq!((p.recorded_at.get(), p.approve_by.get(), p.approved_at.get()), (100, 200, 150));
        assert_eq!((p.input_mint, p.output_mint), (token(i), WSOL));
        sell(v, 270, i).unwrap();
        let again = sales::check_load(v, &AGENT, 270, i);
        assert_eq!(again, Err(Error::WrongProposalState));
    }
    // All eight fit in one day although the day cap is five trades.
    assert_eq!((v.sales.status, v.proposal.state), (PROPOSAL_NONE, PROPOSAL_NONE));
    assert_eq!(proposal::check_record(v, &AGENT, 270), Ok(()));
}

fn data_of(v: &Vault) -> Vec<u8> {
    let mut out = vec![0u8; VAULT_LEN];
    // SAFETY: `Vault` is plain bytes with alignment 1 and no padding.
    out.copy_from_slice(unsafe { core::slice::from_raw_parts((v as *const Vault).cast::<u8>(), VAULT_LEN) });
    out
}

#[test]
fn a_sale_that_fails_leaves_the_others_usable() {
    let mut data = vec![0u8; VAULT_LEN];
    approved(&mut data, &eight(), 3);
    // The transaction with entry 0 fails, so nothing it did is kept.
    let mut failed = data.clone();
    let w = vault_from_bytes_mut(&mut failed).unwrap();
    sales::load(w, 0).unwrap();
    trade::open(w, &[1; 32], &[2; 32], 1_000, 0);
    assert_eq!(trade::finish(w, 0, 49), Err(Error::MinOutNotMet));
    let v = vault_from_bytes_mut(&mut data).unwrap();
    sell(v, 200, 1).unwrap();
    sell(v, 210, 2).unwrap();
    // Entry 0 can still be tried until the one window closes, and no later.
    assert_eq!(proposal::check_record(v, &AGENT, 270), Err(Error::ProposalSlotBusy));
    assert_eq!(sales::check_load(v, &AGENT, 270, 0), Ok(()));
    assert_eq!(sales::check_load(v, &AGENT, 271, 0), Err(Error::ApprovalLapsed));
    assert_eq!(proposal::check_record(v, &AGENT, 271), Ok(()));
}

#[test]
fn only_sales_go_in_a_list() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    let check = |v: &Vault, t: Terms| sales::check_entry(v, 100, &t, 200);
    assert_eq!(check(v, sale(0)), Ok(()));
    // A buy, the treasury as the seller, a token not listed, more than was
    // bought, no minimum, no amount, a sleeve the vault does not have.
    let buy = Terms { input_mint: WSOL, output_mint: token(0), amount: 5, ..sale(0) };
    assert_eq!(check(v, buy), Err(Error::ReserveNotOnOneSide));
    assert_eq!(check(v, Terms { sleeve: 0, to_sleeve: 0, ..sale(0) }), Err(Error::InvalidInstruction));
    assert_eq!(check(v, Terms { input_mint: [9; 32], ..sale(0) }), Err(Error::TokenNotListed));
    assert_eq!(check(v, Terms { amount: 1_001, ..sale(0) }), Err(Error::NoPosition));
    assert_eq!(check(v, Terms { min_out: 0, ..sale(0) }), Err(Error::InvalidInstruction));
    assert_eq!(check(v, Terms { amount: 0, ..sale(0) }), Err(Error::InvalidInstruction));
    assert_eq!(check(v, Terms { sleeve: 2, to_sleeve: 2, ..sale(0) }), Err(Error::InvalidInstruction));
    assert_eq!(check(v, Terms { to_sleeve: 0, ..sale(0) }), Err(Error::InvalidInstruction));
    // Nor a move between sleeves, not even back to the treasury.
    let home = Terms { kind: KIND_MOVE, to_sleeve: 0, amount: 5, min_out: 0, input_mint: WSOL, ..sale(0) };
    assert_eq!(check(v, home), Err(Error::InvalidInstruction));
    assert_eq!(check(v, Terms { kind: 2, ..sale(0) }), Err(Error::InvalidInstruction));
}

#[test]
fn one_bad_entry_refuses_the_whole_list_and_the_count_is_one_to_eight() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    let before = data_of(v);
    for bad in 0..8 {
        let mut terms = eight();
        terms[bad].min_out = 0;
        assert_eq!(sales::record(v, 100, 200, &terms, 8), Err(Error::InvalidInstruction));
        assert!(data_of(v) == before, "nothing is recorded");
        // The same entry past the end of the list is not looked at.
        if bad > 0 {
            let mut copy = before.clone();
            sales::record(vault_from_bytes_mut(&mut copy).unwrap(), 100, 200, &terms, bad as u8).unwrap();
        }
    }
    assert_eq!(sales::record(v, 100, 200, &eight(), 0), Err(Error::InvalidInstruction));
    assert_eq!(sales::record(v, 100, 200, &eight(), 9), Err(Error::InvalidInstruction));
    assert_eq!(sales::record(v, 100, 100, &eight(), 8), Err(Error::ProposalExpired));
    assert_eq!(sales::record(v, 100, 100 + 1801, &eight(), 8), Err(Error::ProposalExpired));
    v.proposal_seq.set(u64::MAX - 7);
    assert_eq!(sales::record(v, 100, 200, &eight(), 8), Err(Error::Overflow));
}

#[test]
fn the_vault_holds_one_live_thing_at_a_time() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    sales::record(v, 100, 200, &eight(), 2).unwrap();
    assert_eq!(proposal::check_record(v, &AGENT, 200), Err(Error::ProposalSlotBusy));
    // An unapproved list expires; what is recorded next clears it for good.
    assert_eq!(sales::check_approve(v, 201), Err(Error::ProposalExpired));
    assert_eq!(proposal::check_record(v, &AGENT, 201), Ok(()));
    proposal::record(v, 201, &Terms { approve_by: 300, ..sale(0) }).unwrap();
    assert_eq!((v.sales.status, v.proposal.state, v.proposal_seq.get()), (PROPOSAL_NONE, PROPOSAL_PENDING, 44));
    assert_eq!(sales::check_approve(v, 201), Err(Error::WrongProposalState));
    // And a list clears an expired proposal.
    assert_eq!(proposal::check_record(v, &AGENT, 300), Err(Error::ProposalSlotBusy));
    assert_eq!(proposal::check_record(v, &AGENT, 301), Ok(()));
    sales::record(v, 301, 400, &eight(), 2).unwrap();
    assert_eq!((v.sales.status, v.proposal.state), (PROPOSAL_PENDING, PROPOSAL_NONE));
    assert_eq!(proposal::check_approve(v, 301), Err(Error::WrongProposalState));
}

#[test]
fn load_needs_the_executor_an_approved_list_an_unused_entry_and_an_empty_slot() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    assert_eq!(sales::check_load(v, &AGENT, 150, 0), Err(Error::WrongProposalState));
    sales::record(v, 100, 200, &eight(), 2).unwrap();
    assert_eq!(sales::check_load(v, &AGENT, 150, 0), Err(Error::WrongProposalState));
    sales::approve(v, 150);
    assert_eq!(sales::check_load(v, &AGENT, 150, 1), Ok(()));
    assert_eq!(sales::check_load(v, &AGENT, 150, 2), Err(Error::InvalidInstruction));
    assert_eq!(sales::check_load(v, &AGENT, 150, 255), Err(Error::InvalidInstruction));
    assert_eq!(sales::check_load(v, &[6; 32], 150, 0), Err(Error::WrongSigner));
    v.swap.open = 1;
    assert_eq!(sales::check_load(v, &AGENT, 150, 0), Err(Error::SwapSequence));
    v.swap.open = 0;
    sales::load(v, 0).unwrap();
    assert_eq!(sales::check_load(v, &AGENT, 150, 1), Err(Error::ProposalSlotBusy));
    v.exiting = 1;
    assert_eq!(sales::check_load(v, &AGENT, 150, 1), Err(Error::Exiting));
    v.locked_down = 1;
    assert_eq!(sales::check_load(v, &AGENT, 150, 1), Err(Error::LockedDown));
}

#[test]
fn cancel_lock_down_and_exit_stop_what_is_left() {
    let stops: [fn(&mut Vault); 4] = [
        |v| proposal::cancel(v, &AGENT).unwrap(),
        |v| lock::lock(v).unwrap(),
        |v| v.begin_exit([7; 32]),
        |v| {
            // Also with an entry loaded and not carried out.
            sales::load(v, 1).unwrap();
            proposal::cancel(v, &AGENT).unwrap();
        },
    ];
    for stop in stops {
        let mut data = vec![0u8; VAULT_LEN];
        approved(&mut data, &eight(), 8);
        let v = vault_from_bytes_mut(&mut data).unwrap();
        sell(v, 200, 0).unwrap();
        stop(v);
        assert_eq!((v.sales.status, v.proposal.state), (PROPOSAL_NONE, PROPOSAL_NONE));
        assert!(sales::check_load(v, &AGENT, 200, 2).is_err());
        assert!(trade::check_begin(v, &AGENT, 200).is_err());
    }
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    assert_eq!(proposal::cancel(v, &AGENT), Err(Error::WrongProposalState));
}

/// Changing any signed field of any slot, or the list's own fields, changes
/// the signed bytes; what the owner does not sign does not.
#[test]
fn the_signed_bytes_fix_every_entry() {
    let mut data = vec![0u8; VAULT_LEN];
    approved(&mut data, &eight(), 7);
    let l = vault_from_bytes_mut(&mut data).unwrap().sales;
    let signed = l.signed_bytes();
    assert_eq!(signed.len(), 689);
    assert!(signed[25 + 7 * 83..].iter().all(|b| *b == 0), "the slot after the last entry is empty");
    let differs = |change: &dyn Fn(&mut SaleList)| {
        let mut m = l;
        change(&mut m);
        m.signed_bytes() != signed
    };
    for i in 0..MAX_SALES {
        let fields: [&dyn Fn(&mut SaleEntry); 7] = [
            &|e| e.sleeve ^= 1, &|e| e.input_decimals ^= 1, &|e| e.output_decimals ^= 1, &|e| e.input_mint[31] ^= 1, &|e| e.output_mint[0] ^= 1,
            &|e| e.amount = LeU64((e.amount.get() ^ 1).to_le_bytes()), &|e| e.min_out.0[7] ^= 1,
        ];
        for f in fields {
            assert!(differs(&|m| f(&mut m.entries[i])));
        }
        assert!(!differs(&|m| m.entries[i].used ^= 1));
    }
    assert!(differs(&|m| m.count ^= 1) && differs(&|m| m.base_seq.0[0] ^= 1));
    assert!(differs(&|m| m.recorded_at.0[0] ^= 1) && differs(&|m| m.approve_by.0[0] ^= 1));
    assert!(!differs(&|m| { m.status ^= 1; m.left ^= 1; m.approved_at.0[0] ^= 1 }));
}

#[test]
fn sells_have_room_for_a_full_list_and_buys_keep_the_day_cap() {
    let mut data = vec![0u8; VAULT_LEN];
    let v = vault(&mut data);
    assert_eq!(trade::sell_cap(&v.sleeves[1]), Ok(8 * CAP));
    v.sleeves[1].day_cap.set(9 * CAP);
    assert_eq!(trade::sell_cap(&v.sleeves[1]), Ok(9 * CAP));
    v.sleeves[1].per_trade_cap.set(u64::MAX);
    assert_eq!(trade::sell_cap(&v.sleeves[1]), Err(Error::Overflow));

    let v = vault(&mut data);
    let swap = |v: &mut Vault, input: [u8; 32], output: [u8; 32], amount: u64| {
        v.proposal.sleeve = 1;
        v.proposal.input_mint = input;
        v.proposal.output_mint = output;
        v.proposal.amount.set(amount);
        trade::charge(v, 1_000)
    };
    for i in 0..8 {
        assert_eq!(swap(v, token(i), WSOL, 1_000), Ok(()));
    }
    assert_eq!(swap(v, token(0), WSOL, 1), Err(Error::WindowCap));
    for _ in 0..5 {
        assert_eq!(swap(v, WSOL, token(0), CAP), Ok(()));
    }
    assert_eq!(swap(v, WSOL, token(0), 1), Err(Error::WindowCap));
}
