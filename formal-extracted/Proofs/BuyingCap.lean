import Proofs.Accounts

/-!
# The 24-hour buying cap over a vault's whole life

`window_24h_cap` (`Proofs/Window.lean`) is about one window and a run of
`trade::spend` calls. This file follows the vault account itself, from the
`wallet_open` that created it through any steps (`Step`), and shows that each
sleeve's window records every buy the sleeve ever made and nothing resets it:
`buys_within_day_cap`.

What a buy costs is `begin_swap`'s input amount, in the sleeve's reserve. The
clock readings of the buys are assumed not to go backwards, as the network's
clock does not.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- One buy: the sleeve, the clock reading, and the amount of the sleeve's
    reserve that `begin_swap` sent. -/
structure Buy where
  sleeve : Nat
  time : I64
  amount : Nat

/-- The life of a vault account, with its buys, newest first. It starts with
    the account a successful `wallet_open` wrote. A buy is a successful
    `charge` of a swap that pays with the sleeve's reserve, at a clock reading
    no earlier than those of the buys before it. Any other step leaves every
    sleeve's buying window as it was; `step_buys_or_keeps_windows` shows that
    this leaves out no step. -/
inductive Life : List Buy → state.Vault → Prop
  | opened {v : state.Vault} (h : OpenedBy v) : Life [] v
  | buy {buys : List Buy} {v v' : state.Vault} (prev : Life buys v) (now : I64)
      (clock : ∀ b ∈ buys, b.time.val ≤ now.val)
      (pays : v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint)
      (h : trade.charge v now = ok (.Ok (), v')) :
      Life (⟨v.proposal.sleeve.val, now, (core.num.U64.from_le_bytes v.proposal.amount).val⟩ :: buys) v'
  | other {buys : List Buy} {v v' : state.Vault} (prev : Life buys v) (h : Step v v')
      (keeps : ∀ i, i < 4 → (sleeveAt v' i).window = (sleeveAt v i).window) : Life buys v'

/-- A life passes only through reachable accounts. -/
theorem life_reachable {buys : List Buy} {v : state.Vault} (hl : Life buys v) : Reachable v := by
  induction hl with
  | opened h => exact .opened h
  | buy _ now _ _ h ih => exact .step ih (.charge _ _ now h)
  | other _ h _ ih => exact .step ih h

/-- What sleeve `i` paid for its buys at clock readings from `t0` to 24 hours
    after it, both included. -/
def boughtWithinDay (buys : List Buy) (i : Nat) (t0 : Int) : Nat :=
  ((buys.filter fun b => b.sleeve = i ∧ t0 ≤ b.time.val ∧ b.time.val ≤ t0 + 86400).map Buy.amount).sum

/-- Sleeve `i`'s buys, as `WindowTrace` lists them. -/
private def historyOf (buys : List Buy) (i : Nat) : List (I64 × Nat) :=
  (buys.filter fun b => b.sleeve = i).map fun b => (b.time, b.amount)

/-- A successful `charge` keeps every sleeve's caps, and what it does to
    their buying windows: a buy puts the amount through `trade::spend` on its
    own sleeve's window, under that sleeve's 24-hour cap, and leaves the
    others; a sell leaves them all. -/
theorem charge_windows {v v' : state.Vault} {now : I64} (hb : SleeveBound v)
    (h : trade.charge v now = ok (.Ok (), v')) :
    (∀ i, i < 4 → (sleeveAt v' i).day_cap = (sleeveAt v i).day_cap) ∧
      v.proposal.sleeve.val < v.sleeve_count.val ∧
      if v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint then
        (∀ i, i < 4 → i ≠ v.proposal.sleeve.val → (sleeveAt v' i).window = (sleeveAt v i).window) ∧
        trade.spend (sleeveAt v v.proposal.sleeve.val).window now
          (core.num.U64.from_le_bytes v.proposal.amount)
          (core.num.U64.from_le_bytes (sleeveAt v v.proposal.sleeve.val).day_cap) =
            ok (.Ok (), (sleeveAt v' v.proposal.sleeve.val).window)
      else ∀ i, i < 4 → (sleeveAt v' i).window = (sleeveAt v i).window := by
  have hc := charge_spec v now hb
  rw [h, WP.spec_ok] at hc
  simp only [WP.uncurry'_pair] at hc
  obtain ⟨hres, -, hok⟩ := hc
  obtain ⟨hoth, hown⟩ := hok trivial
  have hlt : v.proposal.sleeve.val < v.sleeve_count.val := by
    by_contra hn
    simp [ChargeResult, Nat.le_of_not_lt hn] at hres
  by_cases hbuy : v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint
  · rw [itePos hbuy] at hown ⊢
    obtain ⟨w, ri, hri, w2, hsp, hset, -⟩ := hown
    have hfit : Fits (sleeveAt v v.proposal.sleeve.val).window now
        (core.num.U64.from_le_bytes v.proposal.amount)
        (core.num.U64.from_le_bytes (sleeveAt v v.proposal.sleeve.val).day_cap) := by
      by_contra hn
      simp only [ChargeResult, Nat.not_le.mpr hlt, ↓reduceIte, hbuy, hn, not_false_eq_true] at hres
      split_ifs at hres
    refine ⟨fun i hi => ?_, hlt, fun i hi hne => by rw [hoth i hi hne], ?_⟩
    · by_cases e : i = v.proposal.sleeve.val
      · subst e; rw [hset]
      · rw [hoth i hi e]
    · rw [hset]; exact spend_of_spent hfit hsp
  · rw [iteNeg hbuy] at hown ⊢
    obtain ⟨c, w, -, -, hset, -⟩ := hown
    refine ⟨fun i hi => ?_, hlt, fun i hi => ?_⟩ <;>
    · by_cases e : i = v.proposal.sleeve.val
      · subst e; rw [hset]
      · rw [hoth i hi e]

/-- No step changes a sleeve's 24-hour cap, and every step is a buy or
    leaves every sleeve's buying window as it was. So the two kinds of step
    in `Life` are all the steps there are, and only buys need clock readings
    in order. -/
theorem step_buys_or_keeps_windows {v v' : state.Vault} (hs : Step v v') (hi : Inv v) :
    (∀ i, i < 4 → (sleeveAt v' i).day_cap = (sleeveAt v i).day_cap) ∧
      ((∀ i, i < 4 → (sleeveAt v' i).window = (sleeveAt v i).window) ∨
        ∃ now, v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint ∧
          trade.charge v now = ok (.Ok (), v')) := by
  -- a step that leaves the sleeves as they were, or changes only fields of
  -- them that are not the cap or the window
  have same : ∀ {a : state.Vault}, a.sleeves = v.sleeves →
      (∀ i, i < 4 → (sleeveAt a i).day_cap = (sleeveAt v i).day_cap) ∧
        ((∀ i, i < 4 → (sleeveAt a i).window = (sleeveAt v i).window) ∨
          ∃ now, v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint ∧
            trade.charge v now = ok (.Ok (), a)) := by
    intro a ha
    have he : ∀ i, sleeveAt a i = sleeveAt v i := fun i => by simp only [sleeveAt, ha]
    exact ⟨fun i _ => by rw [he], .inl fun i _ => by rw [he]⟩
  have parts : ∀ {a : state.Vault}, (∀ i, i < 4 → (sleeveAt a i).day_cap = (sleeveAt v i).day_cap ∧
        (sleeveAt a i).window = (sleeveAt v i).window) →
      (∀ i, i < 4 → (sleeveAt a i).day_cap = (sleeveAt v i).day_cap) ∧
        ((∀ i, i < 4 → (sleeveAt a i).window = (sleeveAt v i).window) ∨
          ∃ now, v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint ∧
            trade.charge v now = ok (.Ok (), a)) :=
    fun h => ⟨fun i hi => (h i hi).1, .inl fun i hi => (h i hi).2⟩
  have hb := hi.bound
  cases hs with
  | passkey c ps => exact same rfl
  | cancel _ signer h =>
    have hc := cancel_spec v signer
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc; exact same rfl
  | approve _ now h =>
    have hc := approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]; exact same rfl
  | lock _ h =>
    have hc := lock_spec v
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases c1 : v.opened = 0#u8 ∨ v.creator_confirmed = 1#u8
    · simp only [c1, not_true_eq_false, ↓reduceIte] at hc
      obtain ⟨-, rfl⟩ := hc; exact same rfl
    · simp [c1] at hc
  | exit _ dest h =>
    have hc := begin_exit_spec v dest
    rw [h, WP.spec_ok] at hc
    subst hc; exact same rfl
  | close _ authority h =>
    have hc := close_to_source_spec v authority
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2 c3 c4
    · simp at hc
    · simp at hc
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc; exact same rfl
  | sweep i hix a sleeve mint program close plan ps' h =>
    unfold SleeveBound at hb
    refine parts fun j hj => ?_
    rw [sleeveAt_set v (by omega) hj]
    split
    · rename_i e; subst e; exact ⟨rfl, rfl⟩
    · exact ⟨rfl, rfl⟩
  | addToken i hix mint sl' h =>
    unfold SleeveBound at hb
    have hc := add_token_spec (sleeveAt v i) mint
    rw [h, WP.spec_ok] at hc
    have hfr := add_token_frame (sleeveAt v i) mint (.Ok ()) sl' hc
    refine parts fun j hj => ?_
    rw [sleeveAt_set v (by omega) hj]
    split
    · rename_i e; subst e; rw [hfr]; exact ⟨rfl, rfl⟩
    · exact ⟨rfl, rfl⟩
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
        obtain ⟨hv', -⟩ := hrec
        rw [hv']; exact same rfl
    · obtain ⟨hr', -⟩ := hne hr
      exact absurd hr'.symm hr
  | charge _ now h =>
    obtain ⟨hcap, -, hw⟩ := charge_windows hb h
    refine ⟨hcap, ?_⟩
    by_cases hbuy : v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint
    · exact .inr ⟨now, hbuy, h⟩
    · rw [iteNeg hbuy] at hw; exact .inl hw
  | openSwap _ ia oa ib ob h =>
    have hc := open_spec v ia oa ib ob
    rw [h, WP.spec_ok] at hc
    obtain ⟨sw, rfl, -⟩ := hc
    exact same rfl
  | finish _ ia oa h =>
    have hc := finish_spec v ia oa hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    cases he : FinishError v ia oa with
    | some e => rw [he] at hc; simp at hc
    | none =>
      rw [he] at hc
      obtain ⟨ps', -, hcl⟩ := hc
      obtain ⟨sl, hI, hoth, -, rfl⟩ := hcl (by simp)
      refine parts fun j hj => ?_
      by_cases e : j = v.proposal.sleeve.val
      · subst e
        exact ⟨(congrArg state.Sleeve.day_cap hI :), (congrArg state.Sleeve.window hI :)⟩
      · exact ⟨congrArg state.Sleeve.day_cap (hoth j hj e), congrArg state.Sleeve.window (hoth j hj e)⟩
  | move _ h =>
    have hc := execute_spec v hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases hok : MoveSleevesOK v
    · rw [itePos hok] at hc
      obtain ⟨-, ps', sl, -, hI, hoth, -, rfl⟩ := hc
      refine parts fun j hj => ?_
      by_cases e : j = v.proposal.sleeve.val
      · subst e
        exact ⟨(congrArg state.Sleeve.day_cap hI :), (congrArg state.Sleeve.window hI :)⟩
      · exact ⟨congrArg state.Sleeve.day_cap (hoth j hj e), congrArg state.Sleeve.window (hoth j hj e)⟩
    · rw [iteNeg hok] at hc; simp at hc
  | recordSales _ now ab terms count h =>
    have hc := sales_record_spec v now ab terms count hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, -, -, -, hR⟩ := hc.2 trivial
    rw [hR.frame]; exact same rfl
  | approveSales _ now _ h =>
    have hc := sales_approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]; exact same rfl
  | loadSale _ executor now index hc1 h =>
    have c1 := check_load_spec v executor now index
    rw [hc1] at c1
    obtain ⟨-, -, -, -, -, -, -, -, hi8, -⟩ := (WP.spec_ok _).mp c1 rfl
    have hc := load_spec v index hi8
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    rw [(hc.2 trivial).frame]; exact same rfl

/-- No step changes the number of sleeves. -/
theorem step_count {v v' : state.Vault} (hs : Step v v') (hi : Inv v) :
    v'.sleeve_count.val = v.sleeve_count.val := by
  have h := step_seeds hs hi
  simp only [seedsOf, Prod.mk.injEq] at h
  rw [h.2.2.1]

/-- `wallet_open` leaves every sleeve an empty buying window. -/
theorem opened_windows {v : state.Vault} (h : OpenedBy v) :
    ∀ i, i < v.sleeve_count.val → NewWindow (sleeveAt v i).window := by
  obtain ⟨Hi, h, hh, v0, v1, v2, _, bump, hash, wallet, agent, intake, vk, sl, config, ctr, p, hz, h1, h2,
    -, h4⟩ := h
  have hi := initialize_spec Hi h hh v0 bump hash config wallet agent (by rw [hz.sleeves]; rfl)
  rw [h1, WP.spec_ok] at hi
  simp only [WP.uncurry'_pair] at hi
  obtain ⟨r1, hca, hr1⟩ := hi
  cases r1 with
  | Err e => simp at hr1
  | Ok u =>
  have hca := hca rfl
  simp only at hr1
  have hs3 : v1.has_recovery = 1#u8 := by
    by_cases hs : ShapeOK v1
    · exact hs.2.2.1
    · simp [hs] at hr1
  obtain ⟨net, pr, ex, rc, hrc, sd, rd, ew, u1, uc, ds, dc, sls, sc, hv1⟩ := hca.frame
  have hpk : v1.passkey_count = 0#u8 := by rw [hv1]; simp [headerOf, hz.passkeys]
  have hc := check_creator_spec v1 wallet intake vk sl
  rw [h2, WP.spec_ok] at hc
  simp only [WP.uncurry'_pair] at hc
  split_ifs at hc with hw
  · simp at hc
  obtain ⟨-, rfl⟩ := hc
  obtain ⟨k, hk⟩ := hh.commit p
  obtain ⟨b, hb⟩ := hh.passkey { p with proven := 1#u8 }
  have ha := activate_spec Hi h
    { { v1 with opened := 1#u8, creator_wallet := wallet } with action_counter := ctr } p k b hk hb
    (by simpa using hca.unproven) (by simpa using hpk) (by simpa using hca.noDestination) (by simpa using hs3)
  rw [h4, WP.spec_ok] at ha
  simp only [WP.uncurry'_pair] at ha
  split_ifs at ha
  obtain ⟨-, rfl⟩ := ha
  exact hca.windows

/-- Every sleeve's buying window is a `WindowTrace` of that sleeve's buys,
    under the sleeve's cap, and its hour is 0 or that of some buy. -/
private theorem life_windows {buys : List Buy} {v : state.Vault} (hl : Life buys v) :
    ∀ i, i < v.sleeve_count.val →
      WindowTrace (core.num.U64.from_le_bytes (sleeveAt v i).day_cap) (historyOf buys i) (sleeveAt v i).window ∧
        (u64 (sleeveAt v i).window.hour = 0 ∨
          ∃ b ∈ buys, u64 (sleeveAt v i).window.hour = hourOf b.time) := by
  induction hl with
  | opened h =>
    intro i hi
    obtain ⟨hf, hh⟩ := opened_windows h i hi
    exact ⟨.init _ hf, .inl hh⟩
  | @buy buys v v' prev now clock pays h ih =>
    have hb := (reachable_inv (life_reachable prev)).bound
    have hcount := step_count (.charge _ _ now h) (reachable_inv (life_reachable prev))
    obtain ⟨hcap, hlt, hw⟩ := charge_windows hb h
    rw [itePos pays] at hw
    obtain ⟨hoth, hown⟩ := hw
    unfold SleeveBound at hb
    intro i hi
    rw [hcount] at hi
    obtain ⟨htr, hhour⟩ := ih i hi
    have hmono : u64 (sleeveAt v i).window.hour ≤ hourOf now := by
      rcases hhour with h0 | ⟨b, hbm, hbh⟩
      · omega
      · have := clock b hbm
        rw [hbh]; unfold hourOf; omega
    by_cases e : i = v.proposal.sleeve.val
    · subst e
      rw [hcap _ (by omega)]
      refine ⟨?_, .inr ⟨_, List.mem_cons_self .., ?_⟩⟩
      · have := WindowTrace.spend htr now _ hmono hown
        simpa [historyOf] using this
      · have hsp := spend_spec (sleeveAt v v.proposal.sleeve.val).window now
          (core.num.U64.from_le_bytes v.proposal.amount)
          (core.num.U64.from_le_bytes (sleeveAt v v.proposal.sleeve.val).day_cap)
        rw [hown, WP.spec_ok] at hsp
        obtain ⟨w1, hroll, -, hh, -⟩ := hsp.2.2.1 rfl
        rw [hh]; exact rollOf_hour hmono hroll
    · rw [hcap i (by omega), hoth i (by omega) e]
      refine ⟨?_, hhour.imp id fun ⟨b, hbm, hbh⟩ => ⟨b, List.mem_cons_of_mem _ hbm, hbh⟩⟩
      have : historyOf (⟨v.proposal.sleeve.val, now, (core.num.U64.from_le_bytes v.proposal.amount).val⟩ :: buys) i =
          historyOf buys i := by simp [historyOf, Ne.symm e]
      rw [this]; exact htr
  | @other buys v v' prev h keeps ih =>
    have hinv := reachable_inv (life_reachable prev)
    have hb := hinv.bound
    unfold SleeveBound at hb
    intro i hi
    rw [step_count h hinv] at hi
    rw [keeps i (by omega), (step_buys_or_keeps_windows h hinv).1 i (by omega)]
    exact ih i hi

private theorem boughtWithinDay_eq (buys : List Buy) (i : Nat) (t0 : Int) :
    boughtWithinDay buys i t0 =
      (((historyOf buys i).filter fun e => t0 ≤ e.1.val ∧ e.1.val ≤ t0 + 86400).map Prod.snd).sum := by
  unfold boughtWithinDay historyOf
  rw [List.filter_map, List.filter_filter, List.map_map]
  congr 2
  apply List.filter_congr
  intro b _
  simp [Bool.and_comm]

/-- **The 24-hour buying cap, over a vault's whole life.** Take a vault from
    its opening through any steps, with the clock readings of its buys never
    going backwards. In any 24 hours, whenever they start, the buys of sleeve
    `i` together paid at most that sleeve's 24-hour cap. The cap is the one
    set at opening (`step_buys_or_keeps_windows`: no step changes it), and
    nothing the owner or the agent does in between resets the count. -/
theorem buys_within_day_cap {buys : List Buy} {v : state.Vault} (hl : Life buys v)
    (i : Nat) (hi : i < v.sleeve_count.val) (t0 : Int) :
    boughtWithinDay buys i t0 ≤ u64 (sleeveAt v i).day_cap := by
  rw [boughtWithinDay_eq]; exact window_24h_cap (life_windows hl i hi).1 t0

end Proofs
