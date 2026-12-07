import Proofs.Withdraw
import Proofs.Proposal
import Proofs.LockDown
import Proofs.Exit
import Proofs.Sweep
import Proofs.AddToken
import Proofs.Record
import Proofs.BeginSwap
import Proofs.FinishSwap
import Proofs.Open

/-!
# The account invariants over a run of the program

`wallet_open_refines_model` proves that the account `wallet_open` writes is
`Opened`, `Setup`, `OneSleeve` and `WellFormed`, has exactly one sleeve,
the creator wallet as its only destination, and sleeve 0's listed tokens
distinct and neither zero nor the reserve (`ListedOK`): together `Inv`. This file proves
that every core function that writes the account keeps `Inv` when it
returns `Ok`, and so that `Inv` holds for every account reachable from a
zeroed account by `wallet_open` followed by any sequence of such steps
(`reachable_inv`). The refinements that assumed these invariants are then
restated for reachable accounts (the `*_reach` corollaries).

`Step v v'` lists the writes to the account, as the wrappers in
`programs/vault/src/ix/` make them (checked by reading, not proven):

- the passkey check (`passkey::verify`, outside the extracted code), which
  changes only `action_counter` and a passkey's `proven` byte; here any
  values of the two fields;
- `cancel`, `approve`, `lock`, `begin_exit` (`exit`), `close_to_source`,
  `record`, `charge`, `open` and `finish`, which return the account;
- `withdraw` and `take` (`sweep`), which return sleeve 0's positions, which
  the wrapper stores in sleeve 0 (`sleeve_mut(0)` in `ix/transfer.rs`;
  `sleeve_mut(index)` in `ix/exit.rs`, where the account's one sleeve slot
  makes `index` 0);
- `add_token`, which returns sleeve 0 (`&mut v.sleeves[0]` in
  `ix/settings.rs`).

Instructions that only check (`check_*`, `sleeve_bump`, `sweep_sol`,
`sweep_stray`, `wrap_sol`, `sweep_in`) leave the account as it was, so they
are no step. A step is a successful call: on an error the wrapper returns
it and the transaction is discarded. No step requires the checks that the
wrapper runs before it.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- The account invariants the refinements assume, and three more:
    exactly one sleeve, the creator wallet the only destination, and
    `ListedOK` for sleeve 0. -/
structure Inv (v : state.Vault) : Prop where
  opened : Opened v
  setup : Setup v
  one : OneSleeve v
  wf : WellFormed v
  count : v.sleeve_count.val = 1
  dests : destinationsOf v = [v.creator_wallet]
  listed : ListedOK (sleeve0 v)

/-- The fields `Opened`, `Setup`, `OneSleeve` and the destinations read
    are unchanged, and `ListedOK` is kept. -/
structure Frame (v v' : state.Vault) : Prop where
  opened : v'.opened = v.opened
  confirmed : v'.creator_confirmed = v.creator_confirmed
  active : v'.active = v.active
  executor : v'.executor = v.executor
  proposer : v'.proposer = v.proposer
  window : v'.execution_window = v.execution_window
  count : v'.sleeve_count = v.sleeve_count
  reserve : (sleeve0 v').reserve_mint = (sleeve0 v).reserve_mint
  strict : (sleeve0 v').strict = (sleeve0 v).strict
  dests : v'.destinations = v.destinations
  dcount : v'.destination_count = v.destination_count
  creator : v'.creator_wallet = v.creator_wallet
  listed : ListedOK (sleeve0 v) → ListedOK (sleeve0 v')

/-- A sleeve with the same listing and reserve keeps `ListedOK`. -/
theorem listedOK_of_same {a b : state.Sleeve} (h : SameListing a b) (hr : a.reserve_mint = b.reserve_mint) :
    ListedOK b → ListedOK a := by
  obtain ⟨ht, hn, -⟩ := h
  unfold ListedOK; rw [ht, hn, hr]; exact id

/-- A change that keeps those fields and leaves `exiting` and the proposal
    state in range keeps `Inv`. -/
theorem inv_of_frame {v v' : state.Vault} (hi : Inv v) (hf : Frame v v')
    (he : v'.exiting.val ≤ 1) (hs : v'.proposal.state.val ≤ 2) : Inv v' := by
  obtain ⟨⟨o1, o2, o3⟩, ⟨s1, s2, s3, s4⟩, hone, -, hcnt, hd, hL⟩ := hi
  refine ⟨⟨?_, ?_, ?_⟩, ⟨?_, ?_, ?_, ?_⟩, ?_, ⟨he, hs⟩, ?_, ?_, hf.listed hL⟩
  · rw [hf.opened, o1]
  · rw [hf.confirmed, o2]
  · rw [hf.active, o3]
  · rw [hf.reserve, s1]
  · rw [hf.executor, hf.proposer, s2]
  · rw [hf.strict]; exact s3
  · rw [hf.window]; exact s4
  · unfold OneSleeve at hone ⊢; rw [hf.count]; exact hone
  · rw [hf.count]; exact hcnt
  · unfold destinationsOf at hd ⊢; rw [hf.dests, hf.dcount, hf.creator]; exact hd

/-- The writes to the account (see the file's header). -/
inductive Step : state.Vault → state.Vault → Prop
  | passkey (v : state.Vault) (c : LeU64) (ps : Array state.Passkey 1#usize) :
      Step v { v with action_counter := c, passkeys := ps }
  | cancel (v v' : state.Vault) (signer : Bytes32)
      (h : proposal.cancel v signer = ok (.Ok (), v')) : Step v v'
  | approve (v v' : state.Vault) (now : I64)
      (h : proposal.approve v now = ok v') : Step v v'
  | lock (v v' : state.Vault)
      (h : lock.lock v = ok (.Ok (), v')) : Step v v'
  | exit (v v' : state.Vault) (dest : Bytes32)
      (h : state.Vault.begin_exit v dest = ok v') : Step v v'
  | close (v v' : state.Vault) (authority : Bytes32)
      (h : exit.close_to_source v authority = ok (.Ok (), v')) : Step v v'
  | withdraw (v : state.Vault) (ds : Slice Bytes32) (dest : Bytes32) (acct : payout.DestinationAccount)
      (mint : Bytes32) (amount : U64) (p : withdraw.Payout) (ps' : Array position.Position 8#usize)
      (h : withdraw.withdraw ds dest acct mint amount (sleeve0 v).positions = ok (.Ok p, ps')) :
      Step v { v with sleeves := Array.make 1#usize [{ sleeve0 v with positions := ps' }] }
  | sweep (v : state.Vault) (a : sweep.HeldAccount) (sleeve mint program : Bytes32) (close : Bool)
      (plan : sweep.Plan) (ps' : Array position.Position 8#usize)
      (h : sweep.take (sleeve0 v).positions a sleeve mint program close = ok (.Ok plan, ps')) :
      Step v { v with sleeves := Array.make 1#usize [{ sleeve0 v with positions := ps' }] }
  | addToken (v : state.Vault) (mint : Bytes32) (sl' : state.Sleeve)
      (h : listing.add_token (sleeve0 v) mint = ok (.Ok (), sl')) :
      Step v { v with sleeves := Array.make 1#usize [sl'] }
  | record (v v' : state.Vault) (now : I64) (t : proposal.Terms)
      (h : proposal.record v now t = ok (.Ok (), v')) : Step v v'
  | charge (v v' : state.Vault) (now : I64)
      (h : trade.charge v now = ok (.Ok (), v')) : Step v v'
  | openSwap (v v' : state.Vault) (ia oa : Bytes32) (ib ob : U64)
      (h : trade.open v ia oa ib ob = ok v') : Step v v'
  | finish (v v' : state.Vault) (ia oa : U64)
      (h : trade.finish v ia oa = ok (.Ok (), v')) : Step v v'

/-- `record` reads the proposal's sleeve from the account's one sleeve slot,
    so it fails (out of bounds) for any other index. -/
theorem record_sleeve0 {v v' : state.Vault} {now : I64} {t : proposal.Terms} {r}
    (h : proposal.record v now t = ok (r, v')) : t.sleeve.val = 0 := by
  by_contra hs
  unfold proposal.record at h
  have hc := cast_u8_usize t.sleeve
  generalize UScalar.cast UScalarTy.Usize t.sleeve = i at hc h
  have hi : ¬ i.val < 1 := by omega
  simp [lift, Array.index_usize, hi] at h

/-- Every step keeps `Inv`. -/
theorem step_inv {v v' : state.Vault} (hs : Step v v') (hi : Inv v) : Inv v' := by
  cases hs with
  | passkey c ps => exact inv_of_frame hi (by constructor <;> first | rfl | exact id) hi.wf.1 hi.wf.2
  | cancel _ signer h =>
    have hc := cancel_spec v signer
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc
      exact inv_of_frame hi (by constructor <;> first | rfl | exact id) hi.wf.1 (by simp)
  | approve _ now h =>
    have hc := approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]
    exact inv_of_frame hi (by constructor <;> first | rfl | exact id) hi.wf.1 (by simp)
  | lock _ h =>
    have hc := lock_spec v
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases c1 : v.opened = 0#u8 ∨ v.creator_confirmed = 1#u8
    · simp only [c1, not_true_eq_false, ↓reduceIte] at hc
      obtain ⟨-, rfl⟩ := hc
      exact inv_of_frame hi (by constructor <;> first | rfl | exact id) hi.wf.1 (by simp)
    · simp [c1] at hc
  | exit _ dest h =>
    have hc := begin_exit_spec v dest
    rw [h, WP.spec_ok] at hc
    subst hc
    exact inv_of_frame hi (by constructor <;> first | rfl | exact id) (by simp) (by simp)
  | close _ authority h =>
    have hc := close_to_source_spec v authority
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2 c3 c4
    · simp at hc
    · simp at hc
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc
      exact inv_of_frame hi (by constructor <;> first | rfl | exact id) (by simp) (by simp)
  | withdraw ds dest acct mint amount p ps' h =>
    exact inv_of_frame hi (by constructor <;> first | rfl | exact id) hi.wf.1 hi.wf.2
  | sweep a sleeve mint program close plan ps' h =>
    exact inv_of_frame hi (by constructor <;> first | rfl | exact id) hi.wf.1 hi.wf.2
  | addToken mint sl' h =>
    have hc := add_token_spec (sleeve0 v) mint
    rw [h, WP.spec_ok] at hc
    have hlk := (listedOK_add_token (sleeve0 v) mint (.Ok ()) sl' hc).2
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2 c3
    · simp at hc
    · simp at hc
    · simp at hc
    · obtain ⟨-, -, -, hsl⟩ := hc
      have hs0 : sleeve0 { v with sleeves := Array.make 1#usize [sl'] } = sl' := rfl
      refine inv_of_frame hi ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, ?_, ?_, rfl, rfl, rfl, hlk⟩ hi.wf.1 hi.wf.2
      · rw [hs0, hsl]
      · rw [hs0, hsl]
  | record _ now t h =>
    have hc := record_spec v now t (record_sleeve0 h)
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨rs, -, hne, hok⟩ := hc
    by_cases hr : rs = .Ok ()
    · obtain ⟨hmax, hlt⟩ := hok hr
      by_cases hm : u64 v.proposal_seq = 2^64 - 1
      · exact absurd (hmax hm).1 (by simp)
      · have hlt' : u64 v.proposal_seq < 2^64 - 1 := by
          have : u64 v.proposal_seq < 2^64 := by
            simp only [u64]; exact (core.num.U64.from_le_bytes v.proposal_seq).hBounds
          omega
        obtain ⟨-, hrec⟩ := hlt hlt'
        obtain ⟨hv', -, hst, -⟩ := hrec
        rw [hv']
        refine inv_of_frame hi (by constructor <;> first | rfl | exact id) hi.wf.1 ?_
        simp [hst]
    · obtain ⟨hr', -⟩ := hne hr
      exact absurd hr'.symm hr
  | charge _ now h =>
    have hc := charge_spec v now hi.one
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, ⟨sl, rw, hv', hsame, hres⟩, -⟩ := hc
    subst hv'
    exact inv_of_frame hi ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, hres, hsame.2.2, rfl, rfl, rfl,
      listedOK_of_same hsame hres⟩ hi.wf.1 hi.wf.2
  | openSwap _ ia oa ib ob h =>
    have hc := open_spec v ia oa ib ob
    rw [h, WP.spec_ok] at hc
    obtain ⟨sw, rfl, -⟩ := hc
    exact inv_of_frame hi (by constructor <;> first | rfl | exact id) hi.wf.1 hi.wf.2
  | finish _ ia oa h =>
    have hc := finish_spec v ia oa hi.one
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    cases he : FinishError v ia oa with
    | some e => rw [he] at hc; simp at hc
    | none =>
      rw [he] at hc
      obtain ⟨ps', -, hcl⟩ := hc
      obtain ⟨sl, hsl, rfl⟩ := hcl (by simp)
      refine inv_of_frame hi ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, ?_, ?_, rfl, rfl, rfl, ?_⟩ hi.wf.1 (by simp)
      · show (sl.val[0]'(by simp)).reserve_mint = _; rw [hsl]
      · show (sl.val[0]'(by simp)).strict = _; rw [hsl]
      · intro hL; show ListedOK (sl.val[0]'(by simp)); rw [hsl]; exact hL

/-- The account written by a successful `wallet_open` (the hypotheses of
    `wallet_open_refines_model` that concern the account) satisfies `Inv`. -/
theorem wallet_open_inv {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (v0 v1 v2 v4 : state.Vault) (bump : U8) (hash wallet agent intake vk sl : Bytes32)
    (config : Slice U8) (ctr : LeU64) (p : state.Passkey)
    (hz : Zeroed v0)
    (h1 : opening.initialize Hi h v0 bump hash config wallet agent = ok (.Ok (), v1))
    (h2 : opening.check_creator v1 wallet intake vk sl = ok (.Ok (), v2))
    (hctr : u64 ctr = 1)
    (h4 : opening.activate Hi h { v2 with action_counter := ctr } p = ok (.Ok (), v4)) :
    Inv v4 := by
  let addr : Bytes32 → Spec.Address := fun _ => 0
  let o : Vault.Opening :=
    { cfg := { agent := 0, recovery := 0, window := (i64 v4.execution_window).toNat,
               expandable := decide ((sleeve0 v4).strict = 2#u8),
               starterTokens := (listedOf v4).map addr },
      signer := 0, float := 0, held := 0, vaultRentCharge := 0, ataRentCharge := 0 }
  have hcfg : CfgRead addr v4 o.cfg := ⟨rfl, rfl, rfl, by simp [o], rfl⟩
  obtain ⟨-, -, ho, hs, hone, hwf, hcnt, hd, hL, -⟩ :=
    wallet_open_refines_model Hi h hh addr ⟨0, 0, 0, 0, 0, 0, {}, 0, 0, 0, fun _ => 0, fun _ => false⟩
      (fun _ _ => False) 0 o ⟨0, 0⟩ v0 v1 v2 v4 bump hash wallet agent intake vk sl config ctr p hz h1 h2 hctr h4 rfl hcfg
  exact ⟨ho, hs, hone, hwf, hcnt, hd, hL⟩

/-- The accounts the program can produce: a zeroed account opened by
    `wallet_open` (its hypotheses as in `wallet_open_refines_model`), then
    any sequence of steps. -/
inductive Reachable : state.Vault → Prop
  | opened {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
      (v0 v1 v2 v4 : state.Vault) (bump : U8) (hash wallet agent intake vk sl : Bytes32)
      (config : Slice U8) (ctr : LeU64) (p : state.Passkey)
      (hz : Zeroed v0)
      (h1 : opening.initialize Hi h v0 bump hash config wallet agent = ok (.Ok (), v1))
      (h2 : opening.check_creator v1 wallet intake vk sl = ok (.Ok (), v2))
      (hctr : u64 ctr = 1)
      (h4 : opening.activate Hi h { v2 with action_counter := ctr } p = ok (.Ok (), v4)) :
      Reachable v4
  | step {v v' : state.Vault} (hr : Reachable v) (hs : Step v v') : Reachable v'

/-- From a zeroed account, `wallet_open` followed by any sequence of
    successful steps leaves an account that is `Opened`, `Setup`,
    `OneSleeve` and `WellFormed`, with exactly one sleeve, the creator
    wallet as its only destination, and `ListedOK` for sleeve 0. -/
theorem reachable_inv {v : state.Vault} (hr : Reachable v) : Inv v := by
  induction hr with
  | opened Hi h hh v0 v1 v2 v4 bump hash wallet agent intake vk sl config ctr p hz h1 h2 hctr h4 =>
    exact wallet_open_inv Hi h hh v0 v1 v2 v4 bump hash wallet agent intake vk sl config ctr p hz h1 h2 hctr h4
  | step _ hs ih => exact step_inv hs ih

/-! ## The refinements on reachable accounts

The refinements that assumed `Opened`, `Setup`, `OneSleeve` or `WellFormed`,
with that hypothesis replaced by `Reachable v`. -/

/-- `Vault::sleeve_bump` on a reachable account (`OneSleeve`). -/
theorem sleeve_bump_reach (v : state.Vault) (index : U8) (hr : Reachable v) :
    state.Vault.sleeve_bump v index ⦃ r =>
      if index.val < v.sleeve_count.val then
        index.val = 0 ∧ r = .Ok (v.sleeves.val[0]'(by simp)).bump
      else r = .Err .InvalidInstruction ⦄ :=
  sleeve_bump_spec v index (reachable_inv hr).one

theorem cancel_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (signer : Bytes32)
    (hl : Links addr v s) (hc : CounterLinked v s) (hr : Reachable v) :
    proposal.cancel v signer ⦃ r v' => r = .Ok () →
      Vault.Allowed d sig now s (.cancel (addr signer)) ∧
      Links addr v' (Vault.controlAfter now s (.cancel (addr signer))) ∧
      CounterLinked v' (Vault.controlAfter now s (.cancel (addr signer))) ∧ WellFormed v' ⦄ :=
  cancel_refines_model addr d sig now s v signer hl hc (reachable_inv hr).wf (reachable_inv hr).opened.1

theorem approve_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault)
    (hl : Links addr v s) (hr : Reachable v) :
    proposal.check_approve v now ⦃ r => r = .Ok () →
      let p := proposalOf addr v.proposal
      s.slot = .pending p ∧
      (Vault.verify d sig s now.val 2 t (.approve p) → Vault.Allowed d sig now.val s (.approve p t)) ∧
      proposal.approve v now ⦃ v' =>
        Links addr v' (Vault.controlAfter now.val s (.approve p t)) ∧
        v'.action_counter = v.action_counter ⦄ ⦄ :=
  approve_refines_model addr d sig now s t v hl (reachable_inv hr).opened

theorem lock_down_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault)
    (hl : Links addr v s) (hr : Reachable v) :
    lock.check_lock_down v ⦃ r => r = .Ok () →
      lock.lock v ⦃ r' v' => r' = .Ok () →
        (Vault.verify d sig s now 6 t .lock → Vault.Allowed d sig now s (.lock t)) ∧
        Links addr v' (Vault.controlAfter now s (.lock t)) ∧
        v'.action_counter = v.action_counter ⦄ ⦄ :=
  lock_down_refines_model addr d sig now s t v hl (reachable_inv hr).opened.1

theorem sweep_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (index : U8) (bump : U8)
    (wallet sleeve account mint program : Bytes32) (a : sweep.HeldAccount) (rent : Nat) (close : Bool)
    (ps : Array position.Position 8#usize) (dacc : payout.DestinationAccount)
    (dest : Spec.Address) (fee : Vault.TransferFee)
    (hl : Links addr v s) (hc : CounterLinked v s) (hr : Reachable v)
    (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (hsleeve : index.val = 0 → addr sleeve = d.sleeve)
    (h1 : sweep.check_exiting v = ok (.Ok ()))
    (h2 : state.Vault.sleeve_bump v index = ok (.Ok bump))
    (h3 : sweep.check_exit_wallet v wallet = ok (.Ok ())) :
    sweep.take ps a sleeve mint program close ⦃ r _ => ∀ plan, r = .Ok plan →
      (plan.transfer.val ≠ 0 → payout.check_destination_fields dacc wallet mint = ok (.Ok ())) →
      Vault.Allowed d sig now s (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent close dest fee)) ∧
      ∀ sl, SameListing (sl.val[0]'(by simp)) (sleeve0 v) →
          Links addr { v with sleeves := sl, reserve_windows := v.reserve_windows }
              (Vault.controlAfter now s (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent close dest fee))) ∧
            CounterLinked { v with sleeves := sl, reserve_windows := v.reserve_windows }
              (Vault.controlAfter now s (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent close dest fee))) ⦄ :=
  sweep_refines_model addr d sig now s v index bump wallet sleeve account mint program a rent close ps dacc
    dest fee hl hc (reachable_inv hr).one hw hsleeve h1 h2 h3

theorem wrap_sol_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (index : U8) (sleeve wsol : Bytes32) (held : Nat)
    (hl : Links addr v s) (hc : CounterLinked v s) (hr : Reachable v)
    (hsleeve : index.val = 0 → addr sleeve = d.sleeve) (hwsol : addr wsol = d.wrapped) :
    state.Vault.sleeve_bump v index ⦃ r => ∀ bump, r = .Ok bump →
      Vault.Allowed d sig now s (.wrap (addr sleeve) (addr wsol) held) ∧
      Links addr v (Vault.controlAfter now s (.wrap (addr sleeve) (addr wsol) held)) ∧
      CounterLinked v (Vault.controlAfter now s (.wrap (addr sleeve) (addr wsol) held)) ⦄ :=
  wrap_sol_refines_model addr d sig now s v index sleeve wsol held hl hc
    (reachable_inv hr).opened.1 (reachable_inv hr).one hsleeve hwsol

theorem add_token_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (mint : Bytes32)
    (hl : Links addr v s) (hr : Reachable v)
    (hinj : Function.Injective addr) (hzero : addr zeroKey = 0)
    (hw : addr sweep.WSOL_MINT = d.nativeMint) (hsup : d.supportedMint (addr mint) = true)
    (h1 : listing.check_add_token v = ok (.Ok ())) :
    listing.add_token (sleeve0 v) mint ⦃ r sl' => r = .Ok () →
      (Vault.verify d sig s now 13 t (.addMint (addr mint)) →
        Vault.Allowed d sig now s (.enroll (addr mint) t)) ∧
      Links addr { v with sleeves := Array.make 1#usize [sl'] }
        (Vault.controlAfter now s (.enroll (addr mint) t)) ⦄ :=
  add_token_refines_model addr d sig now s t v mint hl (reachable_inv hr).opened (reachable_inv hr).setup
    hinj hzero hw hsup h1

theorem record_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v : state.Vault) (signer : Bytes32) (t : proposal.Terms)
    (hl : Links addr v s) (hr : Reachable v)
    (hinj : Function.Injective addr) (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (h1 : proposal.check_record v signer now = ok (.Ok ()))
    (h2 : proposal.check_terms v now t.sleeve t.to_sleeve t.amount t.approve_by = ok (.Ok ())) :
    proposal.record v now t ⦃ r v' => r = .Ok () →
      let p := proposalOf addr v'.proposal
      p.input = addr t.input_mint ∧ p.output = addr t.output_mint ∧ p.amount = t.amount.val ∧
      p.minOut = t.min_out.val ∧ p.approveBy = t.approve_by.val ∧
      p.inputDecimals = t.input_decimals.val ∧ p.outputDecimals = t.output_decimals.val ∧
      Vault.Allowed d sig now.val s (.record (addr signer) p) ∧
      Links addr v' (Vault.controlAfter now.val s (.record (addr signer) p)) ∧
      v'.action_counter = v.action_counter ⦄ :=
  record_refines_model addr d sig now s v signer t hl (reachable_inv hr).opened (reachable_inv hr).setup
    (reachable_inv hr).one hinj hw h1 h2

theorem begin_swap_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v v1 : state.Vault) (executor ia oa : Bytes32) (ib ob : U64)
    (following : Option (Nat × Vault.SwapAccounts)) (payee : Vault.Payee)
    (hl : Links addr v s) (hc : CounterLinked v s) (hr : Reachable v)
    (h1 : trade.check_begin v executor now = ok (.Ok ()))
    (h2 : trade.charge v now = ok (.Ok (), v1))
    (hnext : following = some (5, ⟨d.vault, addr ia, addr oa⟩))
    (hin : addr ia = Vault.treasury d (addr v.proposal.input_mint))
    (hout : addr oa = Vault.treasury d (addr v.proposal.output_mint))
    (hne : addr ia ≠ addr oa)
    (hib : s.tokens (addr v.proposal.input_mint) (addr ia) = (ib.val : Int))
    (hob : s.tokens (addr v.proposal.output_mint) (addr oa) = (ob.val : Int)) :
    trade.open v1 ia oa ib ob ⦃ v' =>
      Vault.Allowed d sig now.val s
        (.beginSwap (addr executor) (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ following payee) ∧
      Links addr v' (Vault.controlAfter now.val s
        (.beginSwap (addr executor) (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ following payee)) ∧
      CounterLinked v' (Vault.controlAfter now.val s
        (.beginSwap (addr executor) (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ following payee)) ⦄ :=
  begin_swap_refines_model addr d sig now s v v1 executor ia oa ib ob following payee hl hc
    (reachable_inv hr).setup (reachable_inv hr).one h1 h2 hnext hin hout hne hib hob

theorem finish_swap_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (ia oa : Bytes32) (ib ob : U64) (route : Spec.Address) (n : Nat)
    (hl : Links addr v s) (hc : CounterLinked v s) (hr : Reachable v) (hclean : SwapClean d s)
    (h1 : trade.check_finish v ia oa = ok (.Ok ()))
    (hroute : route ≠ addr oa)
    (hib : s.tokens (addr v.proposal.input_mint) (addr ia) = (ib.val : Int))
    (hob : s.tokens (addr v.proposal.output_mint) (addr oa) + n = (ob.val : Int)) :
    trade.finish v ib ob ⦃ r v' => r = .Ok () →
      Vault.Allowed d sig now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n) ∧
      Links addr v' (Vault.controlAfter now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n)) ∧
      CounterLinked v' (Vault.controlAfter now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n)) ⦄ :=
  finish_swap_refines_model addr d sig now s v ia oa ib ob route n hl hc (reachable_inv hr).one hclean
    h1 hroute hib hob

end Proofs
