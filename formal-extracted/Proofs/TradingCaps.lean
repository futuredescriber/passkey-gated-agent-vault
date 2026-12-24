import Proofs.Accounts

/-!
# The 24-hour trading limits over a vault's whole life

`window_24h_cap` (`Proofs/Window.lean`) is about one window and a run of
`trade::spend` calls. This file follows the vault account itself, from the
`wallet_open` that created it through any steps (`Step`), and shows that every
trade it ever made was counted in its windows and that nothing resets them:

* `buys_within_day_cap`: a sleeve's buys, under its 24-hour cap;
* `sells_within_day_cap`: a sleeve's sells, under the larger of that cap and
  eight times its per-trade cap;
* `caps_never_change`: those two caps stay as the opening set them;
* `reserve_buys_within_ceiling`: the buys of all sleeves that pay with the
  same reserve asset, under the program's own ceiling for it.

A trade is counted when `begin_swap` starts it (`trade::charge`). The clock
readings of the trades are assumed not to go backwards, as the network's
clock does not.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- One trade: its sleeve, that sleeve's reserve asset, whether it sells, the
    clock reading, and the amount counted against the limits. For a buy that
    is the reserve paid; for a sell, the cost on record for the units sold. -/
structure Trade where
  sleeve : Nat
  reserve : Bytes32
  sells : Bool
  time : I64
  amount : Nat

/-- `t` describes the approved swap that `charge` counts in `v`. It is a buy
    if the swap pays with the sleeve's reserve, of the approved amount.
    Otherwise it is a sell, of the cost `check_sell` computes: the units'
    share, rounded up, of the cost recorded for the sleeve's position in it. -/
def TradeOf (v : state.Vault) (t : Trade) : Prop :=
  t.sleeve = v.proposal.sleeve.val ∧ t.reserve = (sleeveAt v v.proposal.sleeve.val).reserve_mint ∧
    if v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint then
      t.sells = false ∧ t.amount = u64 v.proposal.amount
    else t.sells = true ∧ ∃ c, SellResult (sleeveAt v v.proposal.sleeve.val).positions
        (core.num.U64.from_le_bytes (sleeveAt v v.proposal.sleeve.val).per_trade_cap) v.proposal.input_mint
        (core.num.U64.from_le_bytes v.proposal.amount) (.Ok c) ∧ t.amount = c.val

/-- The life of a vault account, with its trades, newest first. It starts with
    the account a successful `wallet_open` wrote. A trade is a successful
    `charge`, at a clock reading no earlier than those of the trades before
    it. Any other step must not be one that `charge` could have made, so no
    trade goes uncounted. -/
inductive Life : List Trade → state.Vault → Prop
  | opened {v : state.Vault} (h : OpenedBy v) : Life [] v
  | trade {trades : List Trade} {v v' : state.Vault} (prev : Life trades v) (t : Trade) (what : TradeOf v t)
      (clock : ∀ b ∈ trades, b.time.val ≤ t.time.val)
      (h : trade.charge v t.time = ok (.Ok (), v')) : Life (t :: trades) v'
  | other {trades : List Trade} {v v' : state.Vault} (prev : Life trades v) (h : Step v v')
      (quiet : ∀ now, trade.charge v now ≠ ok (.Ok (), v')) : Life trades v'

/-- A life passes only through reachable accounts. -/
theorem life_reachable {trades : List Trade} {v : state.Vault} (hl : Life trades v) : Reachable v := by
  induction hl with
  | opened h => exact .opened h
  | trade _ t _ _ h ih => exact .step ih (.charge _ _ t.time h)
  | other _ h _ ih => exact .step ih h

/-- The amounts of the trades that `p` picks, at clock readings from `t0` to
    24 hours after it, both included, added up. -/
def countedWithinDay (trades : List Trade) (p : Trade → Bool) (t0 : Int) : Nat :=
  ((trades.filter fun t => p t ∧ t0 ≤ t.time.val ∧ t.time.val ≤ t0 + 86400).map Trade.amount).sum

/-- Sleeve `i`'s buys. -/
def buysOf (i : Nat) (t : Trade) : Bool := t.sleeve = i ∧ t.sells = false
/-- Sleeve `i`'s sells. -/
def sellsOf (i : Nat) (t : Trade) : Bool := t.sleeve = i ∧ t.sells = true
/-- The buys that any sleeve paid with the asset `mint`. -/
def buysWith (mint : Bytes32) (t : Trade) : Bool := t.reserve = mint ∧ t.sells = false

/-- A sleeve's 24-hour limit on sells (`trade::sell_cap`): its 24-hour cap,
    or eight sells at its per-trade cap if that is more. -/
def sellLimit (sl : state.Sleeve) : Nat := max (u64 sl.day_cap) (u64 sl.per_trade_cap * 8)

/-! ## One window and the trades it counts -/

/-- Window `w` counts the trades that `p` picks, under `cap`, and its hour is
    0 or that of some trade. -/
private def Tracks (cap : U64) (trades : List Trade) (p : Trade → Bool) (w : spend_window.Window) : Prop :=
  WindowTrace cap ((trades.filter p).map fun t => (t.time, t.amount)) w ∧
    (u64 w.hour = 0 ∨ ∃ t ∈ trades, u64 w.hour = hourOf t.time)

private theorem Tracks.new {cap : U64} {p : Trade → Bool} {w : spend_window.Window} (h : NewWindow w) :
    Tracks cap [] p w := ⟨.init _ h.1, .inl h.2⟩

private theorem Tracks.skip {cap : U64} {trades : List Trade} {p : Trade → Bool} {w : spend_window.Window}
    (h : Tracks cap trades p w) {t : Trade} (hp : p t = false) : Tracks cap (t :: trades) p w := by
  refine ⟨?_, h.2.imp id fun ⟨b, hb, e⟩ => ⟨b, List.mem_cons_of_mem _ hb, e⟩⟩
  rw [List.filter_cons_of_neg (by simp [hp])]; exact h.1

private theorem Tracks.spend {cap : U64} {trades : List Trade} {p : Trade → Bool} {w w' : spend_window.Window}
    (h : Tracks cap trades p w) {t : Trade} {a : U64} (hp : p t = true) (ha : t.amount = a.val)
    (clock : ∀ b ∈ trades, b.time.val ≤ t.time.val) (hok : trade.spend w t.time a cap = ok (.Ok (), w')) :
    Tracks cap (t :: trades) p w' := by
  have hmono : u64 w.hour ≤ hourOf t.time := by
    rcases h.2 with h0 | ⟨b, hbm, hbh⟩
    · omega
    · have := clock b hbm
      rw [hbh]; unfold hourOf; omega
  refine ⟨?_, .inr ⟨t, List.mem_cons_self .., ?_⟩⟩
  · rw [List.filter_cons_of_pos hp, List.map_cons, ha]
    exact .spend h.1 _ _ hmono hok
  · have hsp := spend_spec w t.time a cap
    rw [hok, WP.spec_ok] at hsp
    obtain ⟨w1, hroll, -, hh, -⟩ := hsp.2.2.1 rfl
    rw [hh]; exact rollOf_hour hmono hroll

private theorem Tracks.within {cap : U64} {trades : List Trade} {p : Trade → Bool} {w : spend_window.Window}
    (h : Tracks cap trades p w) (t0 : Int) : countedWithinDay trades p t0 ≤ cap.val := by
  refine Nat.le_trans (Nat.le_of_eq ?_) (window_24h_cap h.1 t0)
  unfold countedWithinDay
  rw [List.filter_map, List.filter_filter, List.map_map]
  congr 2
  apply List.filter_congr
  intro b _
  simp [Bool.and_comm]

/-! ## What the steps do to the windows and the caps -/

/-- Two sleeves with the same caps and windows. -/
def SameCaps (a b : state.Sleeve) : Prop :=
  a.day_cap = b.day_cap ∧ a.per_trade_cap = b.per_trade_cap ∧ a.window = b.window ∧ a.sell_window = b.sell_window

private theorem sameCaps_of_eq {a b c : state.Sleeve} (h : a = b) (hc : SameCaps b c) : SameCaps a c := h ▸ hc

/-- No step but a successful `charge` changes any window, and none of those
    steps changes a sleeve's caps (`charge_counts`: nor does `charge`). -/
theorem quiet_step_keeps_windows {v v' : state.Vault} (hs : Step v v') (hi : Inv v)
    (quiet : ∀ now, trade.charge v now ≠ ok (.Ok (), v')) :
    (∀ i, i < 4 → SameCaps (sleeveAt v' i) (sleeveAt v i)) ∧ v'.reserve_windows = v.reserve_windows := by
  have same : ∀ {a : state.Vault}, a.sleeves = v.sleeves → a.reserve_windows = v.reserve_windows →
      (∀ i, i < 4 → SameCaps (sleeveAt a i) (sleeveAt v i)) ∧ a.reserve_windows = v.reserve_windows := by
    intro a ha hr
    exact ⟨fun i _ => sameCaps_of_eq (by simp only [sleeveAt, ha]) ⟨rfl, rfl, rfl, rfl⟩, hr⟩
  have hb := hi.bound
  cases hs with
  | passkey c ps => exact same rfl rfl
  | cancel _ signer h =>
    have hc := cancel_spec v signer
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc; exact same rfl rfl
  | approve _ now h =>
    have hc := approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]; exact same rfl rfl
  | lock _ h =>
    have hc := lock_spec v
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases c1 : v.opened = 0#u8 ∨ v.creator_confirmed = 1#u8
    · simp only [c1, not_true_eq_false, ↓reduceIte] at hc
      obtain ⟨-, rfl⟩ := hc; exact same rfl rfl
    · simp [c1] at hc
  | exit _ dest h =>
    have hc := begin_exit_spec v dest
    rw [h, WP.spec_ok] at hc
    subst hc; exact same rfl rfl
  | close _ authority h =>
    have hc := close_to_source_spec v authority
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2 c3 c4
    · simp at hc
    · simp at hc
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc; exact same rfl rfl
  | sweep i hix a sleeve mint program close plan ps' h =>
    unfold SleeveBound at hb
    refine ⟨fun j hj => ?_, rfl⟩
    rw [sleeveAt_set v (by omega) hj]
    split
    · rename_i e; subst e; exact ⟨rfl, rfl, rfl, rfl⟩
    · exact ⟨rfl, rfl, rfl, rfl⟩
  | addToken i hix mint sl' h =>
    unfold SleeveBound at hb
    have hc := add_token_spec (sleeveAt v i) mint
    rw [h, WP.spec_ok] at hc
    have hfr := add_token_frame (sleeveAt v i) mint (.Ok ()) sl' hc
    refine ⟨fun j hj => ?_, rfl⟩
    rw [sleeveAt_set v (by omega) hj]
    split
    · rename_i e; subst e; rw [hfr]; exact ⟨rfl, rfl, rfl, rfl⟩
    · exact ⟨rfl, rfl, rfl, rfl⟩
  | removeToken _ sleeve hix mint h =>
    unfold SleeveBound at hb
    have hc := remove_token_spec v sleeve mint (by omega)
    rw [h, WP.spec_ok] at hc
    obtain ⟨sl', rfl, hot, -⟩ := hc
    unfold OnlyTokens at hot
    refine ⟨fun j hj => ?_, rfl⟩
    rw [sleeveAt_set (dropTrades v sleeve mint) (by omega) hj]
    split
    · rename_i e; subst e; rw [hot]; exact ⟨rfl, rfl, rfl, rfl⟩
    · exact ⟨rfl, rfl, rfl, rfl⟩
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
        rw [hv']; exact same rfl rfl
    · obtain ⟨hr', -⟩ := hne hr
      exact absurd hr'.symm hr
  | charge _ now h => exact absurd h (quiet now)
  | openSwap _ ia oa ib ob h =>
    have hc := open_spec v ia oa ib ob
    rw [h, WP.spec_ok] at hc
    obtain ⟨sw, rfl, -⟩ := hc
    exact same rfl rfl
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
      refine ⟨fun j hj => ?_, rfl⟩
      by_cases e : j = v.proposal.sleeve.val
      · subst e
        exact sameCaps_of_eq hI ⟨rfl, rfl, rfl, rfl⟩
      · exact sameCaps_of_eq (hoth j hj e) ⟨rfl, rfl, rfl, rfl⟩
  | move _ h =>
    have hc := execute_spec v hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases hok : MoveSleevesOK v
    · rw [itePos hok] at hc
      obtain ⟨-, ps', sl, -, hI, hoth, -, rfl⟩ := hc
      refine ⟨fun j hj => ?_, rfl⟩
      by_cases e : j = v.proposal.sleeve.val
      · subst e
        exact sameCaps_of_eq hI ⟨rfl, rfl, rfl, rfl⟩
      · exact sameCaps_of_eq (hoth j hj e) ⟨rfl, rfl, rfl, rfl⟩
    · rw [iteNeg hok] at hc; simp at hc
  | recordSales _ now ab terms count h =>
    have hc := sales_record_spec v now ab terms count hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, -, -, -, hR⟩ := hc.2 trivial
    rw [hR.frame]; exact same rfl rfl
  | approveSales _ now _ h =>
    have hc := sales_approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]; exact same rfl rfl
  | loadSale _ executor now index hc1 h =>
    have c1 := check_load_spec v executor now index
    rw [hc1] at c1
    obtain ⟨-, -, -, -, -, -, -, -, hi8, -⟩ := (WP.spec_ok _).mp c1 rfl
    have hc := load_spec v index hi8
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    rw [(hc.2 trivial).frame]; exact same rfl rfl

/-- The two reserve assets are different. -/
theorem ceiling_inj {q r : Fin 2} (h : (ceiling q).mint = (ceiling r).mint) : q = r := by
  have differ : (ceiling 0).mint ≠ (ceiling 1).mint := fun h => by
    have h0 := congrArg (fun a : Bytes32 => (a.val.map UScalar.val).head?) h
    simp [ceiling, trade.CEILINGS, sweep.WSOL_MINT, Array.make] at h0
  match q, r with
  | 0, 0 | 1, 1 => rfl
  | 0, 1 => exact absurd h differ
  | 1, 0 => exact absurd h.symm differ

private theorem sellResult_unique {ps : Array position.Position 8#usize} {cap : U64} {mint : Bytes32} {units c c' : U64}
    (h : SellResult ps cap mint units (.Ok c)) (h' : SellResult ps cap mint units (.Ok c')) : c = c' := by
  unfold SellResult at h h'
  rcases h with ⟨h, -⟩ | ⟨j, hj, hold, first, -, ⟨-, h⟩ | ⟨-, a, ha, hv⟩⟩
  · simp at h
  · simp at h
  rcases h' with ⟨h, -⟩ | ⟨j', hj', hold', first', -, ⟨-, h⟩ | ⟨-, a', ha', hv'⟩⟩
  · simp at h
  · simp at h
  have e : j = j' := by
    rcases Nat.lt_trichotomy j j' with l | l | l
    · exact absurd hold (first' j l)
    · exact l
    · exact absurd hold' (first j' l)
  subst e
  simp only [core.result.Result.Ok.injEq] at hv hv'
  rw [hv, hv']
  exact UScalar.eq_of_val_eq (ha.trans ha'.symm)

/-- What a successful `charge` counts, and where. It keeps every sleeve's caps.
    A buy puts its amount through `trade::spend` on its sleeve's buying window,
    under the 24-hour cap, and on its reserve asset's window, under the
    ceiling. A sell puts its cost through `trade::spend` on its sleeve's sell
    window, under `sellLimit`. No other window changes. -/
theorem charge_counts {v v' : state.Vault} {t : Trade} (hb : SleeveBound v) (what : TradeOf v t)
    (h : trade.charge v t.time = ok (.Ok (), v')) :
    t.sleeve < v.sleeve_count.val ∧
    (∀ i, i < 4 → (sleeveAt v' i).day_cap = (sleeveAt v i).day_cap ∧
      (sleeveAt v' i).per_trade_cap = (sleeveAt v i).per_trade_cap) ∧
    (∀ i, i < 4 → i ≠ t.sleeve → sleeveAt v' i = sleeveAt v i) ∧
    ∃ a : U64, t.amount = a.val ∧
      if t.sells = false then
        trade.spend (sleeveAt v t.sleeve).window t.time a
            (core.num.U64.from_le_bytes (sleeveAt v t.sleeve).day_cap) =
          ok (.Ok (), (sleeveAt v' t.sleeve).window) ∧
        (sleeveAt v' t.sleeve).sell_window = (sleeveAt v t.sleeve).sell_window ∧
        ∃ r : Fin 2, (ceiling r).mint = t.reserve ∧
          trade.spend (reserveWindow v r) t.time a (ceiling r).max_day_total =
            ok (.Ok (), reserveWindow v' r) ∧
          ∀ q : Fin 2, q ≠ r → reserveWindow v' q = reserveWindow v q
      else
        (sleeveAt v' t.sleeve).window = (sleeveAt v t.sleeve).window ∧
        v'.reserve_windows = v.reserve_windows ∧
        ∃ most : U64, most.val = sellLimit (sleeveAt v t.sleeve) ∧
          trade.spend (sleeveAt v t.sleeve).sell_window t.time a most =
            ok (.Ok (), (sleeveAt v' t.sleeve).sell_window) := by
  have hc := charge_spec v t.time hb
  rw [h, WP.spec_ok] at hc
  simp only [WP.uncurry'_pair] at hc
  obtain ⟨hres, -, hok⟩ := hc
  obtain ⟨hoth, hown⟩ := hok trivial
  have hlt : v.proposal.sleeve.val < v.sleeve_count.val := by
    by_contra hn
    simp [ChargeResult, Nat.le_of_not_lt hn] at hres
  obtain ⟨hsl, hrv, hkind⟩ := what
  rw [hsl, hrv]
  by_cases hbuy : v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint
  · rw [ite_eq_left hbuy] at hown hkind
    obtain ⟨w, ri, hri, w2, hsp, hset, hmint, hsp2, hrw⟩ := hown
    have hfit : Fits (sleeveAt v v.proposal.sleeve.val).window t.time
          (core.num.U64.from_le_bytes v.proposal.amount)
          (core.num.U64.from_le_bytes (sleeveAt v v.proposal.sleeve.val).day_cap) ∧
        Fits (reserveWindow v ⟨ri.val, hri⟩) t.time (core.num.U64.from_le_bytes v.proposal.amount)
          (ceiling ⟨ri.val, hri⟩).max_day_total := by
      simp only [ChargeResult, Nat.not_le.mpr hlt, ↓reduceIte, hbuy] at hres
      split_ifs at hres with _ _ f1 m0 f2 m1 f2
      · refine ⟨f1, ?_⟩
        have e : (⟨ri.val, hri⟩ : Fin 2) = 0 := ceiling_inj (hmint.trans m0.symm)
        rw [e]; exact f2
      · refine ⟨f1, ?_⟩
        have e : (⟨ri.val, hri⟩ : Fin 2) = 1 := ceiling_inj (hmint.trans m1.symm)
        rw [e]; exact f2
    refine ⟨hlt, fun i hi => ?_, hoth, core.num.U64.from_le_bytes v.proposal.amount, hkind.2, ?_⟩
    · by_cases e : i = v.proposal.sleeve.val
      · subst e; rw [hset]; exact ⟨rfl, rfl⟩
      · rw [hoth i hi e]; exact ⟨rfl, rfl⟩
    · rw [ite_eq_left hkind.1, hset]
      refine ⟨spend_of_spent hfit.1 hsp, rfl, ⟨ri.val, hri⟩, hmint, ?_, fun q hq => ?_⟩
      · rw [show reserveWindow v' ⟨ri.val, hri⟩ = w2 by simp [reserveWindow, hrw]]
        exact spend_of_spent hfit.2 hsp2
      · have hne : ri.val ≠ q.val := fun e => hq (Fin.ext e.symm)
        simp [reserveWindow, hrw, hne]
  · rw [ite_eq_right hbuy] at hown hkind
    obtain ⟨c, w, hsell, hsp, hset, hrw⟩ := hown
    obtain ⟨hs, c', hsell', hamt⟩ := hkind
    have hcc : c' = c := sellResult_unique hsell' hsell
    subst hcc
    simp only [ChargeResult, Nat.not_le.mpr hlt, ↓reduceIte, hbuy] at hres
    obtain ⟨r0, hr0, hres⟩ := hres
    cases r0 with
    | Err e => simp at hres
    | Ok c2 =>
    have hcc : c2 = c' := sellResult_unique hr0 hsell
    subst hcc
    obtain ⟨rc, hrc, hres⟩ := hres
    cases rc with
    | Err e => simp at hres
    | Ok most =>
    have hfit : Fits (sleeveAt v v.proposal.sleeve.val).sell_window t.time c2 most := by
      by_contra hn; simp [hn] at hres
    have hmost : most.val = sellLimit (sleeveAt v v.proposal.sleeve.val) := by
      unfold SellCapResult at hrc
      split at hrc
      · simp at hrc
      · obtain ⟨m, hm, hv⟩ := hrc
        simp only [core.result.Result.Ok.injEq] at hm
        rw [hm]; exact hv
    refine ⟨hlt, fun i hi => ?_, hoth, c2, hamt, ?_⟩
    · by_cases e : i = v.proposal.sleeve.val
      · subst e; rw [hset]; exact ⟨rfl, rfl⟩
      · rw [hoth i hi e]; exact ⟨rfl, rfl⟩
    · rw [ite_eq_right (by simp [hs]), hset]
      exact ⟨rfl, hrw, most, hmost, spend_of_spent hfit hsp⟩

/-- **A vault's limits are fixed at its opening.** No step changes a sleeve's
    24-hour cap or its per-trade cap. -/
theorem caps_never_change {v v' : state.Vault} (hr : Reachable v) (hs : Step v v')
    (i : Nat) (hi : i < v.sleeve_count.val) :
    (sleeveAt v' i).day_cap = (sleeveAt v i).day_cap ∧
      (sleeveAt v' i).per_trade_cap = (sleeveAt v i).per_trade_cap := by
  have hinv := reachable_inv hr
  have hb := hinv.bound
  have hb4 := hb
  unfold SleeveBound at hb4
  by_cases quiet : ∀ now, trade.charge v now ≠ ok (.Ok (), v')
  · obtain ⟨h1, h2, -⟩ := (quiet_step_keeps_windows hs hinv quiet).1 i (by omega)
    exact ⟨h1, h2⟩
  · push Not at quiet
    obtain ⟨now, h⟩ := quiet
    have hc := charge_spec v now hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨hoth, hown⟩ := hc.2.2 trivial
    by_cases e : i = v.proposal.sleeve.val
    · subst e
      split at hown
      · obtain ⟨_, _, _, _, _, hset, _⟩ := hown; rw [hset]; exact ⟨rfl, rfl⟩
      · obtain ⟨_, _, _, _, hset, _⟩ := hown; rw [hset]; exact ⟨rfl, rfl⟩
    · rw [hoth i (by omega) e]; exact ⟨rfl, rfl⟩

/-- No step changes the number of sleeves. -/
theorem step_count {v v' : state.Vault} (hs : Step v v') (hi : Inv v) :
    v'.sleeve_count.val = v.sleeve_count.val := by
  have h := step_seeds hs hi
  simp only [seedsOf, Prod.mk.injEq] at h
  rw [h.2.2.1]

/-- `wallet_open` leaves every window empty. -/
theorem opened_windows {v : state.Vault} (h : OpenedBy v) :
    (∀ i, i < v.sleeve_count.val → NewWindow (sleeveAt v i).window ∧ NewWindow (sleeveAt v i).sell_window) ∧
      ∀ r, NewWindow (reserveWindow v r) := by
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
  refine ⟨fun i hi => ?_, fun r => ?_⟩
  · obtain ⟨hw, hs⟩ := hca.windows i hi
    exact ⟨hw, (congrArg NewWindow hs).mpr (hz.sells i (Nat.lt_of_lt_of_le hi hca.count.2))⟩
  have hr := hz.reserves r
  have e : v1.reserve_windows = v0.reserve_windows := by rw [hv1]; rfl
  simpa only [reserveWindow, e] using hr

/-! ## The limits -/

/-- Every window counts its trades, under its limit. For a sell limit too
    large for 64 bits, `charge` refuses every sell. -/
private structure Counted (trades : List Trade) (v : state.Vault) : Prop where
  buys : ∀ i, i < v.sleeve_count.val →
    Tracks (core.num.U64.from_le_bytes (sleeveAt v i).day_cap) trades (buysOf i) (sleeveAt v i).window
  sells : ∀ i, i < v.sleeve_count.val → ∀ cap : U64, cap.val = sellLimit (sleeveAt v i) →
    Tracks cap trades (sellsOf i) (sleeveAt v i).sell_window
  noSells : ∀ i, i < v.sleeve_count.val → 2^64 ≤ sellLimit (sleeveAt v i) → ∀ t ∈ trades, sellsOf i t = false
  reserves : ∀ r, Tracks (ceiling r).max_day_total trades (buysWith (ceiling r).mint) (reserveWindow v r)

private theorem life_counted {trades : List Trade} {v : state.Vault} (hl : Life trades v) : Counted trades v := by
  induction hl with
  | opened h =>
    obtain ⟨hs, hr⟩ := opened_windows h
    exact ⟨fun i hi => .new (hs i hi).1, fun i hi _ _ => .new (hs i hi).2, fun _ _ _ _ ht => by simp at ht,
      fun r => .new (hr r)⟩
  | @trade trades v v' prev t what clock h ih =>
    have hinv := reachable_inv (life_reachable prev)
    have hb := hinv.bound
    have hcount := step_count (.charge _ _ t.time h) hinv
    obtain ⟨hlt, hcaps, hoth, a, ha, hown⟩ := charge_counts hb what h
    unfold SleeveBound at hb
    have hlim : ∀ i, i < 4 → sellLimit (sleeveAt v' i) = sellLimit (sleeveAt v i) := fun i hi => by
      unfold sellLimit; rw [(hcaps i hi).1, (hcaps i hi).2]
    cases hs : t.sells with
    | false =>
      rw [ite_eq_left hs] at hown
      obtain ⟨hbuy, hsell, r, hr, hrsp, hrne⟩ := hown
      have hno : ∀ i, sellsOf i t = false := fun i => by simp [sellsOf, hs]
      refine ⟨fun i hi => ?_, fun i hi cap hcap => ?_, fun i hi hbig b hbm => ?_, fun q => ?_⟩
      · rw [hcount] at hi
        rw [(hcaps i (by omega)).1]
        by_cases e : i = t.sleeve
        · subst e; exact (ih.buys _ hi).spend (by simp [buysOf, hs]) ha clock hbuy
        · rw [hoth i (by omega) e]; exact (ih.buys i hi).skip (by simp [buysOf, Ne.symm e])
      · rw [hcount] at hi
        rw [hlim i (by omega)] at hcap
        have := (ih.sells i hi cap hcap).skip (hno i)
        by_cases e : i = t.sleeve
        · subst e; rw [hsell]; exact this
        · rw [hoth i (by omega) e]; exact this
      · rw [hcount] at hi
        rw [hlim i (by omega)] at hbig
        rcases List.mem_cons.1 hbm with rfl | hbm
        · exact hno i
        · exact ih.noSells i hi hbig b hbm
      · by_cases e : q = r
        · subst e; exact (ih.reserves q).spend (by simp [buysWith, hs, hr]) ha clock hrsp
        · rw [hrne q e]
          refine (ih.reserves q).skip ?_
          have : t.reserve ≠ (ceiling q).mint := fun h => e (ceiling_inj (h.symm.trans hr.symm))
          simp [buysWith, this]
    | true =>
      rw [ite_eq_right (by simp [hs])] at hown
      obtain ⟨hbuy, hrw, most, hmost, hsp⟩ := hown
      have hno : ∀ i, buysOf i t = false := fun i => by simp [buysOf, hs]
      refine ⟨fun i hi => ?_, fun i hi cap hcap => ?_, fun i hi hbig b hbm => ?_, fun q => ?_⟩
      · rw [hcount] at hi
        rw [(hcaps i (by omega)).1]
        have := (ih.buys i hi).skip (hno i)
        by_cases e : i = t.sleeve
        · subst e; rw [hbuy]; exact this
        · rw [hoth i (by omega) e]; exact this
      · rw [hcount] at hi
        rw [hlim i (by omega)] at hcap
        by_cases e : i = t.sleeve
        · subst e
          have hcm : cap = most := UScalar.eq_of_val_eq (hcap.trans hmost.symm)
          subst hcm
          exact (ih.sells _ hi _ hcap).spend (by simp [sellsOf, hs]) ha clock hsp
        · rw [hoth i (by omega) e]; exact (ih.sells i hi cap hcap).skip (by simp [sellsOf, Ne.symm e])
      · rw [hcount] at hi
        rw [hlim i (by omega)] at hbig
        rcases List.mem_cons.1 hbm with rfl | hbm
        · by_cases e : i = b.sleeve
          · subst e
            have : most.val < 2^64 := most.hBounds
            omega
          · simp [sellsOf, Ne.symm e]
        · exact ih.noSells i hi hbig b hbm
      · have e : reserveWindow v' q = reserveWindow v q := by simp only [reserveWindow, hrw]
        rw [e]; exact (ih.reserves q).skip (by simp [buysWith, hs])
  | @other trades v v' prev h quiet ih =>
    have hinv := reachable_inv (life_reachable prev)
    have hb := hinv.bound
    unfold SleeveBound at hb
    have hcount := step_count h hinv
    obtain ⟨hsame, hrw⟩ := quiet_step_keeps_windows h hinv quiet
    have hlim : ∀ i, i < 4 → sellLimit (sleeveAt v' i) = sellLimit (sleeveAt v i) := fun i hi => by
      unfold sellLimit; rw [(hsame i hi).1, (hsame i hi).2.1]
    refine ⟨fun i hi => ?_, fun i hi cap hcap => ?_, fun i hi hbig => ?_, fun q => ?_⟩
    · rw [hcount] at hi
      rw [(hsame i (by omega)).1, (hsame i (by omega)).2.2.1]; exact ih.buys i hi
    · rw [hcount] at hi
      rw [hlim i (by omega)] at hcap
      rw [(hsame i (by omega)).2.2.2]; exact ih.sells i hi cap hcap
    · rw [hcount] at hi
      rw [hlim i (by omega)] at hbig
      exact ih.noSells i hi hbig
    · have e : reserveWindow v' q = reserveWindow v q := by simp only [reserveWindow, hrw]
      rw [e]; exact ih.reserves q

/-- **The 24-hour buying cap, over a vault's whole life.** Take a vault from
    its opening through any steps, with the clock readings of its trades never
    going backwards. In any 24 hours, whenever they start, the buys of sleeve
    `i` together paid at most that sleeve's 24-hour cap. The cap is the one
    set at opening (`caps_never_change`), and nothing the owner or the agent does resets the count. -/
theorem buys_within_day_cap {trades : List Trade} {v : state.Vault} (hl : Life trades v)
    (i : Nat) (hi : i < v.sleeve_count.val) (t0 : Int) :
    countedWithinDay trades (buysOf i) t0 ≤ u64 (sleeveAt v i).day_cap :=
  ((life_counted hl).buys i hi).within t0

/-- **The 24-hour selling limit, over a vault's whole life.** As
    `buys_within_day_cap`, for sleeve `i`'s sells: in any 24 hours, the cost
    the account has on record for the units sold adds up to at most
    `sellLimit`, the larger of the sleeve's 24-hour cap and eight times its
    per-trade cap. It does not bound what the sells bring in. -/
theorem sells_within_day_cap {trades : List Trade} {v : state.Vault} (hl : Life trades v)
    (i : Nat) (hi : i < v.sleeve_count.val) (t0 : Int) :
    countedWithinDay trades (sellsOf i) t0 ≤ sellLimit (sleeveAt v i) := by
  by_cases hbig : 2^64 ≤ sellLimit (sleeveAt v i)
  · have hno := (life_counted hl).noSells i hi hbig
    have : (trades.filter fun t => sellsOf i t ∧ t0 ≤ t.time.val ∧ t.time.val ≤ t0 + 86400) = [] := by
      apply List.filter_eq_nil_iff.2
      intro t ht; simp [hno t ht]
    unfold countedWithinDay
    rw [this]; simp
  · obtain ⟨cap, hcap⟩ : ∃ cap : U64, cap.val = sellLimit (sleeveAt v i) :=
      ⟨UScalar.ofNatCore (sellLimit (sleeveAt v i)) (Nat.lt_of_not_le hbig), UScalar.ofNatCore_val_eq _⟩
    rw [← hcap]
    exact ((life_counted hl).sells i hi cap hcap).within t0

/-- **The program's own ceiling, over a vault's whole life.** As
    `buys_within_day_cap`, for all sleeves together: in any 24 hours, the buys
    paid with reserve asset `r` (USDC or wrapped SOL) add up to at most the
    ceiling written in the program (`trade::CEILINGS`), whatever the sleeves'
    own caps are. -/
theorem reserve_buys_within_ceiling {trades : List Trade} {v : state.Vault} (hl : Life trades v)
    (r : Fin 2) (t0 : Int) :
    countedWithinDay trades (buysWith (ceiling r).mint) t0 ≤ (ceiling r).max_day_total.val :=
  ((life_counted hl).reserves r).within t0

end Proofs
