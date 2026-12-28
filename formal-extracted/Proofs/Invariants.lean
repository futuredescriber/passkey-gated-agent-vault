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
import Proofs.Move
import Proofs.Sales
import Proofs.RemoveToken
import Proofs.DayLimit

/-!
# The account invariants over a run of the program

`wallet_open_refines_model` proves that the account `wallet_open` writes is
`Opened`, `Setup` (one to four sleeves, sleeve 0's reserve wrapped SOL) and
`WellFormed`, has the creator wallet as its only destination, and every
sleeve's listed tokens distinct and neither zero nor its reserve, with a
reserve asset (wrapped SOL or USDC) as its reserve (`SleeveOK`): together
`Inv`. This file proves that every core function that writes the account
keeps `Inv` when it returns `Ok`, and so that `Inv` holds for every account
reachable from a zeroed account by `wallet_open` followed by any sequence of
such steps (`reachable_inv`). The refinements that assumed these invariants
are then restated for reachable accounts (the `*_reach` corollaries).

`Step v v'` lists the writes to the account, as the wrappers in
`programs/vault/src/ix/` make them (checked by reading, not proven):

- the passkey check (`passkey::verify`, outside the extracted code), which
  changes only `action_counter` and a passkey's `proven` byte; here any
  values of the two fields;
- `cancel`, `approve`, `lock`, `begin_exit` (`exit`), `close_to_source`,
  `record`, `charge`, `open`, `finish` and `execute` (`execute_move`), and
  the sale list's `record`, `approve` and `load`, which return the account;
- `take` (`sweep`), which returns sleeve `i`'s positions, stored in sleeve
  `i` (`sleeve_mut(index)` in `ix/exit.rs`);
- `add_token`, which returns sleeve `i` (`sleeve_mut(sleeve)` in
  `ix/settings.rs`);
- `remove_token` and `set_day_limit`, which return the account
  (`ix/settings.rs`).

`sleeve_mut(i)` (`programs/vault/src/state.rs`) refuses an index at or past
the sleeve count, so those steps name a sleeve below the count. Instructions
that only check (`withdraw`, `check_*`, `sleeve_bump`, `sweep_sol`, `sweep_stray`,
`wrap_sol`, `sweep_in`) leave the account as it was, so they are no step. A
step is a successful call: on an error the wrapper returns it and the
transaction is discarded. Only the sale list's
`approve` and `load` require the checks that the wrapper runs before them
(`check_approve`, a pending list; `check_load`, an entry not loaded before).
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- The account invariants the refinements assume, and two more: the
    creator wallet the only destination, and `SleeveOK` for every sleeve. -/
structure Inv (v : state.Vault) : Prop where
  opened : Opened v
  setup : Setup v
  wf : WellFormed v
  dests : destinationsOf v = [v.creator_wallet]
  sleeves : ∀ i, i < v.sleeve_count.val → SleeveOK (sleeveAt v i)

theorem Inv.bound {v : state.Vault} (hi : Inv v) : SleeveBound v := hi.setup.count.2

/-- What a step keeps of a sleeve: its reserve, its mode and `ListedOK`. -/
def Keeps (a b : state.Sleeve) : Prop :=
  b.reserve_mint = a.reserve_mint ∧ b.strict = a.strict ∧ (ListedOK a → ListedOK b)

theorem keeps_refl (a : state.Sleeve) : Keeps a a := ⟨rfl, rfl, id⟩

/-- The fields `Opened`, `Setup` and the destinations read are unchanged,
    and every sleeve slot `Keeps` its reserve, mode and `ListedOK`. -/
structure Frame (v v' : state.Vault) : Prop where
  opened : v'.opened = v.opened
  confirmed : v'.creator_confirmed = v.creator_confirmed
  active : v'.active = v.active
  executor : v'.executor = v.executor
  proposer : v'.proposer = v.proposer
  window : v'.execution_window = v.execution_window
  count : v'.sleeve_count = v.sleeve_count
  sleeves : ∀ i, i < 4 → Keeps (sleeveAt v i) (sleeveAt v' i)
  dests : v'.destinations = v.destinations
  dcount : v'.destination_count = v.destination_count
  creator : v'.creator_wallet = v.creator_wallet

/-- A sleeve with the same listing and reserve keeps `ListedOK`. -/
theorem listedOK_of_same {a b : state.Sleeve} (h : SameListing a b) (hr : a.reserve_mint = b.reserve_mint) :
    ListedOK b → ListedOK a := by
  obtain ⟨ht, hn, -⟩ := h
  unfold ListedOK; rw [ht, hn, hr]; exact id

theorem keeps_of_same {a b : state.Sleeve} (h : SameListing b a) (hr : b.reserve_mint = a.reserve_mint) :
    Keeps a b := ⟨hr, h.2.2, listedOK_of_same h hr⟩

/-- Writing a sleeve that `Keeps` the old one keeps the frame. -/
theorem frame_setSleeve {v : state.Vault} {i : Nat} (hi : i < 4) {sl : state.Sleeve}
    (hk : Keeps (sleeveAt v i) sl) : Frame v (setSleeve v i sl) := by
  refine ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, fun j hj => ?_, rfl, rfl, rfl⟩
  rw [sleeveAt_set v hi hj]
  split
  · rename_i e; subst e; exact hk
  · exact keeps_refl _

/-- A change that keeps those fields and leaves `exiting` and the proposal
    state in range keeps `Inv`. -/
theorem inv_of_frame {v v' : state.Vault} (hi : Inv v) (hf : Frame v v')
    (he : v'.exiting.val ≤ 1) (hs : v'.proposal.state.val ≤ 2) (hl : SalesOK v'.sales) : Inv v' := by
  obtain ⟨⟨o1, o2, o3⟩, ⟨s1, s2, s3, s4, s5⟩, -, hd, hS⟩ := hi
  have hk := hf.sleeves
  obtain ⟨c1, c2⟩ := s5
  refine ⟨⟨?_, ?_, ?_⟩, ⟨?_, ?_, ?_, ?_, ?_⟩, ⟨he, hs, hl⟩, ?_, ?_⟩
  · rw [hf.opened, o1]
  · rw [hf.confirmed, o2]
  · rw [hf.active, o3]
  · rw [(hk 0 (by omega)).1, s1]
  · rw [hf.executor, hf.proposer, s2]
  · intro i hi
    rw [hf.count] at hi
    rw [(hk i (by omega)).2.1]; exact s3 i hi
  · rw [hf.window]; exact s4
  · rw [hf.count]; exact ⟨c1, c2⟩
  · unfold destinationsOf at hd ⊢; rw [hf.dests, hf.dcount, hf.creator]; exact hd
  · intro i hi
    rw [hf.count] at hi
    obtain ⟨hL, hR⟩ := hS i hi
    obtain ⟨k1, -, k3⟩ := hk i (by omega)
    exact ⟨k3 hL, by rw [k1]; exact hR⟩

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
  | sweep (v : state.Vault) (i : Nat) (hi : i < v.sleeve_count.val) (a : sweep.HeldAccount)
      (sleeve mint program : Bytes32) (close : Bool)
      (plan : sweep.Plan) (ps' : Array position.Position 8#usize)
      (h : sweep.take (sleeveAt v i).positions a sleeve mint program close = ok (.Ok plan, ps')) :
      Step v (setSleeve v i { sleeveAt v i with positions := ps' })
  | addToken (v : state.Vault) (i : Nat) (hi : i < v.sleeve_count.val) (mint : Bytes32) (sl' : state.Sleeve)
      (h : listing.add_token (sleeveAt v i) mint = ok (.Ok (), sl')) :
      Step v (setSleeve v i sl')
  | removeToken (v v' : state.Vault) (sleeve : U8) (hi : sleeve.val < v.sleeve_count.val) (mint : Bytes32)
      (h : listing.remove_token v sleeve mint = ok v') : Step v v'
  | setDayLimit (v v' : state.Vault) (now : I64) (mint : Bytes32) (limit : U64) (raise : U8)
      (hc : day_limit.check_set_day_limit v mint limit = ok (.Ok ()))
      (h : day_limit.set_day_limit v now mint limit raise = ok (.Ok (), v')) : Step v v'
  | record (v v' : state.Vault) (now : I64) (t : proposal.Terms)
      (h : proposal.record v now t = ok (.Ok (), v')) : Step v v'
  | charge (v v' : state.Vault) (now : I64)
      (h : trade.charge v now = ok (.Ok (), v')) : Step v v'
  | openSwap (v v' : state.Vault) (ia oa : Bytes32) (ib ob : U64)
      (h : trade.open v ia oa ib ob = ok v') : Step v v'
  | finish (v v' : state.Vault) (ia oa : U64)
      (h : trade.finish v ia oa = ok (.Ok (), v')) : Step v v'
  | move (v v' : state.Vault)
      (h : moves.execute v = ok (.Ok (), v')) : Step v v'
  | recordSales (v v' : state.Vault) (now approve_by : I64) (terms : Array proposal.Terms 8#usize)
      (count : U8) (h : sales.record v now approve_by terms count = ok (.Ok (), v')) : Step v v'
  | approveSales (v v' : state.Vault) (now : I64)
      (hc : sales.check_approve v now = ok (.Ok ()))
      (h : sales.approve v now = ok v') : Step v v'
  | loadSale (v v' : state.Vault) (executor : Bytes32) (now : I64) (index : U8)
      (hc : sales.check_load v executor now index = ok (.Ok ()))
      (h : sales.load v index = ok (.Ok (), v')) : Step v v'

/-- Every step keeps `Inv`. -/
theorem step_inv {v v' : state.Vault} (hs : Step v v') (hi : Inv v) : Inv v' := by
  cases hs with
  | passkey c ps => exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 hi.wf.2.1 hi.wf.2.2
  | cancel _ signer h =>
    have hc := cancel_spec v signer
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc
      exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 (by simp)
        (salesOK_none _)
  | approve _ now h =>
    have hc := approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]
    exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 (by simp) hi.wf.2.2
  | lock _ h =>
    have hc := lock_spec v
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases c1 : v.opened = 0#u8 ∨ v.creator_confirmed = 1#u8
    · simp only [c1, not_true_eq_false, ↓reduceIte] at hc
      obtain ⟨-, rfl⟩ := hc
      exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 (by simp)
        (salesOK_none _)
    · simp [c1] at hc
  | exit _ dest h =>
    have hc := begin_exit_spec v dest
    rw [h, WP.spec_ok] at hc
    subst hc
    exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) (by simp) (by simp)
      (salesOK_none _)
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
      exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) (by simp) (by simp)
        (salesOK_none _)
  | sweep i hix a sleeve mint program close plan ps' h =>
    have := hi.bound; unfold SleeveBound at this
    exact inv_of_frame hi (frame_setSleeve (by omega) ⟨rfl, rfl, id⟩) hi.wf.1 hi.wf.2.1 hi.wf.2.2
  | addToken i hix mint sl' h =>
    have := hi.bound; unfold SleeveBound at this
    have hc := add_token_spec (sleeveAt v i) mint
    rw [h, WP.spec_ok] at hc
    have hk := listedOK_add_token (sleeveAt v i) mint (.Ok ()) sl' hc
    have hfr := add_token_frame (sleeveAt v i) mint (.Ok ()) sl' hc
    exact inv_of_frame hi (frame_setSleeve (by omega) ⟨hk.1, by rw [hfr], hk.2⟩) hi.wf.1 hi.wf.2.1 hi.wf.2.2
  | removeToken _ sleeve hix mint h =>
    have := hi.bound; unfold SleeveBound at this
    have h4 : sleeve.val < 4 := by omega
    have hc := remove_token_spec v sleeve mint h4
    rw [h, WP.spec_ok] at hc
    obtain ⟨sl', rfl, hot, hls⟩ := hc
    have hot' := hot; unfold OnlyTokens at hot'
    have hf := frame_setSleeve (v := dropTrades v sleeve mint) h4 (sl := sl')
      ⟨by rw [hot']; rfl, by rw [hot']; rfl, listedOK_unlist hot hls⟩
    have hwf := dropTrades_wf hi.wf sleeve mint
    exact inv_of_frame hi ⟨hf.opened, hf.confirmed, hf.active, hf.executor, hf.proposer, hf.window, hf.count,
      hf.sleeves, hf.dests, hf.dcount, hf.creator⟩ hwf.1 hwf.2.1 hwf.2.2
  | setDayLimit _ now mint limit raise _ h =>
    have hc := set_day_limit_spec v now mint limit raise
    rw [h, WP.spec_ok] at hc
    obtain ⟨⟨dl, rfl⟩, -⟩ := hc
    exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 hi.wf.2.1 hi.wf.2.2
  | record _ now t h =>
    have hc := record_spec v now t (record_ok_bound h)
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
        refine inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 ?_ (salesOK_none _)
        simp [hst]
    · obtain ⟨hr', -⟩ := hne hr
      exact absurd hr'.symm hr
  | charge _ now h =>
    have hc := charge_spec v now hi.bound
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, ⟨rw, hv'⟩, -⟩ := hc
    subst hv'
    exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 hi.wf.2.1 hi.wf.2.2
  | openSwap _ ia oa ib ob h =>
    have hc := open_spec v ia oa ib ob
    rw [h, WP.spec_ok] at hc
    obtain ⟨sw, rfl, -⟩ := hc
    exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 hi.wf.2.1 hi.wf.2.2
  | finish _ ia oa h =>
    have hc := finish_spec v ia oa hi.bound
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    cases he : FinishError v ia oa with
    | some e => rw [he] at hc; simp at hc
    | none =>
      rw [he] at hc
      obtain ⟨ps', rw', hcl, -⟩ := hc
      obtain ⟨sl, -, -, hsl, rfl⟩ := hcl (by simp)
      exact inv_of_frame hi ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl,
        fun j hj => keeps_of_same (hsl j hj).1 (hsl j hj).2, rfl, rfl, rfl⟩ hi.wf.1 (by simp) hi.wf.2.2
  | move _ h =>
    have hc := execute_spec v hi.bound
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases hok : MoveSleevesOK v
    · rw [itePos hok] at hc
      obtain ⟨-, ps', sl, -, -, -, hsame, rfl⟩ := hc
      exact inv_of_frame hi ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl,
        fun j hj => keeps_of_same (hsame j hj).1 (hsame j hj).2, rfl, rfl, rfl⟩ hi.wf.1 (by simp) hi.wf.2.2
    · rw [iteNeg hok] at hc; simp at hc
  | recordSales _ now ab terms count h =>
    have hc := sales_record_spec v now ab terms count hi.bound
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, hc8, -, -, hR⟩ := hc.2 trivial
    have hsl := salesOK_recorded hR hc8
    rw [hR.frame] at hsl ⊢
    exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 (by simp) hsl
  | approveSales _ now hc1 h =>
    have c1 := sales_check_approve_spec v now
    rw [hc1] at c1; simp only [WP.spec_ok] at c1
    split_ifs at c1 with b1 b2 b3 b4 b5
    have hc := sales_approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]
    exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 hi.wf.2.1
      ⟨by simp, fun _ => hi.wf.2.2.2 (by rw [not_not.mp b4]; decide)⟩
  | loadSale _ executor now index hc1 h =>
    have c1 := check_load_spec v executor now index
    rw [hc1] at c1
    obtain ⟨-, -, -, -, hst, -, -, hic, hi8, hun, -⟩ := (WP.spec_ok _).mp c1 rfl
    have hc := load_spec v index hi8
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    have hL := hc.2 trivial
    have hsl := salesOK_loaded hL hi.wf.2.2 (by rw [hst]; decide) (mem_unusedOf.mpr ⟨hic, hun⟩)
    have hps : v'.proposal.state.val ≤ 2 := by rw [hL.state]; simp
    rw [hL.frame] at hsl hps ⊢
    exact inv_of_frame hi (by constructor <;> first | rfl | exact fun _ _ => keeps_refl _) hi.wf.1 hps hsl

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
               sleeves := (List.range v4.sleeve_count.val).map fun i =>
                 { reserve := addr (sleeveAt v4 i).reserve_mint,
                   expandable := decide ((sleeveAt v4 i).strict = 2#u8),
                   anyToken := decide ((sleeveAt v4 i).strict = 0#u8),
                   starterTokens := (listedOf v4 i).map addr } },
      signer := 0, float := 0, held := 0, vaultRentCharge := 0, ataRentCharge := 0 }
  have hcfg : CfgRead addr v4 o.cfg :=
    ⟨rfl, rfl, rfl, by simp [o, Vault.Config.count],
      fun i hi => by simp [o, Vault.Config.sleeve, hi],
      fun i hi => by simp [o, Vault.Config.sleeve, hi],
      fun i hi => by simp [o, Vault.Config.sleeve, hi]⟩
  obtain ⟨-, -, ho, hs, hwf, hd, hS, -⟩ :=
    wallet_open_refines_model Hi h hh addr
      ⟨0, 0, 0, fun _ => 0, fun _ => 0, 0, 0, 0, {}, 0, 0, 0, fun _ _ => 0, fun _ => false⟩
      (fun _ _ => False) 0 o ⟨0, 0⟩ v0 v1 v2 v4 bump hash wallet agent intake vk sl config ctr p hz h1 h2 hctr h4 rfl hcfg
  exact ⟨ho, hs, hwf, hd, hS⟩

/-- The account a successful `wallet_open` wrote, from a zeroed one (its
    hypotheses as in `wallet_open_refines_model`). -/
inductive OpenedBy : state.Vault → Prop
  | mk {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
      (v0 v1 v2 v4 : state.Vault) (bump : U8) (hash wallet agent intake vk sl : Bytes32)
      (config : Slice U8) (ctr : LeU64) (p : state.Passkey)
      (hz : Zeroed v0)
      (h1 : opening.initialize Hi h v0 bump hash config wallet agent = ok (.Ok (), v1))
      (h2 : opening.check_creator v1 wallet intake vk sl = ok (.Ok (), v2))
      (hctr : u64 ctr = 1)
      (h4 : opening.activate Hi h { v2 with action_counter := ctr } p = ok (.Ok (), v4)) :
      OpenedBy v4

/-- The accounts the program can produce: the one `wallet_open` wrote, then
    any sequence of steps. -/
inductive Reachable : state.Vault → Prop
  | opened {v : state.Vault} (h : OpenedBy v) : Reachable v
  | step {v v' : state.Vault} (hr : Reachable v) (hs : Step v v') : Reachable v'

/-- From a zeroed account, `wallet_open` followed by any sequence of
    successful steps leaves an account that is `Opened`, `Setup` and
    `WellFormed`, with the creator wallet as its only destination and
    every sleeve `SleeveOK` (`Inv`). -/
theorem reachable_inv {v : state.Vault} (hr : Reachable v) : Inv v := by
  induction hr with
  | opened h0 =>
    obtain ⟨Hi, h, hh, v0, v1, v2, _, bump, hash, wallet, agent, intake, vk, sl, config, ctr, p, hz, h1, h2, hctr, h4⟩ := h0
    exact wallet_open_inv Hi h hh v0 v1 v2 _ bump hash wallet agent intake vk sl config ctr p hz h1 h2 hctr h4
  | step _ hs ih => exact step_inv hs ih

/-! ## The refinements on reachable accounts

The refinements that assumed `Opened`, `Setup`, `SleeveBound` or
`WellFormed`, with that hypothesis replaced by `Reachable v`. -/

/-- `Vault::sleeve_bump` on a reachable account (`SleeveBound`). -/
theorem sleeve_bump_reach (v : state.Vault) (index : U8) (hr : Reachable v) :
    state.Vault.sleeve_bump v index ⦃ r =>
      if index.val < v.sleeve_count.val then
        index.val < 4 ∧ r = .Ok (sleeveAt v index.val).bump
      else r = .Err .InvalidInstruction ⦄ :=
  sleeve_bump_spec v index (reachable_inv hr).bound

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
    (hsleeve : addr sleeve = d.sleeveAt index.val)
    (h1 : sweep.check_exiting v = ok (.Ok ()))
    (h2 : state.Vault.sleeve_bump v index = ok (.Ok bump))
    (h3 : sweep.check_exit_wallet v wallet = ok (.Ok ())) :
    sweep.take ps a sleeve mint program close ⦃ r ps' => ∀ plan, r = .Ok plan →
      (plan.transfer.val ≠ 0 → payout.check_destination_fields dacc wallet mint = ok (.Ok ())) →
      Vault.Allowed d sig now s
        (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent (closes mint program close) dest fee
              index.val)) ∧
      index.val < v.sleeve_count.val ∧
        Links addr (setSleeve v index.val { sleeveAt v index.val with positions := ps' })
          (Vault.controlAfter now s
            (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent (closes mint program close) dest fee
              index.val))) ∧
        CounterLinked (setSleeve v index.val { sleeveAt v index.val with positions := ps' })
          (Vault.controlAfter now s
            (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent (closes mint program close) dest fee
              index.val))) ⦄ :=
  sweep_refines_model addr d sig now s v index bump wallet sleeve account mint program a rent close ps dacc
    dest fee hl hc (reachable_inv hr).bound hw hsleeve h1 h2 h3

theorem wrap_sol_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (index : U8) (sleeve wsol : Bytes32) (held : Nat)
    (hl : Links addr v s) (hc : CounterLinked v s) (hr : Reachable v)
    (hsleeve : addr sleeve = d.sleeveAt index.val) (hwsol : addr wsol = d.wrappedAt index.val) :
    state.Vault.sleeve_bump v index ⦃ r => ∀ bump, r = .Ok bump →
      Vault.Allowed d sig now s (.wrap (addr sleeve) (addr wsol) held) ∧
      Links addr v (Vault.controlAfter now s (.wrap (addr sleeve) (addr wsol) held)) ∧
      CounterLinked v (Vault.controlAfter now s (.wrap (addr sleeve) (addr wsol) held)) ⦄ :=
  wrap_sol_refines_model addr d sig now s v index sleeve wsol held hl hc
    (reachable_inv hr).opened.1 (reachable_inv hr).bound hsleeve hwsol

theorem add_token_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (sleeve : U8) (mint : Bytes32)
    (hl : Links addr v s) (hr : Reachable v)
    (hinj : Function.Injective addr) (hzero : addr zeroKey = 0)
    (hsup : d.supportedMint (addr mint) = true)
    (h1 : listing.check_add_token v sleeve = ok (.Ok ())) :
    listing.add_token (sleeveAt v sleeve.val) mint ⦃ r sl' => r = .Ok () →
      (Vault.verify d sig s now 13 t (.addMint (addr mint) sleeve.val) →
        Vault.Allowed d sig now s (.enroll sleeve.val (addr mint) t)) ∧
      Links addr (setSleeve v sleeve.val sl')
        (Vault.controlAfter now s (.enroll sleeve.val (addr mint) t)) ⦄ :=
  add_token_refines_model addr d sig now s t v sleeve mint hl (reachable_inv hr).opened
    (reachable_inv hr).bound hinj hzero hsup h1

theorem remove_token_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (sleeve : U8) (mint : Bytes32)
    (hl : Links addr v s) (hr : Reachable v) (hinj : Function.Injective addr)
    (h1 : listing.check_remove_token v now sleeve mint = ok (.Ok ())) :
    listing.remove_token v sleeve mint ⦃ v' =>
      (Vault.verify d sig s now.val 16 t (.removeMint (addr mint) sleeve.val) →
        Vault.Allowed d sig now.val s (.unlist sleeve.val (addr mint) t)) ∧
      Links addr v' (Vault.controlAfter now.val s (.unlist sleeve.val (addr mint) t)) ∧
      v'.action_counter = v.action_counter ⦄ :=
  remove_token_refines_model addr d sig now s t v sleeve mint hl (reachable_inv hr).opened
    (reachable_inv hr).bound (reachable_inv hr).wf.2.2 (reachable_inv hr).setup.window hinj h1

theorem set_day_limit_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (mint : Bytes32) (limit : U64) (raise : U8)
    (hl : Links addr v s) (hr : Reachable v) (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (hu : addr usdcMint = d.usdcMint)
    (h1 : day_limit.check_set_day_limit v mint limit = ok (.Ok ())) :
    day_limit.set_day_limit v now mint limit raise ⦃ res v' => res = .Ok () →
      (Vault.verify d sig s now.val 17 t (.dayLimit (addr mint) limit.val raise.val) →
        Vault.Allowed d sig now.val s (.setDayLimit (addr mint) limit.val raise.val t)) ∧
      Links addr v' (Vault.controlAfter now.val s (.setDayLimit (addr mint) limit.val raise.val t)) ⦄ :=
  set_day_limit_refines_model addr d sig now s t v mint limit raise hl (reachable_inv hr).opened hw hu h1

theorem record_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v : state.Vault) (signer : Bytes32) (t : proposal.Terms)
    (hl : Links addr v s) (hr : Reachable v)
    (hinj : Function.Injective addr) (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (hu : addr usdcMint = d.usdcMint)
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
    hinj hw hu h1 h2

theorem begin_swap_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v v1 : state.Vault) (executor ia oa : Bytes32) (ib ob : U64)
    (following : Option (Nat × Vault.SwapAccounts)) (payee : Vault.Payee)
    (hl : Links addr v s) (hc : CounterLinked v s) (hr : Reachable v)
    (h1 : trade.check_begin v executor now = ok (.Ok ()))
    (h2 : trade.charge v now = ok (.Ok (), v1))
    (hnext : following = some (5, ⟨d.vault, addr ia, addr oa⟩))
    (hin : addr ia = Vault.holding d v.proposal.sleeve.val (addr v.proposal.input_mint))
    (hout : addr oa = Vault.holding d v.proposal.sleeve.val (addr v.proposal.output_mint))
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
    (reachable_inv hr).setup h1 h2 hnext hin hout hne hib hob

theorem finish_swap_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (ia oa : Bytes32) (ib ob : U64) (route : Spec.Address) (n : Nat)
    (hl : Links addr v s) (hc : CounterLinked v s) (hr : Reachable v) (hclean : SwapClean d s)
    (h1 : trade.check_finish v ia oa = ok (.Ok ()))
    (hroute : route ≠ addr oa) (hsleeves : Vault.RouteOutsideSleeves d (proposalOf addr v.proposal) route)
    (hib : s.tokens (addr v.proposal.input_mint) (addr ia) = (ib.val : Int))
    (hob : s.tokens (addr v.proposal.output_mint) (addr oa) + n = (ob.val : Int)) :
    trade.finish v ib ob ⦃ r v' => r = .Ok () →
      Vault.Allowed d sig now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n) ∧
      Links addr v' (Vault.controlAfter now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n)) ∧
      CounterLinked v' (Vault.controlAfter now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n)) ⦄ :=
  finish_swap_refines_model addr d sig now s v ia oa ib ob route n hl hc (reachable_inv hr).bound hclean
    h1 hroute hsleeves hib hob

theorem execute_move_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v : state.Vault)
    (hl : Links addr v s) (hr : Reachable v)
    (h1 : moves.check_execute v now = ok (.Ok ())) :
    moves.execute v ⦃ r v' => r = .Ok () →
      Vault.Allowed d sig now.val s (.executeMove (proposalOf addr v.proposal)) ∧
      Links addr v' (Vault.controlAfter now.val s (.executeMove (proposalOf addr v.proposal))) ∧
      v'.action_counter = v.action_counter ⦄ :=
  execute_move_refines_model addr d sig now s v hl (reachable_inv hr).setup h1

theorem record_sales_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now approve_by : I64)
    (s : Vault.State) (v : state.Vault) (signer : Bytes32) (terms : Array proposal.Terms 8#usize) (count : U8)
    (hl : Links addr v s) (hr : Reachable v) (hinj : Function.Injective addr)
    (h1 : proposal.check_record v signer now = ok (.Ok ())) :
    sales.record v now approve_by terms count ⦃ r v' => r = .Ok () →
      let ps := (List.range count.val).map (saleOf addr v'.sales)
      (∀ k, k < count.val → EntryIs (entryAt v'.sales k) (termAt terms k)) ∧
      i64 v'.sales.approve_by = approve_by.val ∧
      Vault.Allowed d sig now.val s (.recordSales (addr signer) ps) ∧
      Links addr v' (Vault.controlAfter now.val s (.recordSales (addr signer) ps)) ∧
      v'.action_counter = v.action_counter ⦄ :=
  record_sales_refines_model addr d sig now approve_by s v signer terms count hl (reachable_inv hr).opened
    (reachable_inv hr).setup hinj h1

theorem approve_sales_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault)
    (hl : Links addr v s) (hr : Reachable v) :
    sales.check_approve v now ⦃ r => r = .Ok () →
      let ps := (unusedOf v.sales).map (saleOf addr v.sales)
      s.sales = .pending ps ∧
      (Vault.verify d sig s now.val 15 t (.approveSales ps) →
        Vault.Allowed d sig now.val s (.approveSales ps t)) ∧
      sales.approve v now ⦃ v' =>
        Links addr v' (Vault.controlAfter now.val s (.approveSales ps t)) ∧
        v'.action_counter = v.action_counter ⦄ ⦄ :=
  approve_sales_refines_model addr d sig now s t v hl (reachable_inv hr).opened

theorem load_sale_refines_model_reach
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v : state.Vault) (executor : Bytes32) (index : U8)
    (hl : Links addr v s) (hr : Reachable v)
    (h1 : sales.check_load v executor now index = ok (.Ok ())) :
    sales.load v index ⦃ r v' => r = .Ok () →
      let p := saleOf addr v.sales index.val
      proposalOf addr v'.proposal = p ∧ v'.proposal.state = 2#u8 ∧
      Vault.Allowed d sig now.val s (.loadSale (addr executor) p) ∧
      Links addr v' (Vault.controlAfter now.val s (.loadSale (addr executor) p)) ∧
      v'.action_counter = v.action_counter ⦄ :=
  load_sale_refines_model addr d sig now s v executor index hl (reachable_inv hr).setup (reachable_inv hr).wf.2.2 h1

end Proofs
