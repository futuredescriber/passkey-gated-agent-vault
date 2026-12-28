import Proofs.Accounts

/-!
# The daily limits over a vault's whole life

`window_net_24h` (`Proofs/Window.lean`) is about one window. This file follows
the vault account itself, from the `wallet_open` that created it through any
steps (`Step`), and shows that every trade it ever made was counted, that
nothing resets the count, and what can happen to the limits:

* `net_buys_within_limit`: in any 24 hours, the buys of all sleeves that pay
  with one reserve asset, less what sales brought back in that asset, stay
  within the highest daily limit applied to a buy in those 24 hours;
* `net_buys_within_maximum`: so they stay within the maximum the opening set;
* `limit_within_maximum` and `maximum_never_changes`: no limit in force ever
  passes that maximum, and no step changes it;
* `raise_waits_a_day`: a step that makes a limit higher at some later moment is a
  `set_day_limit` signed as a raise at least 24 hours before that moment.

A buy is counted when `begin_swap` starts it (`trade::charge`), a sale when
`finish_swap` closes it (`trade::finish`). The clock readings of the trades
are assumed not to go backwards, as the network's clock does not. The rules
give `finish` no clock, so a sale's time here is any reading that keeps that
order; the program runs it in the transaction of its `begin_swap`.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- The step from `v` to `v'` makes the trade `t`. If the approved swap pays
    with its sleeve's reserve asset it is a buy: a successful `charge`, of the
    approved amount, under the daily limit in force at that moment. Otherwise
    it is a sale: a successful `finish`, bringing back what the output account
    gained. -/
def Trades (v : state.Vault) (t : Trade) (v' : state.Vault) : Prop :=
  t.reserve = (sleeveAt v v.proposal.sleeve.val).reserve_mint ∧
    if v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint then
      t.sells = false ∧ t.amount = u64 v.proposal.amount ∧
        (∀ r, reserveMint r = t.reserve → t.limit = limitAt (dayLimit v r) t.time.val) ∧
        trade.charge v t.time = ok (.Ok (), v')
    else t.sells = true ∧ ∃ inputAfter outputAfter : U64,
      t.amount = outputAfter.val - u64 v.swap.output_before ∧
        trade.finish v inputAfter outputAfter = ok (.Ok (), v')

/-- The life of a vault account, with its trades, newest first. It starts with
    the account a successful `wallet_open` wrote. The clock reading of a trade
    is no earlier than those of the trades before it. Any other step must not
    be one that makes a trade, so no trade goes uncounted. -/
inductive Life : List Trade → state.Vault → Prop
  | opened {v : state.Vault} (h : OpenedBy v) : Life [] v
  | trade {trades : List Trade} {v v' : state.Vault} (prev : Life trades v) (t : Trade)
      (clock : ∀ b ∈ trades, b.time.val ≤ t.time.val) (h : Trades v t v') : Life (t :: trades) v'
  | other {trades : List Trade} {v v' : state.Vault} (prev : Life trades v) (h : Step v v')
      (quiet : ∀ t, ¬ Trades v t v') : Life trades v'

theorem Trades.step {v v' : state.Vault} {t : Trade} (h : Trades v t v') : Step v v' := by
  obtain ⟨-, h⟩ := h
  split at h
  · exact .charge _ _ t.time h.2.2.2
  · obtain ⟨-, ia, oa, -, h⟩ := h; exact .finish _ _ ia oa h

/-- A life passes only through reachable accounts. -/
theorem life_reachable {trades : List Trade} {v : state.Vault} (hl : Life trades v) : Reachable v := by
  induction hl with
  | opened h => exact .opened h
  | trade _ t _ h ih => exact .step ih h.step
  | other _ h _ ih => exact .step ih h

/-- The trades that pay with the reserve asset `mint` or bring it back. -/
def tradesIn (mint : Bytes32) (trades : List Trade) : List Trade :=
  trades.filter fun t => t.reserve = mint

/-! ## What the steps do to the windows and the limits -/

/-- Only `set_day_limit` changes a daily limit, and only a trade changes a
    window. -/
theorem step_keeps {v v' : state.Vault} (hs : Step v v') (hi : Inv v) :
    (v'.day_limits = v.day_limits ∨ ∃ now mint limit raise, day_limit.check_set_day_limit v mint limit = ok (.Ok ()) ∧
      day_limit.set_day_limit v now mint limit raise = ok (.Ok (), v')) ∧
    ((∀ t, ¬ Trades v t v') → v'.reserve_windows = v.reserve_windows) := by
  have hb := hi.bound
  cases hs with
  | passkey c ps => exact ⟨.inl rfl, fun _ => rfl⟩
  | cancel _ signer h =>
    have hc := cancel_spec v signer
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc; exact ⟨.inl rfl, fun _ => rfl⟩
  | approve _ now h =>
    have hc := approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]; exact ⟨.inl rfl, fun _ => rfl⟩
  | lock _ h =>
    have hc := lock_spec v
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases c1 : v.opened = 0#u8 ∨ v.creator_confirmed = 1#u8
    · simp only [c1, not_true_eq_false, ↓reduceIte] at hc
      obtain ⟨-, rfl⟩ := hc; exact ⟨.inl rfl, fun _ => rfl⟩
    · simp [c1] at hc
  | exit _ dest h =>
    have hc := begin_exit_spec v dest
    rw [h, WP.spec_ok] at hc
    subst hc; exact ⟨.inl rfl, fun _ => rfl⟩
  | close _ authority h =>
    have hc := close_to_source_spec v authority
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2 c3 c4
    · simp at hc
    · simp at hc
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc; exact ⟨.inl rfl, fun _ => rfl⟩
  | sweep => exact ⟨.inl rfl, fun _ => rfl⟩
  | addToken => exact ⟨.inl rfl, fun _ => rfl⟩
  | removeToken _ sleeve hix mint h =>
    unfold SleeveBound at hb
    have hc := remove_token_spec v sleeve mint (by omega)
    rw [h, WP.spec_ok] at hc
    obtain ⟨sl', rfl, -⟩ := hc
    exact ⟨.inl rfl, fun _ => rfl⟩
  | setDayLimit _ now mint limit raise hc h =>
    have hs := set_day_limit_spec v now mint limit raise
    rw [h, WP.spec_ok] at hs
    obtain ⟨⟨dl, rfl⟩, -⟩ := hs
    exact ⟨.inr ⟨now, mint, limit, raise, hc, h⟩, fun _ => rfl⟩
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
        rw [hv']; exact ⟨.inl rfl, fun _ => rfl⟩
    · obtain ⟨hr', -⟩ := hne hr
      exact absurd hr'.symm hr
  | charge _ now h =>
    have hc := charge_spec v now hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, ⟨rw, hv⟩, hok⟩ := hc
    refine ⟨.inl (by rw [hv]), fun quiet => ?_⟩
    by_cases hbuy : v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint
    · obtain ⟨q, limit, -, hq, hlim, -⟩ := by simpa only [hbuy, ↓reduceIte] using hok trivial
      refine absurd ⟨rfl, ?_⟩ (quiet ⟨(sleeveAt v v.proposal.sleeve.val).reserve_mint, false, now,
        u64 v.proposal.amount, limitAt (dayLimit v q) now.val⟩)
      rw [itePos hbuy]
      exact ⟨rfl, rfl, fun r hr => by rw [reserveMint_inj (hr.trans hq.symm)], h⟩
    · have hv := hok trivial
      rw [iteNeg hbuy] at hv; rw [hv]
  | openSwap _ ia oa ib ob h =>
    have hc := open_spec v ia oa ib ob
    rw [h, WP.spec_ok] at hc
    obtain ⟨sw, rfl, -⟩ := hc
    exact ⟨.inl rfl, fun _ => rfl⟩
  | finish _ ia oa h =>
    have hc := finish_spec v ia oa hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    cases he : FinishError v ia oa with
    | some e => rw [he] at hc; simp at hc
    | none =>
      rw [he] at hc
      obtain ⟨ps', rw', hcl, hok⟩ := hc
      obtain ⟨sl, -, -, -, rfl⟩ := hcl (by simp)
      refine ⟨.inl rfl, fun quiet => ?_⟩
      by_cases hbuy : v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint
      · rw [itePos hbuy] at hok; exact hok.2
      · refine absurd ⟨rfl, ?_⟩ (quiet ⟨(sleeveAt v v.proposal.sleeve.val).reserve_mint, true, 0#i64,
          oa.val - u64 v.swap.output_before, 0⟩)
        rw [iteNeg hbuy]
        exact ⟨rfl, ia, oa, rfl, h⟩
  | move _ h =>
    have hc := execute_spec v hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases hok : MoveSleevesOK v
    · rw [itePos hok] at hc
      obtain ⟨-, ps', sl, -, -, -, -, rfl⟩ := hc
      exact ⟨.inl rfl, fun _ => rfl⟩
    · rw [iteNeg hok] at hc; simp at hc
  | recordSales _ now ab terms count h =>
    have hc := sales_record_spec v now ab terms count hb
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, -, -, -, hR⟩ := hc.2 trivial
    rw [hR.frame]; exact ⟨.inl rfl, fun _ => rfl⟩
  | approveSales _ now _ h =>
    have hc := sales_approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]; exact ⟨.inl rfl, fun _ => rfl⟩
  | loadSale _ executor now index hc1 h =>
    have c1 := check_load_spec v executor now index
    rw [hc1] at c1
    obtain ⟨-, -, -, -, -, -, -, -, hi8, -⟩ := (WP.spec_ok _).mp c1 rfl
    have hc := load_spec v index hi8
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    rw [(hc.2 trivial).frame]; exact ⟨.inl rfl, fun _ => rfl⟩

/-- Every daily limit, the one in force and a raise still waiting, is
    `LimitOK`: within its maximum. -/
def LimitsOK (v : state.Vault) : Prop := ∀ r, LimitOK (dayLimit v r)

/-- `wallet_open` leaves every window empty and every limit within its
    maximum. -/
private theorem opened_limits {v : state.Vault} (h : OpenedBy v) :
    (∀ r, NewWindow (reserveWindow v r)) ∧ LimitsOK v := by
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
  obtain ⟨net, pr, ex, rc, hrc, rd, ew, u1, uc, ds, dc, dl, sls, sc, hv1⟩ := hca.frame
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
  refine ⟨fun r => ?_, fun r => ?_⟩
  · have hr := hz.reserves r
    have e : v1.reserve_windows = v0.reserve_windows := by rw [hv1]; rfl
    simpa only [reserveWindow, e] using hr
  · obtain ⟨hle, hraise, hat⟩ := hca.limits r
    obtain ⟨z1, z2⟩ := hz.raises r
    have hraise' : u64 (dayLimit v1 r).raise = 0 := by rw [hraise]; exact z2
    have hat' : i64 (dayLimit v1 r).raise_at = 0 := by rw [hat]; exact z1
    exact ⟨hle, by show u64 (dayLimit v1 r).raise ≤ _; omega, fun h => by
      have h : 0 < i64 (dayLimit v1 r).raise_at := h
      omega⟩

private theorem limits_ok {v : state.Vault} (hr : Reachable v) : LimitsOK v := by
  induction hr with
  | opened h => exact (opened_limits h).2
  | @step v v' hr hs ih =>
    rcases (step_keeps hs (reachable_inv hr)).1 with e | ⟨now, mint, limit, raise, h1, h2⟩
    · intro r; simpa only [dayLimit, e] using ih r
    · obtain ⟨r, -, hle, -, hm, hw, hoth⟩ := set_day_limit_ok h1 h2
      intro q
      by_cases e : q = r
      · subst e
        have hold := (ih q).le now.val
        split at hw
        · obtain ⟨h1, h2, h3⟩ := hw
          exact ⟨by rw [h1, hm]; exact hold, by rw [h2, hm]; exact hle, fun _ => by rw [h1, h2]; omega⟩
        · obtain ⟨h1, h2, h3⟩ := hw
          exact ⟨by rw [h1, hm]; exact hle, by rw [h2]; exact Nat.zero_le _, fun h => by omega⟩
      · rw [hoth q e]; exact ih q

/-- **No limit passes its maximum.** In every account the program can produce,
    the daily limit in force at any moment, now or later, is within the
    asset's maximum. -/
theorem limit_within_maximum {v : state.Vault} (hr : Reachable v) (r : Fin 2) (at_ : Int) :
    limitAt (dayLimit v r) at_ ≤ u64 (dayLimit v r).maximum :=
  (limits_ok hr r).le at_

/-- **A maximum is fixed at the opening.** No step changes one. -/
theorem maximum_never_changes {v v' : state.Vault} (hr : Reachable v) (hs : Step v v') (r : Fin 2) :
    (dayLimit v' r).maximum = (dayLimit v r).maximum := by
  rcases (step_keeps hs (reachable_inv hr)).1 with e | ⟨now, mint, limit, raise, h1, h2⟩
  · simp only [dayLimit, e]
  · obtain ⟨q, -, -, -, hm, -, hoth⟩ := set_day_limit_ok h1 h2
    by_cases e : r = q
    · subst e; exact hm
    · rw [hoth r e]

/-- **A raise waits 24 hours, and was signed as one.** If a step leaves a
    daily limit higher at some moment than it was going to be, the step is a
    `set_day_limit` of that asset, and either that moment is at least 24 hours
    after its clock reading and the signed `raise` is 1, or that moment is
    already past. -/
theorem raise_waits_a_day {v v' : state.Vault} (hr : Reachable v) (hs : Step v v') (r : Fin 2) (at_ : Int)
    (higher : limitAt (dayLimit v r) at_ < limitAt (dayLimit v' r) at_) :
    ∃ now limit raise, day_limit.check_set_day_limit v (reserveMint r) limit = ok (.Ok ()) ∧
      day_limit.set_day_limit v now (reserveMint r) limit raise = ok (.Ok (), v') ∧
      (now.val + 86400 ≤ at_ ∧ raise = 1#u8 ∨ at_ < now.val) := by
  rcases (step_keeps hs (reachable_inv hr)).1 with e | ⟨now, mint, limit, raise, h1, h2⟩
  · simp only [dayLimit, e] at higher; omega
  · obtain ⟨q, hq, -, hd, -, hw, hoth⟩ := set_day_limit_ok h1 h2
    by_cases e : r = q
    · subst e
      refine ⟨now, limit, raise, hq ▸ h1, hq ▸ h2, ?_⟩
      rcases Int.lt_or_le at_ now.val with past | hge
      · exact .inr past
      -- in the 24 hours after the step, the old limit in force never fell
      have grow := (limits_ok hr r).mono hge
      split at hw
      · rename_i up
        obtain ⟨hc, -, ha⟩ := hw
        rw [itePos up] at hd
        refine .inl ⟨?_, by scalar_tac⟩
        by_contra hn
        have : limitAt (dayLimit v' r) at_ = limitAt (dayLimit v r) now.val := by
          rw [← hc]; unfold limitAt; rw [ha, iteNeg (by omega)]
        omega
      · obtain ⟨hc, -, ha⟩ := hw
        have : limitAt (dayLimit v' r) at_ = limit.val := by
          rw [← hc]; unfold limitAt; rw [ha, iteNeg (by omega)]
        omega
    · rw [hoth r e] at higher; omega

/-! ## The limits over a life -/

/-- Each reserve asset's window has counted every trade in that asset. -/
private theorem life_counted {trades : List Trade} {v : state.Vault} (hl : Life trades v) (q : Fin 2) :
    WindowTrace (tradesIn (reserveMint q) trades) (reserveWindow v q) := by
  induction hl with
  | opened h => exact .new ((opened_limits h).1 q)
  | @trade trades v v' prev t clock h ih =>
    have hb := (reachable_inv (life_reachable prev)).bound
    have clock' : ∀ b ∈ tradesIn (reserveMint q) trades, b.time.val ≤ t.time.val :=
      fun b hb => clock b (List.mem_of_mem_filter hb)
    obtain ⟨hres, h⟩ := h
    split at h
    · rename_i hbuy
      obtain ⟨hs, ha, hlim, h⟩ := h
      have hc := charge_spec v t.time hb
      rw [h, WP.spec_ok] at hc
      simp only [WP.uncurry'_pair] at hc
      obtain ⟨-, -, hok⟩ := hc
      have hok := hok trivial
      rw [itePos hbuy] at hok
      obtain ⟨r, limit, w, hr, hl, hsp, -, hw⟩ := hok
      have hin : t.reserve = reserveMint r := by rw [hres, ← hbuy, hr]
      rw [hw q]
      by_cases e : q = r
      · subst e
        simp only [↓reduceIte]
        unfold tradesIn
        rw [List.filter_cons_of_pos (by simp [hin])]
        exact .buy ih t clock' _ limit hs ha (by rw [hlim q hin.symm, hl]) hsp
      · simp only [e, ↓reduceIte]
        unfold tradesIn
        rw [List.filter_cons_of_neg (by simpa [hin] using fun h => e (reserveMint_inj h.symm))]; exact ih
    · rename_i hsell
      obtain ⟨hs, ia, oa, ha, h⟩ := h
      have hc := finish_spec v ia oa hb
      rw [h, WP.spec_ok] at hc
      simp only [WP.uncurry'_pair] at hc
      cases he : FinishError v ia oa with
      | some e => rw [he] at hc; simp at hc
      | none =>
      rw [he] at hc
      obtain ⟨ps', rw', hcl, hok⟩ := hc
      obtain ⟨sl, -, -, -, hv'⟩ := hcl trivial
      rw [iteNeg hsell] at hok
      obtain ⟨-, ⟨-, hbad⟩ | ⟨-, r, a, w, hr, hav, hcr, -, hw⟩⟩ := hok
      · simp at hbad
      have hin : t.reserve = reserveMint r := by rw [hres, hr]
      have hwq : reserveWindow v' q = if q = r then w else reserveWindow v q := by rw [hv']; exact hw q
      rw [hwq]
      by_cases e : q = r
      · subst e
        simp only [↓reduceIte]
        unfold tradesIn
        rw [List.filter_cons_of_pos (by simp [hin])]
        exact .sale ih t clock' a hs (by rw [ha, hav]) hcr
      · simp only [e, ↓reduceIte]
        unfold tradesIn
        rw [List.filter_cons_of_neg (by simpa [hin] using fun h => e (reserveMint_inj h.symm))]; exact ih
  | @other trades v v' prev h quiet ih =>
    have hw := (step_keeps h (reachable_inv (life_reachable prev))).2 quiet
    simpa only [reserveWindow, hw] using ih

/-- The maximum is the same at every trade of a life, so each buy's limit is
    within the one the account holds now. -/
private theorem life_limits {trades : List Trade} {v : state.Vault} (hl : Life trades v) (r : Fin 2) :
    ∀ t ∈ trades, t.sells = false → t.reserve = reserveMint r → t.limit ≤ u64 (dayLimit v r).maximum := by
  induction hl with
  | opened _ => intro t ht; simp at ht
  | @trade trades v v' prev t clock h ih =>
    have hr := life_reachable prev
    rw [maximum_never_changes hr h.step r]
    intro b hb hs hres
    rcases List.mem_cons.1 hb with rfl | hb
    · obtain ⟨-, h⟩ := h
      split at h
      · rw [h.2.2.1 r hres.symm]; exact limit_within_maximum hr r _
      · simp [hs] at h
    · exact ih b hb hs hres
  | other prev h _ ih =>
    rw [maximum_never_changes (life_reachable prev) h r]; exact ih

/-- **The daily limit, over a vault's whole life.** Take a vault from its
    opening through any steps, with the clock readings of its trades never
    going backwards. In any 24 hours, whenever they start, the buys of all
    sleeves that pay with reserve asset `r` exceed what sales brought back in
    it by at most `most`, for any `most` that no daily limit applied to one of
    those buys passes. Nothing the owner or the agent does resets the count.

    It does not bound losses: a sale may bring back less than its tokens are
    worth, and one buy may use the whole limit. -/
theorem net_buys_within_limit {trades : List Trade} {v : state.Vault} (hl : Life trades v)
    (r : Fin 2) (t0 : Int) (most : Nat)
    (hmost : ∀ t ∈ trades, t.reserve = reserveMint r → t.sells = false →
      t0 ≤ t.time.val → t.time.val ≤ t0 + 86400 → t.limit ≤ most) :
    netWithinDay (tradesIn (reserveMint r) trades) t0 ≤ most :=
  window_net_24h (life_counted hl r) t0 most fun t ht => by
    unfold tradesIn at ht
    rw [List.mem_filter] at ht
    exact hmost t ht.1 (by simpa using ht.2)

/-- **The maximum, over a vault's whole life.** As `net_buys_within_limit`,
    with the maximum the opening set, whatever the limits were. -/
theorem net_buys_within_maximum {trades : List Trade} {v : state.Vault} (hl : Life trades v)
    (r : Fin 2) (t0 : Int) :
    netWithinDay (tradesIn (reserveMint r) trades) t0 ≤ u64 (dayLimit v r).maximum :=
  net_buys_within_limit hl r t0 _ fun t ht hres hs _ _ => life_limits hl r t ht hs hres

end Proofs
