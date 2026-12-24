import Vault.AgentBounds

/-!
# The token lists

A trading sleeve swaps only tokens on its list. The passkey can add one
(`enroll`) and, since an expandable list has room for eight, take one off
again (`unlist`). A sleeve opened without a list (`anyToken`) trades any token.
-/

namespace Vault
open Spec

/-- The token a swap trades against its sleeve's reserve. -/
def Proposal.token (s : State) (p : Proposal) : Address :=
  if p.input = reserveOf s p.sleeve then p.output else p.input

namespace Claim

/-- **A token comes off a list only by the passkey, and nothing is left that
    trades it.** An accepted `unlist` needs a passkey signature for that mint
    and sleeve, still in time when the step ran, on an active vault whose
    sleeve is expandable and lists the mint. No approval to trade it there was
    still in its window. Afterwards that sleeve's list is the old one without
    the mint, no other list changed, and neither the slot nor the sale list
    holds a swap of the mint in that sleeve. No balance, destination or
    setting changes.

    Not claimed: that the sleeve holds none of the token. The model does not
    record what a sleeve bought; `program_removal_holds_none` says it of the
    extracted rules. -/
def removal_leaves_nothing : Prop :=
  ∀ {env : Env} {s z : State} {i : Nat} {m : Address} {t : Ticket}, Step env s (.unlist i m t) z →
    ∃ now, env.runtimeOK now s (.unlist i m t) ∧ Active s ∧ i < s.cfg.count ∧
      (s.cfg.sleeve i).expandable = true ∧ m ∈ s.listed i ∧ ¬approvedToTrade s now i m ∧
      verify env.deployment env.signed s now 16 t (.removeMint m i) ∧
      z.listed i = (s.listed i).filter (· != m) ∧ (∀ j, j ≠ i → z.listed j = s.listed j) ∧
      (∀ p ∈ z.slot.held ++ z.sales.held, p.trades i m = false) ∧
      z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
      z.destinations = s.destinations ∧ z.cfg = s.cfg

/-- **A swap trades only a token on its sleeve's list, unless the vault was
    opened with no list there.** In every reachable state, a swap that starts
    trades against its sleeve's reserve, and unless that sleeve has no list,
    the token is on the list at that moment. Tokens can leave a list, so this
    is more than the check made when the swap was recorded.

    Not claimed: anything about what the token is or is worth. -/
def swap_trades_listed : Prop :=
  ∀ {env : Env} {hist : List Event} {s z : State} {signer : Address} {p : Proposal}
    {a : SwapAccounts} {following : Option (Nat × SwapAccounts)} {to : Payee},
    Reach env hist s → Step env s (.beginSwap signer p a following to) z →
      ((s.cfg.sleeve p.sleeve).anyToken = false → p.token s ∈ s.listed p.sleeve) ∧
      (p.input = reserveOf s p.sleeve ∨ p.output = reserveOf s p.sleeve)

/-- **A token can be removed.** A run that opens a vault whose trading
    sleeve lists token 12, adds token 13, records the agent's request to buy
    12, and then takes 12 off the list, which cancels the request. This shows
    `removal_leaves_nothing` is not vacuous. -/
def remove_token_reachable : Prop :=
  ∃ (world : Env) (o : Opening) (buy : Proposal) (z : State),
    Reach world [.unlist 1 12 Example.t2, .record 9 buy, .enroll 1 13 Example.t1,
      .walletOpen o Example.t0] z ∧
    buy.output = 12 ∧ z.listed 1 = [13] ∧ z.slot = .empty ∧ z.counter = 3

/-- **A sleeve can be opened without a list.** A run that opens a vault whose
    sleeve 1 has no list, then records and approves a swap there that buys
    token 12, which no list names. The run stops before the swap starts. -/
def no_list_reachable : Prop :=
  ∃ (world : Env) (o : Opening) (buy : Proposal) (z : State),
    Reach world [.approve buy Example.t1, .record 9 buy, .walletOpen o Example.t0] z ∧
    (z.cfg.sleeve 1).anyToken = true ∧ buy.sleeve = 1 ∧ buy.isMove = false ∧
    buy.output = 12 ∧ (∀ i, z.listed i = []) ∧ z.slot = .approved buy 2

end Claim

/-- What `unlist` leaves in the slot does not trade the mint. -/
theorem slot_unlist_held {q : Slot} {p : Proposal} (h : p ∈ (q.unlist i m).held) :
    p ∈ q.held ∧ p.trades i m = false := by
  unfold Slot.unlist at h
  split at h
  · simp [Slot.held] at h
  · rename_i none
    simp only [List.any_eq_true, not_exists, not_and, Bool.not_eq_true] at none
    exact ⟨h, none p h⟩

/-- What `unlist` leaves in the sale list does not trade the mint. -/
theorem sales_unlist_held {l : SaleList} {p : Proposal} (h : p ∈ (l.unlist i m).held) :
    p ∈ l.held ∧ p.trades i m = false := by
  unfold SaleList.unlist at h
  split at h
  · simp [SaleList.held] at h
  · rename_i none
    simp only [List.any_eq_true, not_exists, not_and, Bool.not_eq_true] at none
    exact ⟨h, none p h⟩

theorem removal_leaves_nothing : Claim.removal_leaves_nothing := by
  intro env s z i m t step
  cases step with | commit now g runtime _ _ =>
    refine ⟨now, runtime, g.1, g.2.1, g.2.2.1, g.2.2.2.1, g.2.2.2.2.1, g.2.2.2.2.2,
      by simp [after, controlAfter], fun j hj => by simp [after, controlAfter, hj], fun p h => ?_,
      by funext k; simp [after, moves, applyMoves, net], rfl, rfl, rfl⟩
    rcases List.mem_append.1 h with h | h
    · exact (slot_unlist_held h).2
    · exact (sales_unlist_held h).2

/-- A swap waiting in the vault trades a token its sleeve may trade, against the reserve. -/
private def Listed (s : State) (p : Proposal) : Prop :=
  p.isMove = false → mayTrade s p.sleeve (p.token s) ∧
    (p.input = reserveOf s p.sleeve ∨ p.output = reserveOf s p.sleeve)

private theorem held_listed (r : Reach env hist s) : ∀ p ∈ s.slot.held ++ s.sales.held, Listed s p := by
  induction r with
  | nil => simp [initial, Slot.held, SaleList.held]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e
      case walletOpen => simp [after, controlAfter, Slot.held, SaleList.held]
      case enroll i m t =>
        intro p h hm
        obtain ⟨mem, side⟩ := ih p h hm
        refine ⟨mem.imp id fun mem => ?_, side⟩
        simp only [after, controlAfter]
        split
        · exact List.mem_append_left _ mem
        · exact mem
      case unlist i m t =>
        intro p h hm
        have ⟨old, apart⟩ : p ∈ s.slot.held ++ s.sales.held ∧ p.trades i m = false := by
          rcases List.mem_append.1 h with h | h
          · exact ⟨List.mem_append_left _ (slot_unlist_held h).1, (slot_unlist_held h).2⟩
          · exact ⟨List.mem_append_right _ (sales_unlist_held h).1, (sales_unlist_held h).2⟩
        obtain ⟨mem, side⟩ := ih p old hm
        refine ⟨mem.imp id fun mem => ?_, side⟩
        simp only [after, controlAfter]
        split
        · rename_i same
          refine List.mem_filter.2 ⟨mem, ?_⟩
          simp only [Proposal.trades, hm, same, Bool.not_false, beq_self_eq_true, Bool.true_and,
            Bool.or_eq_false_iff, beq_eq_false_iff_ne] at apart
          show (p.token s != m) = true
          unfold Proposal.token
          split
          · simpa using apart.2
          · simpa using apart.1
        · exact mem
      case record signer q =>
        intro p h hm
        have : p = q := by simpa [after, controlAfter, Slot.held, SaleList.held] using h
        subst this
        obtain ⟨-, -, -, -, -, -, -, -, -, -, -, -, -, terms⟩ := g
        simp only [hm] at terms
        exact ⟨terms.2.2.2.2.2, terms.2.2.2.2.1⟩
      case recordSales signer ps =>
        intro p h _
        have h : p ∈ ps := by simpa [after, controlAfter, Slot.held, SaleList.held] using h
        obtain ⟨-, -, -, -, -, -, -, -, -, -, -, ne, out, mem⟩ := g.2.2.2.2.2.2.2.2 p h
        have : p.token s = p.input := ite_eq_right (fun e => ne (e.trans out.symm))
        exact ⟨this ▸ mem, .inr out⟩
      case approve q t =>
        simp only [g.2.1] at ih
        exact ih
      case approveSales ps t =>
        simp only [g.2.1] at ih
        exact ih
      case loadSale signer q =>
        obtain ⟨_, _, _, empty, ps, tm, hs, mem, _⟩ := g
        simp only [hs, empty] at ih
        intro p h
        simp only [after, controlAfter, hs, List.mem_append] at h
        have : p ∈ ps := by
          rcases h with h | h
          · cases List.mem_singleton.1 h; exact mem
          · rw [held_without] at h
            exact (List.mem_filter.1 h).1
        exact ih p (by simpa [Slot.held, SaleList.held] using this)
      all_goals first
        | exact ih
        | (simp [after, controlAfter, Slot.held, SaleList.held]; done)
        | exact fun p h => ih p (List.mem_append_right _ (by simpa [after, controlAfter, Slot.held] using h))

theorem swap_trades_listed : Claim.swap_trades_listed := by
  intro env hist s z signer p a following to r step
  cases step with | commit _ g _ _ _ =>
    obtain ⟨_, _, _, ⟨tm, hs, _⟩, _, _, _, _, _, hm⟩ := g
    obtain ⟨may, side⟩ := held_listed r p (by simp [hs, Slot.held]) hm
    exact ⟨fun list => may.resolve_left (by simp [list]), side⟩

open Example in
theorem remove_token_reachable : Claim.remove_token_reachable := by
  let config := { cfg with hash := 101, sleeves := [{ reserve := 8 }, { reserve := 8, expandable := true, starterTokens := [12] }] }
  let d := { deployment with committedSetup := config }
  let o := { opening with cfg := config }
  let buy : Proposal := { proposal with seq := 1, recordedAt := 2 }
  let world : Env := { env with
    deployment := d
    signed := fun k m => k = config.credential ∧ m ∈
      [⟨1,1,2,14,t0,.confirm 101 11⟩, ⟨1,1,2,13,t1,.addMint 13 1⟩, ⟨1,1,2,16,t2,.removeMint 12 1⟩] }
  let a := after d 0 (initial world) (.walletOpen o t0)
  let b := after d 1 a (.enroll 1 13 t1)
  let c := after d 2 b (.record 9 buy)
  have openingStep : Step world (initial world) (.walletOpen o t0) a :=
    .commit 0 (by
      refine ⟨by decide, ?_, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify; decide) trivial (by unfold balancesOK; dsimp [moves, funded, tokenTransfer, wrappedCredit]; decide) (.inl rfl)
  have add : Step world a (.enroll 1 13 t1) b :=
    .commit 1 (by unfold Allowed Active verify; decide) trivial (by trivial) (.inl rfl)
  have ask : Step world b (.record 9 buy) c :=
    .commit 2 (by simp only [Allowed, Active, free, b, a, after, controlAfter]; decide) trivial (by trivial) (.inl rfl)
  have remove : Step world c (.unlist 1 12 t2) (after d 3 c (.unlist 1 12 t2)) :=
    .commit 3 ⟨by unfold Active; decide, by decide, by decide, by decide,
      (by rintro (⟨_, _, h, _⟩ | ⟨_, _, h, _⟩) <;> cases h), by unfold verify; decide⟩ trivial (by trivial) (.inl rfl)
  exact ⟨world, o, buy, _, (((Run.nil.next openingStep).next add).next ask).next remove, rfl, rfl, rfl, rfl⟩

open Example in
theorem no_list_reachable : Claim.no_list_reachable := by
  let config := { cfg with hash := 101, sleeves := [{ reserve := 8 }, { reserve := 8, anyToken := true }] }
  let d := { deployment with committedSetup := config }
  let o := { opening with cfg := config }
  let buy : Proposal := { proposal with seq := 1, recordedAt := 1 }
  let world : Env := { env with
    deployment := d
    signed := fun k m => k = config.credential ∧ m ∈
      [⟨1,1,2,14,t0,.confirm 101 11⟩, ⟨1,1,2,2,t1,.approve buy⟩] }
  let a := after d 0 (initial world) (.walletOpen o t0)
  let b := after d 1 a (.record 9 buy)
  have openingStep : Step world (initial world) (.walletOpen o t0) a :=
    .commit 0 (by
      refine ⟨by decide, ?_, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify; decide) trivial (by unfold balancesOK; dsimp [moves, funded, tokenTransfer, wrappedCredit]; decide) (.inl rfl)
  have ask : Step world a (.record 9 buy) b :=
    .commit 1 (by simp only [Allowed, Active, free, a, after, controlAfter]; decide) trivial (by trivial) (.inl rfl)
  have approve : Step world b (.approve buy t1) (after d 2 b (.approve buy t1)) :=
    .commit 2 ⟨by unfold Active; decide, rfl, by decide, by unfold verify; decide⟩ trivial (by trivial) (.inl rfl)
  refine ⟨world, o, buy, _, ((Run.nil.next openingStep).next ask).next approve, rfl, rfl, rfl, rfl,
    fun i => ?_, rfl⟩
  match i with
  | 0 | 1 => rfl
  | _ + 2 => rfl

end Vault
