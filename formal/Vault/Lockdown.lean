import Vault.AgentBounds

/-!
# The owner's emergency controls: lock, exit and close

Theorems about the hand-written model in `Vault/Model.lean`, not about the
deployed binary. Each public theorem `foo` proves a separately stated
proposition `Claim.foo`.

* `lock` (passkey) sets `locked`. From then on only the events in
  `Event.afterLock` can step: withdraw, exit, close, the sweeps, wrap,
  sweep-in and outside deposits. No proposal, sale list, approval, load,
  begin, finish or move between sleeves.
* `exit` (passkey) and `close` (funding wallet or recovery key) set the exit
  target. From then on only the events in `Event.afterExit` can step, and
  every payout pays the exit target, which is the funding wallet.
* The way out: in every reachable opened state with no exit set and no swap
  snapshot open, `close` from the funding wallet or the recovery key is accepted with an
  empty signature relation (given only the runtime check); once an exit is
  set, a sweep to it that names a sleeve's own account and passes the balance
  check is accepted the same way.
-/

namespace Vault
open Spec

/-- The events whose guard does not look at the lock flag and that a locked
    reachable state does not otherwise refuse. -/
def Event.afterLock : Event → Bool
  | .withdraw .. | .exit .. | .close _ | .sweep _ | .sweepSol .. | .stray .. | .wrap ..
  | .sweepIn .. | .deposit .. => true
  | _ => false

/-- The events a reachable state with an exit target can still accept. -/
def Event.afterExit : Event → Bool
  | .withdraw .. | .exit .. | .lock _ | .sweep _ | .sweepSol .. | .stray .. | .wrap ..
  | .sweepIn .. | .deposit .. => true
  | _ => false

namespace Claim

/-- **Lock-down is effective.** In every reachable state with `locked = true`
    the proposal slot and the sale list are empty, no swap snapshot is open,
    and every accepted step is one of withdraw, exit, close, sweep, sweepSol, stray, wrap,
    sweepIn or an outside deposit (`Event.afterLock`). In particular no
    `record`, `recordSales`, `approve`, `approveSales`, `loadSale`, `beginSwap`,
    `finishSwap` or `executeMove` is accepted, for any
    signature relation, `runtimeOK` or balances; and neither is `cancel`,
    `enroll`, `unlist`, `setDayLimit`, `lock` or `walletOpen`. A swap begun before the lock cannot
    exist: `lock` itself is refused while a snapshot is open.

    Not claimed: that each listed event is accepted (see
    `lock_keeps_exits_open`). -/
def lock_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.locked = true →
    s.slot = .empty ∧ s.sales = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterLock = true

/-- **A lock is permanent.** Every reachable state whose history contains
    an accepted `lock` is locked, so `lock_effective` applies to every
    extension of that history. -/
def lock_permanent : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {t : Ticket},
    Reach env hist s → Event.lock t ∈ hist → s.locked = true

/-- **The lock does not block the way out.** For every event in
    `Event.afterLock`, the guard and the balance check give the same answer
    whether the locked flag is set or not. The events are withdraw, exit,
    close, the sweeps, wrap, sweep-in and deposits.

    The `lock` step also uses up a counter, so a withdrawal or exit signed
    before it, and not yet submitted, has to be signed again.

    Not claimed: anything about `runtimeOK`, which the model lets depend on
    the whole state. -/
def lock_keeps_exits_open : Prop :=
  ∀ (d : Deployment) (sig : Signatures) (now : Int) (s : State) (e : Event) (b : Bool),
    e.afterLock = true →
      (Allowed d sig now { s with locked := b } e ↔ Allowed d sig now s e) ∧
      (balancesOK d { s with locked := b } e ↔ balancesOK d s e)

/-- **Exit is effective.** In every reachable state with an exit target the
    proposal slot and the sale list are empty, no swap snapshot is open, and every accepted step
    is one of withdraw, exit (switching to an enrolled wallet), lock, sweep,
    sweepSol, stray, wrap, sweepIn or an outside deposit
    (`Event.afterExit`). No `record`, `recordSales`, `approve`, `approveSales`,
    `loadSale`, `beginSwap`, `finishSwap`,
    `executeMove`, `cancel`, `enroll`, `unlist`, `setDayLimit`, `close` or `walletOpen` is accepted.

    Not claimed: that the listed events are accepted. -/
def exit_effective : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.exitTo ≠ none →
    s.slot = .empty ∧ s.sales = .empty ∧ s.swap = none ∧
    ∀ e z, Step env s e z → e.afterExit = true

/-- **After an exit, everything paid goes to the exit target, and the target
    stays.** In a reachable state with exit target `x`, `x` is the funding
    wallet, every beneficiary of an accepted step is `x`, and the post-state
    still has exit target `x`. Since every later state is reachable, this
    holds for the rest of the run.

    Not claimed: anything about deposits or wraps, which pay no one. -/
def exit_pays_target : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {x : Address} {e : Event} {z : State},
    Reach env hist s → s.exitTo = some x → Step env s e z →
      x = s.creator ∧ (∀ a ∈ beneficiaries env.deployment e, a = x) ∧ z.exitTo = some x

/-- **The way out cannot be blocked by the agent: close.** In every reachable
    opened state with no exit target and no open swap snapshot, `close`
    signed by the funding wallet or by the recovery key is accepted, at any
    clock reading where `runtimeOK` accepts it, even with an empty signature
    relation; the post-state's exit target is the funding wallet.

    The premises are exactly the guard's: `close` uses no counter, no expiry,
    no slot and no balance. The agent alone cannot falsify them: it cannot
    unset `opened` or set the exit target (`unsigned_step_keeps_routing`),
    and it can open a swap snapshot only by beginning a proposal the passkey
    approved (`begin_authorized`); while that snapshot is open nothing but
    `finishSwap` or a deposit steps (`close_waits_for_open_swap`).

    Not claimed: that `runtimeOK` (the Solana runtime and the unmodeled
    account checks) accepts it. -/
def close_always_available : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} (signer : Address) (now : Int),
    Reach env hist s → s.opened = true → s.exitTo = none → s.swap = none →
    (signer = s.creator ∨ signer = s.cfg.recovery) →
    env.runtimeOK now s (.close signer) →
      Step env.unsignedWorld s (.close signer) (after env.deployment now s (.close signer)) ∧
      (after env.deployment now s (.close signer)).exitTo = some s.creator

/-- **The one premise the agent can affect.** While a swap snapshot is open,
    no `close` is accepted (the model's instruction-sequence rule). -/
def close_waits_for_open_swap : Prop :=
  ∀ {env : Env} {s : State} {signer : Address} {z : State} {sv : SwapSnapshot},
    s.swap = some sv → ¬ Step env s (.close signer) z

/-- **After an exit, sweeps need no passkey.** In every reachable state with
    exit target `x`, a token sweep to `x` from any sleeve of the vault that
    meets the sweep's account checks (`tokenTarget`) and the balance check,
    and a SOL sweep to `x` from any sleeve that meets the balance check, are
    accepted with an empty
    signature relation, at any clock reading where `runtimeOK` accepts them.
    The open-snapshot premise is not needed: an exit target implies none is
    open.

    Not claimed: that the balance check or `runtimeOK` hold for a given
    amount. -/
def exit_sweeps_unsigned : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {x : Address} (now : Int),
    Reach env hist s → s.exitTo = some x →
    (∀ w : Sweep, w.wallet = x → w.sleeve < s.cfg.count →
      w.authority = env.deployment.sleeveAt w.sleeve →
      w.owner = env.deployment.sleeveAt w.sleeve → tokenTarget env.deployment w →
      balancesOK env.deployment s (.sweep w) → env.runtimeOK now s (.sweep w) →
      Step env.unsignedWorld s (.sweep w) (after env.deployment now s (.sweep w))) ∧
    (∀ held excess i : Nat, i < s.cfg.count →
      balancesOK env.deployment s (.sweepSol x held excess i) →
      env.runtimeOK now s (.sweepSol x held excess i) →
      Step env.unsignedWorld s (.sweepSol x held excess i)
        (after env.deployment now s (.sweepSol x held excess i)))

end Claim

/-- Reachable-state facts used below. -/
private theorem quiet (r : Reach env hist s) :
    (s.locked = true ∨ s.exitTo ≠ none → s.slot = .empty ∧ s.sales = .empty ∧ s.swap = none) ∧
    (s.opened = true → s.confirmed = true) := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [Allowed, Active] at g <;>
        simp only [after, controlAfter] <;> simp_all

theorem lock_effective : Claim.lock_effective := by
  intro env hist s r hl
  obtain ⟨slot, sales, swap⟩ := (quiet r).1 (.inl hl)
  refine ⟨slot, sales, swap, fun e z step => ?_⟩
  cases step with | commit now g runtime funds seq =>
    cases e <;> simp_all [Allowed, Active, Event.afterLock]

theorem lock_permanent : Claim.lock_permanent := by
  intro env hist s t r mem
  induction r with
  | nil => simp at mem
  | @next hist s e z prev step ih =>
    rcases List.mem_cons.1 mem with rfl | old
    · cases step with | commit => simp [after, controlAfter]
    · exact (lock_and_exit_final step).1 (ih old)

theorem lock_keeps_exits_open : Claim.lock_keeps_exits_open := by
  intro d sig now s e b h
  cases e <;> simp_all [Event.afterLock, Allowed, balancesOK, verify]

theorem exit_effective : Claim.exit_effective := by
  intro env hist s r hx
  obtain ⟨slot, sales, swap⟩ := (quiet r).1 (.inr hx)
  refine ⟨slot, sales, swap, fun e z step => ?_⟩
  cases step with | commit now g runtime funds seq =>
    cases e <;> simp_all [Allowed, Active, Event.afterExit]

theorem exit_pays_target : Claim.exit_pays_target := by
  intro env hist s x e z r hx step
  have hc := (exit_target r hx).1
  refine ⟨hc, fun a mem => (payout_to_confirmed_wallet r step mem).1.trans hc.symm, ?_⟩
  cases step with | commit now g runtime funds seq =>
    cases e
    case walletOpen o t => rw [g.1.2.2.2.2] at hx; cases hx
    case close signer => rw [g.2.2.1] at hx; cases hx
    case exit w t => exact congrArg some ((destination_is_opening_wallet r w g.1).1.trans hc.symm)
    all_goals exact hx

theorem close_always_available : Claim.close_always_available := by
  intro env hist s signer now r ho hx hs hsig hrt
  have hc := (quiet r).2 ho
  refine ⟨Step.commit now ?_ hrt ?_ (.inl hs), ?_⟩
  · exact ⟨ho, hc, hx, hsig⟩
  · simp [balancesOK, moves, funded, tokenTransfer, wrappedCredit]
  · simp [after, controlAfter]

theorem close_waits_for_open_swap : Claim.close_waits_for_open_swap := by
  intro env s signer z sv hs step
  cases step with | commit now g runtime funds seq => simp_all

theorem exit_sweeps_unsigned : Claim.exit_sweeps_unsigned := by
  intro env hist s x now r hx
  have hs := ((quiet r).1 (.inr (by simp [hx]))).2.2
  refine ⟨fun w hw hi ha ho ht hb hrt => ?_, fun held excess i hi hb hrt => ?_⟩
  · exact Step.commit (env := env.unsignedWorld) now ⟨by rw [hx, hw], ha, hi, by rw [ho, ha], ht⟩
      hrt hb (.inl hs)
  · exact Step.commit (env := env.unsignedWorld) now ⟨hx, hi⟩ hrt hb (.inl hs)

end Vault
