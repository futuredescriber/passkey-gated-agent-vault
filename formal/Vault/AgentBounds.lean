import Vault.Safety
import Vault.Replay
import Vault.Witness

/-!
# What the agent key can do on its own

Theorems about the hand-written model in `Vault/Model.lean`, not about the
deployed binary. Each public theorem `foo` proves a separately stated
proposition `Claim.foo`.

Events are sorted by what their guard (`Allowed`) demands:

* passkey-signed (`Event.passkeySigned`): `walletOpen`, `enroll`, `unlist`,
  `setDayLimit`, `approve`, `approveSales`, `withdraw`, `exit`, `lock`. Their guard contains `verify`, which asks the
  environment's signature relation for a message under the committed
  credential and consumes one action counter.
* agent-signed: `record`, `recordSales`, `cancel`, `loadSale`, `beginSwap` (the guard compares the
  signer with the configured agent key).
* funding-wallet or recovery-key signed: `close`.
* anyone: `finishSwap`, `executeMove`, `sweep`, `sweepSol`, `stray`, `wrap`,
  `sweepIn`, and the outside `deposit`. `invalid` never steps.

`Event.agentOrAnyone` is everything except the passkey-signed events and
`close`: what the agent key, or no key at all, can get accepted.
-/

namespace Vault
open Spec

/-- The events whose guard demands a passkey signature (`verify`). -/
def Event.passkeySigned : Event → Bool
  | .walletOpen .. | .enroll .. | .unlist .. | .setDayLimit .. | .approve .. | .approveSales .. | .withdraw .. | .exit .. | .lock _ => true
  | _ => false

/-- What a passkey-signed event has the passkey sign: the kind of action, the
    ticket (counter and expiry) and the terms. An exit is kind 4, or kind 10
    when it replaces an exit already set, and it names that one. -/
def Event.request (s : State) : Event → Option (Nat × Ticket × Payload)
  | .walletOpen o t => some (14, t, .confirm o.cfg.hash o.signer)
  | .enroll i m t => some (13, t, .addMint m i)
  | .unlist i m t => some (16, t, .removeMint m i)
  | .setDayLimit m n r t => some (17, t, .dayLimit m n r)
  | .approve p t => some (2, t, .approve p)
  | .approveSales ps t => some (15, t, .approveSales ps)
  | .withdraw w _ t => some (3, t, .withdraw w)
  | .exit w t => some (if s.exitTo.isSome then 10 else 4, t, .exit w s.exitTo)
  | .lock t => some (6, t, .lock)
  | _ => none

/-- The events that need neither a passkey signature nor the funding
    wallet's or recovery key's signature: the agent's own instructions and
    the ones anyone can submit. -/
def Event.agentOrAnyone : Event → Bool
  | .walletOpen .. | .enroll .. | .unlist .. | .setDayLimit .. | .approve .. | .approveSales .. | .withdraw .. | .exit .. | .lock _ => false
  | .close _ => false
  | _ => true

/-- The proposal sequence number a `beginSwap` starts executing. -/
def Event.begun : Event → Option Nat
  | .beginSwap _ p .. => some p.seq
  | _ => none

/-- The sequence numbers one passkey signature approves: one proposal's, or
    those of a sale list. -/
def Event.approvals : Event → List Nat
  | .approve p _ => [p.seq]
  | .approveSales ps _ => ps.map (·.seq)
  | _ => []

/-- The accounts whose lamports a vault with `n` sleeves holds: the vault
    account, the intake authority, and each sleeve's authority and its
    accounts for the two wrapped-SOL mints. (Other token accounts hold only
    their rent.) -/
def custodyLamports (d : Deployment) (n : Nat) : List Address :=
  [d.vault, d.intake] ++ (List.range n).flatMap fun i =>
    [d.sleeveAt i, d.wrappedAt i, d.tokenAt i d.nativeMint2022]

/-- The side condition the model's `deposit` event leaves to its reader: the
    lamports it moves come from an account outside the vault's custody. -/
def OutsideFunded (d : Deployment) (n : Nat) : Event → Prop
  | .deposit src .. => src ∉ custodyLamports d n
  | _ => True

/-- The environment with every signature removed. -/
def Env.unsignedWorld (env : Env) : Env := { env with signed := fun _ _ => False }

namespace Claim

/-- **What the passkey signs, and for how long it counts.** For one accepted
    step, run at time `now`:

    * if the event is passkey-signed, the passkey signed exactly the event's
      own request (`Event.request`: its kind, ticket and terms). The
      signature is under the credential of the configuration after the step
      (for an opening, the one it commits; otherwise the vault's), and bound
      to this network, program and vault. It had not expired, and expires at
      most 900 seconds after the step (`verify`). It carries the vault's
      action counter, and the step moves the counter past it;
    * if it is not, the very same step is accepted in the world where the
      signature relation is empty, so no signature was looked at.

    Not claimed: that the signature relation matches real WebAuthn
    verification (the environment supplies it), or who holds the passkey. -/
def passkey_events_signed : Prop :=
  ∀ {env : Env} {s : State} {e : Event} {z : State}, Step env s e z →
    (e.passkeySigned = true →
      ∃ now kind t payload, env.runtimeOK now s e ∧ e.request s = some (kind, t, payload) ∧
        verify env.deployment env.signed { s with cfg := z.cfg } now kind t payload ∧
        e.counterUsed = some t.counter ∧ z.counter = t.counter + 1) ∧
    (e.passkeySigned = false → Step env.unsignedWorld s e z)

/-- **A step without the passkey cannot change the settings or the wallet
    that payouts go to.** An accepted step whose
    event is not passkey-signed leaves the committed configuration (which
    holds the credential, agent and recovery keys), the funding wallet, the
    enrolled destinations, the listed mints, the action counter and the
    opened, confirmed and locked flags exactly as they were. The exit target
    also stays, with one exception: `close`, which the guard accepts only
    from the funding wallet or the recovery key, only when no exit is set,
    and which sets the target to the funding wallet.

    Not claimed: anything about balances (see the debit claims), or which
    account receives a swap's input: the `beginSwap` event names it. -/
def unsigned_step_keeps_routing : Prop :=
  ∀ {env : Env} {s : State} {e : Event} {z : State}, Step env s e z →
    e.passkeySigned = false →
      z.cfg = s.cfg ∧ z.creator = s.creator ∧ z.destinations = s.destinations ∧
      z.listed = s.listed ∧ z.counter = s.counter ∧ z.opened = s.opened ∧
      z.confirmed = s.confirmed ∧ z.locked = s.locked ∧
      (z.exitTo = s.exitTo ∨
        ∃ signer, e = .close signer ∧ (signer = s.creator ∨ signer = s.cfg.recovery) ∧
          s.exitTo = none ∧ z.exitTo = some s.creator)

/-- **The agent key is not the funding wallet or the recovery key.** In every
    reachable opened state the funding wallet differs from the agent key, the
    recovery key, the vault, the treasury's authority and the intake, and the agent key
    differs from the recovery key; so a `close` is never signed by the agent
    key. Opening checks these exclusions once and nothing changes them. -/
def agent_key_distinct : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.opened = true →
    s.creator ∉ [0, env.deployment.intake, env.deployment.vault, env.deployment.sleeve,
      s.cfg.recovery, s.cfg.agent] ∧ s.cfg.agent ∉ [0, s.cfg.recovery] ∧
    ∀ signer z, Step env s (.close signer) z → signer ≠ s.cfg.agent

end Claim

/-- The guard of a passkey-signed event checks a signature of that event's
    request, and the step uses up its counter. -/
theorem signed_request (g : Allowed d sig now s e) (h : e.passkeySigned = true) :
    ∃ kind t payload, e.request s = some (kind, t, payload) ∧
      verify d sig { s with cfg := (controlAfter now s e).cfg } now kind t payload ∧
      e.counterUsed = some t.counter ∧ (controlAfter now s e).counter = t.counter + 1 := by
  cases e <;> first | (cases h; done) | skip
  case walletOpen o t => exact ⟨14, t, _, rfl, g.2.2.2, rfl, congrArg (· + 1) g.2.2.2.2.1.symm⟩
  case enroll i m t => exact ⟨13, t, _, rfl, g.2.2.2.2.2.2, rfl, congrArg (· + 1) g.2.2.2.2.2.2.2.1.symm⟩
  case unlist i m t => exact ⟨16, t, _, rfl, g.2.2.2.2.2, rfl, congrArg (· + 1) g.2.2.2.2.2.2.1.symm⟩
  case setDayLimit m n r t => exact ⟨17, t, _, rfl, g.2.2.2, rfl, congrArg (· + 1) g.2.2.2.2.1.symm⟩
  case approve p t => exact ⟨2, t, _, rfl, g.2.2.2, rfl, congrArg (· + 1) g.2.2.2.2.1.symm⟩
  case approveSales ps t => exact ⟨15, t, _, rfl, g.2.2.2, rfl, congrArg (· + 1) g.2.2.2.2.1.symm⟩
  case withdraw w to t => exact ⟨3, t, _, rfl, g.2.2.2.2, rfl, congrArg (· + 1) g.2.2.2.2.2.1.symm⟩
  case exit w t => exact ⟨_, t, _, rfl, g.2, rfl, congrArg (· + 1) g.2.2.1.symm⟩
  case lock t => exact ⟨6, t, _, rfl, g.2.2, rfl, congrArg (· + 1) g.2.2.2.1.symm⟩

theorem passkey_events_signed : Claim.passkey_events_signed := by
  intro env s e z step
  cases step with | commit now g runtime funds seq =>
    refine ⟨fun h => ?_, fun h => ?_⟩
    · obtain ⟨kind, t, payload, req, sig, used, next⟩ := signed_request g h
      exact ⟨now, kind, t, payload, runtime, req, sig, used, next⟩
    · cases e <;> first | (cases h; done) | skip
      all_goals exact Step.commit (env := env.unsignedWorld) now g runtime funds seq

theorem unsigned_step_keeps_routing : Claim.unsigned_step_keeps_routing := by
  intro env s e z step h
  cases step with | commit now g runtime funds seq =>
    cases e <;> first | (cases h; done) | skip
    case close signer =>
      exact ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, .inr ⟨signer, rfl, g.2.2.2, g.2.2.1, rfl⟩⟩
    all_goals simp only [after, controlAfter, true_or, and_self]

/-- An open vault's setup and funding wallet passed the opening's checks. -/
private theorem opening_checked (r : Reach env hist s) : s.opened = true →
    ∃ o, openingOK env.deployment o ∧ o.cfg = s.cfg ∧ o.signer = s.creator := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e
      case walletOpen o t => exact fun _ => ⟨o, g.2.1, rfl, rfl⟩
      all_goals exact ih

theorem agent_key_distinct : Claim.agent_key_distinct := by
  intro env hist s r opened
  obtain ⟨o, ok, cfg, wallet⟩ := opening_checked r opened
  have creator := ok.signer
  have agent := ok.agent
  rw [cfg, wallet] at creator
  rw [cfg] at agent
  refine ⟨creator, agent, ?_⟩
  intro signer z step
  cases step with | commit now g runtime funds seq =>
    simp only [List.mem_cons, List.not_mem_nil, or_false, not_or] at creator agent
    rcases g.2.2.2 with rfl | rfl
    · exact creator.2.2.2.2.2
    · exact fun h => agent.2 h.symm


/-! ## Approvals cannot be stretched, and a swap is bounded by its approval -/

/-- What `record_sales` leaves true of each sale of the list for as long as
    the list stands: it sells a token of a trading sleeve into that sleeve's
    reserve, for at least its own minimum. -/
def SaleOnly (cfg : Config) (p : Proposal) : Prop :=
  p.isMove = false ∧ p.sleeve < cfg.count ∧ p.sleeve ≠ 0 ∧ p.toSleeve = p.sleeve ∧
  p.input ≠ p.output ∧ p.output = (cfg.sleeve p.sleeve).reserve ∧ p.amount > 0 ∧ p.minOut > 0

/-- The recorded terms of whatever waits in the vault, in the slot and in the
    sale list, and that at most eight things do. -/
theorem held_terms (r : Reach env hist s) :
    (∀ p ∈ s.slot.held, (p.isMove = false → p.input ≠ p.output) ∧
      p.sleeve < s.cfg.count ∧ p.toSleeve < s.cfg.count ∧
      (p.isMove = true → p.toSleeve ≠ p.sleeve ∧ p.input = p.output ∧
        isReserve env.deployment p.input)) ∧
    (∀ p ∈ s.sales.held, SaleOnly s.cfg p) ∧ s.held.length ≤ 8 := by
  induction r with
  | nil => simp [initial, State.held, Slot.held, SaleList.held]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [after, controlAfter, State.held]
      case record signer q =>
        obtain ⟨-, -, -, -, -, -, -, -, -, -, -, hs, ht, hite⟩ := g
        refine ⟨fun p h => ?_, by simp [SaleList.held], by simp [Slot.held, SaleList.held]⟩
        cases List.mem_singleton.1 h
        refine ⟨fun hm => ?_, hs, ht, fun hm => ?_⟩
        · simp only [hm] at hite
          exact hite.2.2.2.1
        · simp only [hm, ite_true] at hite
          exact ⟨hite.1, hite.2.2.1, hite.2.2.2⟩
      case recordSales signer ps =>
        obtain ⟨-, -, -, -, len, -, -, -, terms⟩ := g
        refine ⟨by simp [Slot.held], fun p h => ?_, by simpa [Slot.held, SaleList.held] using len⟩
        obtain ⟨pos, -, min, -, -, -, -, hs, h0, ht, hm, ne, out, -⟩ := terms p h
        exact ⟨hm, hs, h0, ht, ne, out, pos, min⟩
      case approve q t =>
        simp only [State.held, g.2.1] at ih
        exact ih
      case approveSales ps t =>
        simp only [State.held, g.2.1] at ih
        exact ih
      case loadSale signer q =>
        obtain ⟨_, _, _, empty, ps, tm, hs, mem, _⟩ := g
        simp only [State.held, hs, empty] at ih ⊢
        obtain ⟨-, sold, len⟩ := ih
        have rest : ((SaleList.approved ps tm).without q.seq).held = ps.filter (·.seq != q.seq) :=
          held_without
        obtain ⟨hm, hs, _, ht, ne, _⟩ := sold q mem
        refine ⟨fun p h => ?_, fun p h => ?_, ?_⟩
        · cases List.mem_singleton.1 h
          exact ⟨fun _ => ne, hs, ht ▸ hs, fun h => by simp [hm] at h⟩
        · rw [rest] at h
          exact sold p (List.mem_filter.1 h).1
        · have := filter_shorter mem
          rw [rest]
          simp only [Slot.held, SaleList.held, SaleList.load, List.nil_append, List.length_append,
            List.length_singleton] at len ⊢
          omega
      case walletOpen => simp [Slot.held, SaleList.held]
      case unlist i m t =>
        refine ⟨fun p h => ih.1 p ?_, fun p h => ih.2.1 p ?_,
          Nat.le_trans (held_unlist s i m).length_le ih.2.2⟩
        · rcases s.slot.unlist_or i m with e | e <;> rw [e] at h
          · exact h
          · cases h
        · rcases s.sales.unlist_or i m with e | e <;> rw [e] at h
          · exact h
          · cases h
      all_goals first
        | exact ih
        | (simp [Slot.held, SaleList.held]; done)
        | exact ⟨by simp [Slot.held], ih.2.1,
            Nat.le_trans (by simp [Slot.held, State.held]) ih.2.2⟩

/-- `held_terms` for the proposal in the slot. -/
theorem slot_terms (r : Reach env hist s) (p : Proposal)
    (h : s.slot = .pending p ∨ ∃ tm, s.slot = .approved p tm) :
    (p.isMove = false → p.input ≠ p.output) ∧
      p.sleeve < s.cfg.count ∧ p.toSleeve < s.cfg.count ∧
      (p.isMove = true → p.toSleeve ≠ p.sleeve ∧ p.input = p.output ∧
        isReserve env.deployment p.input) := by
  refine (held_terms r).1 p ?_
  rcases h with h | ⟨tm, h⟩ <;> simp [h, Slot.held]

/-- While a swap is open the slot holds its approved proposal and the saved
    accounts are the sleeve's accounts for the proposal's two mints. -/
theorem open_swap (r : Reach env hist s) :
    ∀ saved, s.swap = some saved →
      ∃ p tm, s.slot = .approved p tm ∧
        saved.accounts.input = holding env.deployment p.sleeve p.input ∧
        saved.accounts.output = holding env.deployment p.sleeve p.output ∧ p.isMove = false := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> intro saved h <;> simp only [after, controlAfter] at h ⊢
      case beginSwap signer p a following to =>
        obtain ⟨_, _, _, ⟨tm, hs, _⟩, _, _, hin, hout, _, hmv⟩ := g
        cases h
        exact ⟨p, tm, hs, hin, hout, hmv⟩
      case deposit => exact ih saved h
      all_goals first
        | (cases h; done)
        | (rw [no_open_swap seq (by simp) (by simp)] at h; cases h)

namespace Claim

/-- **An approval is begun at most once.** In any reachable history the
    sequence numbers of the proposals that `beginSwap` started are pairwise
    different. Together with the certified `begin_authorized` (each begin's
    proposal, with all its terms including the sequence number, was approved
    by an earlier passkey signature) this means one signature starts at most
    one swap, or, over a sale list, at most one for each sale it lists. Unlike
    `executed_proposals_unique`, which counts finishes, this also covers a
    history that ends at a begin. -/
def begun_proposals_unique : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State},
    Reach env hist s → (hist.filterMap Event.begun).Nodup

/-- **A begin is inside the approval's window.** An accepted `beginSwap` of
    proposal `p` was let through at a clock reading `now` (the one its
    `runtimeOK` check saw) for which some earlier accepted, passkey-signed
    `approve p t`, or `approveSales ps t` of a list that holds `p`, exists with `now ≤ p.approveBy + window` and
    `now ≤ t.expires + window`, where `window` is the committed
    configuration's execution window.

    Not claimed: that clock readings of different steps are ordered. The
    model gives each step its own `now` and has no global clock, so this
    bounds the reading the begin step itself was checked against, not
    elapsed real time. -/
def begin_within_window : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {signer : Address} {p : Proposal}
    {a : SwapAccounts} {following : Option (Nat × SwapAccounts)} {to : Payee} {z : State},
    Reach env hist s → Step env s (.beginSwap signer p a following to) z →
      ∃ now t, env.runtimeOK now s (.beginSwap signer p a following to) ∧
        (ApprovedAlone env s.cfg p t hist ∨ ApprovedInList env s.cfg p t hist) ∧
        now ≤ p.approveBy + s.cfg.window ∧ now ≤ t.expires + s.cfg.window

/-- **A swap is bounded by its approval.** Take a reachable state `s₀`, an
    accepted `beginSwap` of `p` on accounts `a` from it, any run `mid` after
    it that contains no `finishSwap`, and then an accepted `finishSwap`.
    Then:

    * `mid` consists of outside deposits only;
    * the finish is of the same proposal on the same accounts;
    * across the whole swap the sleeve's input balance fell by exactly the
      approved amount (so no deposit reached the input account in between);
    * the sleeve's output balance rose by at least the approved minimum;
    * if the finish follows the begin directly, the route itself delivered
      at least the approved minimum.

    Not claimed: when deposits arrive between begin and finish they count
    towards the minimum, so the route's own delivery `n` can then be smaller
    than `p.minOut`. The model also lets the route source be one of the
    vault's own lamport accounts (see `swap_output_from_custody`), so a rise
    of the output balance is not by itself a gain for the vault as a whole.
    Nothing is said about prices or whether the minimum was adequate. -/
def swap_round_trip : Prop :=
  ∀ {env : Env} {hist mid : List Event} {s₀ s₁ s₂ z : State} {signer : Address}
    {p p' : Proposal} {a a' : SwapAccounts} {following : Option (Nat × SwapAccounts)}
    {to : Payee} {route : Address} {n : Nat},
    Reach env hist s₀ →
    Step env s₀ (.beginSwap signer p a following to) s₁ →
    Run (Step env) s₁ mid s₂ →
    (∀ e ∈ mid, ∀ q b r k, e ≠ .finishSwap q b r k) →
    Step env s₂ (.finishSwap p' a' route n) z →
      (∀ e ∈ mid, ∃ src b l m u, e = .deposit src b l m u) ∧
      p' = p ∧ a' = a ∧
      z.tokens p.input a.input = s₀.tokens p.input a.input - p.amount ∧
      s₀.tokens p.output a.output + p.minOut ≤ z.tokens p.output a.output ∧
      (mid = [] → p.minOut ≤ n)

end Claim

/-- What `beginSwap` has not started yet: the slot's proposal unless its swap
    is open, and the list's sales. -/
private def unstarted (s : State) : List Nat :=
  ((if s.swap = none then s.slot.held else []) ++ s.sales.held).map (·.seq)

theorem begun_proposals_unique : Claim.begun_proposals_unique := by
  intro env hist s r
  refine (used_once r Event.begun unstarted rfl ?_).1
  intro a e b step once
  cases step with | commit now g runtime funds seq =>
    cases e
    case walletOpen o t => simp [Event.begun, unstarted, after, controlAfter, g.1.2.2.1, Slot.held, SaleList.held]
    case deposit => exact ⟨once, Nat.le_refl _, .inl fun _ h => h⟩
    case finishSwap p acc route n =>
      obtain ⟨saved, hsw, _⟩ := g.2.2.2.2.2
      simp only [unstarted, hsw, reduceCtorEq, ite_false, List.nil_append] at once
      refine ⟨?_, Nat.le_refl _, .inl ?_⟩ <;>
        simp [Event.begun, unstarted, after, controlAfter, hsw, Slot.held, once]
    all_goals
      have none := no_open_swap seq (by simp) (by simp)
      simp only [Event.begun, unstarted, after, controlAfter, none, ite_true, Option.toList] at once ⊢
    case beginSwap signer p acc following to =>
      obtain ⟨_, _, _, ⟨tm, hs, _⟩, _⟩ := g
      rw [hs] at once ⊢
      exact ⟨by simpa [Slot.held] using once, Nat.le_refl _, .inl (by simp [Slot.held])⟩
    case record signer p => simp [g.2.2.2.1, Slot.held, SaleList.held]
    case recordSales signer ps =>
      have seqs := g.2.2.2.2.2.2.1
      simp only [Slot.held, SaleList.held, List.nil_append, seqs]
      refine ⟨List.nodup_range' .., by omega, .inr ⟨trivial, fun n h => ?_⟩⟩
      have := List.mem_range'_1.1 h
      omega
    case unlist i m t =>
      have sub := (held_unlist a i m).map Proposal.seq
      exact ⟨sub.nodup once, Nat.le_refl _, .inl fun _ h => sub.subset h⟩
    case approve | approveSales =>
      rw [g.2.1] at once ⊢
      exact ⟨once, Nat.le_refl _, .inl fun _ h => h⟩
    case loadSale signer p =>
      obtain ⟨_, _, _, empty, ps, tm, hs, mem, _⟩ := g
      rw [hs, empty] at once ⊢
      obtain ⟨nodup, sub⟩ := load_seqs (tm := tm) (by simpa [Slot.held, SaleList.held] using once) mem
      exact ⟨by simpa [Slot.held, SaleList.load] using nodup, Nat.le_refl _,
        .inl (by simpa [Slot.held, SaleList.held, SaleList.load] using sub)⟩
    case executeMove p =>
      obtain ⟨_, _, _, ⟨tm, hs, _⟩, _⟩ := g
      rw [hs] at once ⊢
      exact ⟨(List.nodup_cons.1 once).2, Nat.le_refl _, .inl fun n h => List.mem_cons_of_mem _ h⟩
    all_goals first
      | exact ⟨once, Nat.le_refl _, .inl fun _ h => h⟩
      | exact ⟨by simp [Slot.held, SaleList.held], Nat.le_refl _, .inl (by simp [Slot.held, SaleList.held])⟩

theorem begin_within_window : Claim.begin_within_window := by
  intro env hist s signer p a following to z r step
  cases step with | commit now g runtime funds seq =>
    obtain ⟨_, _, _, ⟨tm, hs, _, live⟩, _⟩ := g
    obtain ⟨t, sig, by1, by2⟩ := approval_window r p tm (.inl hs)
    exact ⟨now, t, runtime, sig, by omega, by omega⟩

private theorem open_segment (run : Run (Step env) s₁ mid s₂) (sv : SwapSnapshot)
    (h : s₁.swap = some sv) (nofin : ∀ e ∈ mid, ∀ q b r k, e ≠ .finishSwap q b r k) :
    s₂.swap = some sv ∧ s₂.slot = s₁.slot ∧
    (∀ e ∈ mid, ∃ src b l m u, e = .deposit src b l m u) ∧
    (∀ m k, s₁.tokens m k ≤ s₂.tokens m k) ∧ (mid = [] → s₂ = s₁) := by
  induction run with
  | nil => exact ⟨h, rfl, by simp, fun _ _ => Int.le_refl _, fun _ => rfl⟩
  | @next past s e z prev step ih =>
    obtain ⟨sw, sl, deps, mono, _⟩ := ih (fun e mem => nofin e (.tail _ mem))
    cases step with | commit now g runtime funds seq =>
      rcases seq with sn | ⟨q, b, r, k, eq⟩ | ⟨src, b, l, m, u, eq⟩
      · rw [sn] at sw; cases sw
      · exact absurd eq (nofin e (.head _) q b r k)
      · subst eq
        refine ⟨sw, sl, ?_, ?_, by simp⟩
        · intro e mem
          rcases List.mem_cons.mp mem with rfl | old
          · exact ⟨_, _, _, _, _, rfl⟩
          · exact deps e old
        · intro m' k'
          have step : s.tokens m' k' ≤
              (after env.deployment now s (.deposit src b l m u)).tokens m' k' := by
            simp only [after, tokenAfter, tokenTransfer, wrappedCredit]
            split <;> omega
          exact Int.le_trans (mono m' k') step

theorem swap_round_trip : Claim.swap_round_trip := by
  intro env hist mid s₀ s₁ s₂ z signer p p' a a' following to route n r begin run nofin finish
  have distinct := (slot_terms r p)
  cases begin with | commit now₀ g₀ _ funds₀ _ =>
    obtain ⟨_, _, _, ⟨tm, hs, _⟩, _, _, hin, hout, apart⟩ := g₀
    have mints : p.input ≠ p.output := (distinct (.inr ⟨tm, hs⟩)).1 apart.2
    obtain ⟨sw, sl, deps, mono, same⟩ := open_segment run (snapshot s₀ p a) rfl nofin
    cases finish with | commit now₂ g₂ _ funds₂ _ =>
      obtain ⟨_, _, ⟨tm', hs'⟩, away, _, saved, hsaved, hacc, hinput, houtput⟩ := g₂
      have slot : Slot.approved p' tm' = Slot.approved p tm := by
        rw [← hs', sl]; exact hs
      cases slot
      rw [sw] at hsaved
      cases hsaved
      simp only [snapshot] at hacc hinput houtput
      subst hacc
      have outAfter : (after env.deployment now₂ s₂ (.finishSwap p a route n)).tokens p.output a.output =
          s₂.tokens p.output a.output + n := by
        simp [after, tokenAfter, tokenTransfer, withheld, applyMoves, net, away]
      have inAfter : (after env.deployment now₂ s₂ (.finishSwap p a route n)).tokens p.input a.input =
          s₂.tokens p.input a.input := by
        simp [after, tokenAfter, tokenTransfer, Ne.symm mints]
      refine ⟨deps, rfl, rfl, ?_, ?_, ?_⟩
      · rw [inAfter]; omega
      · rw [outAfter]; omega
      · intro empty
        have eq := same empty
        subst eq
        have unchanged : (after env.deployment now₀ s₀ (.beginSwap signer p a following to)).tokens
            p.output a.output = s₀.tokens p.output a.output := by
          simp [after, tokenAfter, tokenTransfer, mints]
        rw [unchanged] at houtput
        omega


/-! ## Every debit of a vault-held balance -/

namespace Claim

/-- **Token debits, per sleeve.** If an accepted step in a reachable history
    lowers sleeve `i`'s balance of a mint `m` (the balance at
    `holding d i m`: the sleeve's wrapped-SOL account for the native mint,
    its token account otherwise), then the event is one of:

    1. a `beginSwap` by the agent key of a proposal with input mint `m`,
       whose sleeve holds `m` in this very account, that an earlier passkey
       signature approved with exactly these terms; the balance falls by
       exactly the approved amount;
    2. a `withdraw` (always passkey-signed: `withdrawal_authorized`) of mint `m` from the treasury (this
       account is the treasury's account for `m`) to a token account owned
       by the funding wallet; the balance falls by exactly its amount;
    3. an `executeMove` of a move proposal with mint `m` out of a sleeve
       that holds `m` in this account, into a different sleeve of this vault,
       approved by an earlier passkey signature with exactly these terms;
       the balance falls by exactly the approved amount;
    4. a `sweep` or `stray` with at least one beneficiary, all of whose
       beneficiaries are the funding wallet.

    In cases 2 and 4 the funding wallet is the signer of an earlier
    passkey-signed opening (`ConfirmedBy`). In a vault with one sleeve,
    the treasury alone, cases 1 and 3 cannot occur.

    A `finishSwap` never lowers a sleeve's balance. This rests on an
    assumption about the token program, not on a proof: the model's finish
    guard `RouteOutsideSleeves` states that a route's source is never a
    sleeve's account for the swap's output mint (in the program only the
    vault program can sign for a sleeve's accounts).

    Not claimed: token accounts under a sleeve's, the vault's or the intake's
    authority at other addresses (the model does not tie an address to its owner; a sweep
    names the owner the program read). Debits by a mint's permanent delegate
    are not modeled. -/
def sleeve_token_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.input = m ∧
        holding env.deployment p.sleeve m = holding env.deployment i m ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - p.amount) ∨
      (∃ w to t, e = .withdraw w to t ∧ w.mint = m ∧
        treasury env.deployment m = holding env.deployment i m ∧ to.owner = s.creator ∧
        ConfirmedBy env s.cfg s.creator hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.isMove = true ∧ p.input = m ∧
        holding env.deployment p.sleeve m = holding env.deployment i m ∧
        p.sleeve < s.cfg.count ∧ p.toSleeve < s.cfg.count ∧ p.sleeve ≠ p.toSleeve ∧
        ApprovedBy env s.cfg p hist ∧
        z.tokens m (holding env.deployment i m) =
          s.tokens m (holding env.deployment i m) - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist)

/-- **Lamport debits.** If an accepted step in a reachable history lowers
    the lamports of the vault account, the intake, or the authority or a
    wrapped-SOL account (of either wrapped-SOL mint) of one of the vault's
    sleeves (`custodyLamports`),
    and the event is not a `deposit` whose source is one of those accounts
    (`OutsideFunded`), then the event is one of:

    1. a `withdraw` (always passkey-signed: `withdrawal_authorized`) of
       wrapped SOL to a token account owned by the funding wallet; the
       account is the treasury's account for that mint and it falls by
       exactly the withdrawal's amount;
    2. a `beginSwap` by the agent key of a proposal whose input is wrapped
       SOL, approved by an earlier passkey signature with exactly these
       terms; the account is the swapping sleeve's account for that mint and
       it falls by exactly the approved amount;
    3. an `executeMove` of wrapped SOL approved by an earlier passkey
       signature with exactly these terms; the account is the source
       sleeve's account for that mint and it falls by exactly the approved
       amount, into a different sleeve of this vault;
    4. a `sweep`, `sweepSol` or `stray` with at least one beneficiary, all of
       whose beneficiaries are the funding wallet;
    5. a `finishSwap` of a proposal an earlier passkey signature approved,
       every lamport move of which ends at the output account of the
       proposal's own sleeve (a sleeve of this vault); the account debited
       is not any sleeve's account for the output mint;
    6. an internal move: a `wrap` or `sweepIn`, every lamport move of which
       ends at the wrapped-SOL account of a sleeve of this vault.

    The `OutsideFunded` premise is needed: see `deposit_source_unchecked`.
    Case 5 includes a `finishSwap` whose route source is the vault account,
    the intake or a sleeve authority, which the model does not exclude (see
    `swap_output_from_custody`). That the account debited in case 5 is no
    sleeve's account for the output mint rests on the token-program assumption
    `RouteOutsideSleeves` in the model's finish guard, not on a proof.
    Network fees and rent collection are not modeled. -/
def custody_lamport_debit_classified : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {k : Address},
    Reach env hist s → Step env s e z →
    k ∈ custodyLamports env.deployment s.cfg.count → OutsideFunded env.deployment s.cfg.count e →
    z.lamports k < s.lamports k →
      (∃ w to t, e = .withdraw w to t ∧ to.owner = s.creator ∧
        ConfirmedBy env s.cfg s.creator hist ∧ isNative env.deployment w.mint ∧
        k = treasury env.deployment w.mint ∧ z.lamports k = s.lamports k - w.amount) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧
        signer = s.cfg.agent ∧ ApprovedBy env s.cfg p hist ∧
        isNative env.deployment p.input ∧ k = holding env.deployment p.sleeve p.input ∧
        z.lamports k = s.lamports k - p.amount) ∨
      (∃ p, e = .executeMove p ∧ p.isMove = true ∧ ApprovedBy env s.cfg p hist ∧
        isNative env.deployment p.input ∧ k = holding env.deployment p.sleeve p.input ∧
        p.toSleeve < s.cfg.count ∧ p.sleeve ≠ p.toSleeve ∧ z.lamports k = s.lamports k - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ (∃ kind w, e = .stray kind w) ∨ ∃ w a b i, e = .sweepSol w a b i) ∧
        beneficiaries env.deployment e ≠ [] ∧
        (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
        ConfirmedBy env s.cfg s.creator hist) ∨
      (∃ p a route n, e = .finishSwap p a route n ∧ ApprovedBy env s.cfg p hist ∧
        p.sleeve < s.cfg.count ∧ (∀ j, k ≠ holding env.deployment j p.output) ∧
        ∀ mv ∈ moves env.deployment e, mv.dst = holding env.deployment p.sleeve p.output) ∨
      (((∃ a b n, e = .wrap a b n) ∨ ∃ a b n, e = .sweepIn a b n) ∧
        ∀ mv ∈ moves env.deployment e, ∃ j, j < s.cfg.count ∧ mv.dst = env.deployment.wrappedAt j)

/-- **A limit of the model: a deposit's source is not checked.** The model's
    `deposit` event debits its `source` without any guard, and nothing
    requires the source to be outside the vault. So the statement "no
    lamports leave a vault-held account without a passkey signature or an
    approved swap" is false in the model as written: after the witness's
    signed opening, one `deposit` event, which needs no signature, moves all
    53,000,000 lamports out of the wrapped-SOL account (address 5) to an
    unrelated address (99), while the account's 52,200,000 wrapped units
    stay on the token ledger.

    This is a statement about the model's `deposit` event, which stands for
    transfers by other programs, not about the vault program: it shows that
    the lamport bound needs the `OutsideFunded` side condition, which the
    model states in a comment but does not enforce. -/
def deposit_source_unchecked : Prop :=
  ∃ z, Reach Example.env
      [.deposit 5 99 53000000 0 0, .walletOpen Example.opening Example.t0] z ∧
    (Event.deposit 5 99 53000000 0 0).passkeySigned = false ∧
    Example.deployment.wrapped = 5 ∧
    z.lamports 5 = 0 ∧ z.lamports 99 = 53000000 ∧ z.tokens 8 5 = 52200000

end Claim

theorem deposit_source_unchecked : Claim.deposit_source_unchecked := by
  have c₀ : Step Example.env (initial Example.env)
      (.walletOpen Example.opening Example.t0) Example.opened :=
    .commit 0 (by
      refine ⟨by decide, ?_, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify Example.env; decide) trivial
      (by simp +decide only [balancesOK, Example.env, moves, tokenTransfer, wrappedCredit,
            funded, Example.deployment]; try decide) (.inl rfl)
  have c₁ : Step Example.env Example.opened (.deposit 5 99 53000000 0 0)
      (after Example.deployment 1 Example.opened (.deposit 5 99 53000000 0 0)) :=
    .commit 1 trivial trivial (by
      simp +decide only [balancesOK, tokenTransfer, wrappedCredit]; try decide)
      (.inr (.inr ⟨_, _, _, _, _, rfl⟩))
  exact ⟨_, (Run.nil.next c₀).next c₁, rfl, rfl, by decide, by decide, by decide⟩

private theorem swap_output (r : Reach env hist s)
    (g : Allowed env.deployment env.signed now s (.finishSwap p a route n)) :
    a.output = holding env.deployment p.sleeve p.output := by
  obtain ⟨_, _, ⟨tm, hs⟩, _, _, saved, hsaved, hacc, _⟩ := g
  obtain ⟨q, tm', hq, _, hout, _⟩ := open_swap r saved hsaved
  rw [hs] at hq
  cases hq
  rw [← hacc]; exact hout

/-- What a token transfer withholds never exceeds the units it moves. -/
private theorem withheld_le (d : Deployment) (e : Event) (m : Address) (mv : Move)
    (h : tokenTransfer d e = some (m, mv)) : withheld d e ≤ mv.amount := by
  cases e <;> simp only [tokenTransfer] at h <;> try contradiction
  case beginSwap | withdraw => cases h; exact charge_le d _ _ _
  case finishSwap | executeMove => simp [withheld]
  case sweep | stray =>
    split at h
    · contradiction
    · cases h; exact charge_le d _ _ _

/-- One transfer lowers only its source, by exactly the amount moved. -/
private theorem transfer_debit {l : Ledger} {mv : Move} {k : Address}
    (dec : applyMoves l [mv] k < l k) :
    mv.src = k ∧ applyMoves l [mv] k = l k - mv.amount := by
  simp only [applyMoves, net, List.map_cons, List.map_nil, List.sum_cons, List.sum_nil,
    beq_iff_eq] at dec ⊢
  split at dec <;> split at dec <;> simp_all <;> omega

private theorem sweep_nonempty (d : Deployment) (w : Sweep)
    (h : (w.close && w.mint == d.nativeMint) = true ∨ w.tokens > 0) :
    sweepBeneficiaries d w ≠ [] := by
  unfold sweepBeneficiaries
  split
  · simp
  · rename_i cn
    rcases h with h | h
    · exact absurd h cn
    · simp [h]

/-- Every lowered token balance is the source of the step's token transfer,
    lowered by exactly the units moved, or is emptied by a sweep that closes a
    wrapped-SOL account and so pays the wallet. -/
private theorem token_debit (step : Step env s e z) (dec : z.tokens m k < s.tokens m k) :
    (∃ mv, tokenTransfer env.deployment e = some (m, mv) ∧ mv.src = k ∧
      z.tokens m k = s.tokens m k - mv.amount) ∨
    (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
      beneficiaries env.deployment e ≠ []) := by
  cases step with | commit now g runtime funds seq =>
    have fd := funds.2.1
    simp only [after, tokenAfter] at dec ⊢
    cases ht : tokenTransfer env.deployment e with
    | some pr =>
      obtain ⟨m', mv⟩ := pr
      simp only [ht] at fd dec ⊢
      by_cases hm : m' = m
      · subst hm
        simp only [ite_true] at dec ⊢
        by_cases hd : k = mv.dst
        · have wle := withheld_le env.deployment e m' mv ht
          subst hd
          simp [applyMoves, net, fd.2] at dec
          omega
        · simp only [hd, ite_false, Int.sub_zero] at dec ⊢
          exact .inl ⟨mv, rfl, transfer_debit dec⟩
      · simp [hm] at dec
    | none =>
      simp only [ht] at dec
      cases e <;> simp only [wrappedCredit] at dec <;> try (split at dec <;> omega)
      case sweep w =>
        simp only [tokenTransfer] at ht
        split at ht
        · exact .inr ⟨.inl ⟨w, rfl⟩, sweep_nonempty _ w (.inl ‹_›)⟩
        · contradiction
      case stray kind w =>
        simp only [tokenTransfer] at ht
        split at ht
        · exact .inr ⟨.inr ⟨kind, w, rfl⟩, sweep_nonempty _ w (.inl ‹_›)⟩
        · contradiction
      all_goals exact absurd dec (Int.lt_irrefl _)

/-- A sweep that transfers any tokens pays someone. -/
private theorem sweep_pays (ht : tokenTransfer d e = some (m, mv)) (pos : mv.amount > 0)
    (which : (∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) : beneficiaries d e ≠ [] := by
  obtain ⟨w, rfl⟩ | ⟨kind, w, rfl⟩ := which
  all_goals
    simp only [tokenTransfer] at ht
    split at ht <;> cases ht
    exact sweep_nonempty _ w (.inr pos)

/-- A step that pays anyone pays only the funding wallet, which an earlier
    signed opening confirmed. -/
private theorem pays_creator (r : Reach env hist s) (step : Step env s e z)
    (paid : beneficiaries env.deployment e ≠ []) :
    beneficiaries env.deployment e ≠ [] ∧ (∀ b ∈ beneficiaries env.deployment e, b = s.creator) ∧
      ConfirmedBy env s.cfg s.creator hist := by
  obtain ⟨b, hb⟩ := List.exists_mem_of_ne_nil _ paid
  obtain ⟨rfl, confirmed⟩ := payout_to_confirmed_wallet r step hb
  exact ⟨paid, fun b hb => (payout_to_confirmed_wallet r step hb).1, confirmed⟩

theorem sleeve_token_debit_classified : Claim.sleeve_token_debit_classified := by
  intro env hist s e z m i r step dec
  have pays := pays_creator r step
  rcases token_debit step dec with ⟨mv, ht, src, amt⟩ | ⟨which, paid⟩
  · have swept := sweep_pays ht (by omega)
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [tokenTransfer] at ht <;> try contradiction
      case beginSwap signer p a following to =>
        cases ht
        have auth := (begin_authorized r (.commit now g runtime funds seq)).1
        obtain ⟨agent, _, _, _, _, _, hin, _, _⟩ := g
        exact .inl ⟨signer, p, a, following, to, rfl, rfl, hin ▸ src, agent, auth, amt⟩
      case withdraw w to t =>
        cases ht
        obtain ⟨-, owner, confirmed⟩ := pays (by simp [beneficiaries])
        exact .inr (.inl ⟨w, to, t, rfl, rfl, src, owner _ (.head _), confirmed, amt⟩)
      case executeMove p =>
        cases ht
        obtain ⟨_, _, mvk, ⟨tm, hs, _⟩, sl, tsl, ne⟩ := g
        exact .inr (.inr (.inl ⟨p, rfl, mvk, rfl, src, sl, tsl, ne, approved_by r (.inl hs), amt⟩))
      case finishSwap p a route n =>
        cases ht
        exact absurd src (g.2.2.2.2.1 i)
      case sweep w =>
        exact .inr (.inr (.inr ⟨.inl ⟨w, rfl⟩, pays (swept (.inl ⟨w, rfl⟩))⟩))
      case stray kind w =>
        exact .inr (.inr (.inr ⟨.inr ⟨kind, w, rfl⟩, pays (swept (.inr ⟨kind, w, rfl⟩))⟩))
  · exact .inr (.inr (.inr ⟨which, pays paid⟩))

private theorem sweep_lamports_pay (d : Deployment) (l : Ledger) (w : Sweep) (k : Address)
    (dec : applyMoves l (sweepMoves d w) k < l k) : sweepBeneficiaries d w ≠ [] := by
  intro none
  by_cases hu : (w.close && w.mint == d.nativeMint) = true
  · simp [sweepBeneficiaries, hu] at none
  · have ht : w.tokens = 0 := by
      apply Nat.eq_zero_of_not_pos; intro ht; simp [sweepBeneficiaries, hu, ht] at none
    have hc : w.close = false := by
      cases h : w.close <;> simp_all [sweepBeneficiaries]
    simp [sweepMoves, applyMoves, net, ht, hc] at dec

/-- `transfer_debit` for a transfer made only if `c` holds (in `moves`, that the
    mint is wrapped SOL). -/
private theorem native_debit {c : Prop} [Decidable c] {l : Ledger} {mv : Move} {k : Address}
    (dec : applyMoves l (if c then [mv] else []) k < l k) :
    c ∧ mv.src = k ∧ applyMoves l (if c then [mv] else []) k = l k - mv.amount := by
  by_cases native : c
  · simp only [native, ite_true] at dec ⊢
    exact ⟨trivial, transfer_debit dec⟩
  · simp [native, applyMoves, net] at dec

/-- A step that leaves the vault unopened leaves its configuration alone. -/
private theorem unopened_step (step : Step env s e z) :
    z.opened = false → s.opened = false ∧ z.cfg = s.cfg := by
  cases step with | commit _ _ _ _ _ =>
    cases e <;> simp [after, controlAfter]

/-- Before the opening the configuration is empty, so the vault has no sleeves. -/
private theorem unopened_cfg (r : Reach env hist s) : s.opened = false → s.cfg = {} := by
  induction r with
  | nil => intro _; rfl
  | next prev step ih =>
    intro h
    obtain ⟨before, same⟩ := unopened_step step h
    exact same.trans (ih before)

theorem custody_lamport_debit_classified : Claim.custody_lamport_debit_classified := by
  intro env hist s e z k r step custody outside dec
  have pays := pays_creator r step
  cases step with | commit now g runtime funds seq =>
    cases e
    case walletOpen o t =>
      have away := g.2.1.signer
      have none : s.cfg = {} := unopened_cfg r (by simpa using g.1.1)
      have : k ≠ o.signer := by
        rintro rfl
        simp [none, custodyLamports] at custody
        rcases custody with h | h | ⟨a, below, -⟩
        · simp [h] at away
        · simp [h] at away
        · exact absurd below (Nat.not_lt_zero a)
      simp [after, moves, applyMoves, net, Ne.symm this] at dec
      omega
    case withdraw w to t =>
      obtain ⟨-, owner, confirmed⟩ := pays (by simp [beneficiaries])
      obtain ⟨native, src, amt⟩ := native_debit dec
      exact .inl ⟨w, to, t, rfl, owner _ (.head _), confirmed, native, src.symm, amt⟩
    case beginSwap signer p a following to =>
      obtain ⟨native, src, amt⟩ := native_debit dec
      have auth := (begin_authorized r (.commit now g runtime funds seq)).1
      obtain ⟨agent, _, _, _, _, _, hin, _, _⟩ := g
      exact .inr (.inl ⟨signer, p, a, following, to, rfl, agent, auth, native, src.symm.trans hin, amt⟩)
    case executeMove p =>
      obtain ⟨native, src, amt⟩ := native_debit dec
      obtain ⟨_, _, mvk, ⟨tm, hs, _⟩, _, tsl, ne⟩ := g
      exact .inr (.inr (.inl ⟨p, rfl, mvk, approved_by r (.inl hs), native, src.symm, tsl, ne, amt⟩))
    case finishSwap p a route n =>
      obtain ⟨native, src, -⟩ := native_debit dec
      have hout := swap_output r g
      obtain ⟨_, _, ⟨tm, hs⟩, _, outside, _⟩ := g
      refine .inr (.inr (.inr (.inr (.inl ⟨p, a, route, n, rfl, approved_by r (.inl hs),
        (slot_terms r p (.inr ⟨tm, hs⟩)).2.1, fun j hj => outside j (src.trans hj), fun mv hmv => ?_⟩))))
      simp only [moves, native, ite_true, List.mem_singleton] at hmv
      rw [hmv]; exact hout
    case wrap a b n =>
      obtain ⟨_, j, hj, rfl, rfl⟩ := g
      exact .inr (.inr (.inr (.inr (.inr ⟨.inl ⟨_, _, _, rfl⟩,
        fun mv h => ⟨j, hj, by rw [List.mem_singleton.1 h]⟩⟩))))
    case sweepIn a b n =>
      obtain ⟨opened, rfl, rfl⟩ := g
      obtain ⟨o, ok, cfg, _⟩ := opening_checked r opened
      exact .inr (.inr (.inr (.inr (.inr ⟨.inr ⟨_, _, _, rfl⟩,
        fun mv h => ⟨0, cfg ▸ ok.sleeveCount.1, by rw [List.mem_singleton.1 h]; rfl⟩⟩))))
    case deposit src b n m u =>
      obtain ⟨rfl, -⟩ := transfer_debit dec
      exact absurd custody outside
    case sweep w =>
      exact .inr (.inr (.inr (.inl ⟨.inl ⟨w, rfl⟩, pays (sweep_lamports_pay _ _ w k dec)⟩)))
    case stray kind w =>
      exact .inr (.inr (.inr (.inl ⟨.inr (.inl ⟨kind, w, rfl⟩),
        pays (sweep_lamports_pay _ _ w k dec)⟩)))
    case sweepSol w a b i =>
      refine .inr (.inr (.inr (.inl ⟨.inr (.inr ⟨w, a, b, i, rfl⟩), pays fun none => ?_⟩)))
      have zero : a = 0 ∧ b = 0 := by simpa [beneficiaries] using none
      simp [after, moves, applyMoves, net, zero] at dec
    all_goals
      exfalso
      simp [after, moves, applyMoves, net] at dec


/-! ## A run segment with no passkey, funding-wallet or recovery signature -/

def Slot.standing : Slot → List Proposal
  | .approved p _ => [p] | .empty | .pending _ => []
def SaleList.standing : SaleList → List Proposal
  | .approved ps _ => ps | .empty | .pending _ => []

/-- What stands approved: the slot's proposal, and the sales of the list not
    loaded yet. -/
def State.approved (s : State) : List Proposal := s.slot.standing ++ s.sales.standing

namespace Claim

/-- **The most a run without the owner can do.** Take a reachable state
    `s₀` and any run from it in which every accepted event is one the agent
    key or anyone can submit (`Event.agentOrAnyone`: no passkey-signed event
    and no `close`). Then, for every `runtimeOK`, signature relation and
    balances:

    * the committed configuration, funding wallet, enrolled destinations,
      listed mints, action counter, exit target and the opened, confirmed
      and locked flags at the end are those of `s₀`;
    * every `beginSwap`, `finishSwap` and `executeMove` in the segment is of
      a proposal that already stood approved in `s₀` (`State.approved`): the
      one in its slot, or a sale of its approved list not loaded yet. An
      earlier passkey signature in the history before the segment approved
      it with exactly these terms. If nothing stands approved in `s₀`,
      the segment contains no begin, no finish and no move;
    * the segment contains at most as many begins, and at most as many
      finishes and moves (`Event.executed` counts both), as proposals stood
      approved in `s₀`: one for a proposal approved alone, and never more
      than eight;
    * if no exit was started before the segment, the only events in it that
      pay anyone are `stray` sweeps.

    Not claimed: that no payout occurs. `stray` (and, once an exit is set,
    `sweep` and `sweepSol`) needs no signature in the model and can move
    vault-held balances; the certified `payout_to_confirmed_wallet` says
    every beneficiary of those is the funding wallet. Balances are covered
    by the two debit claims, the second of which needs `OutsideFunded`. -/
def agent_only_segment : Prop :=
  ∀ {env : Env} {hist seg : List Event} {s₀ z : State},
    Reach env hist s₀ → Run (Step env) s₀ seg z →
    (∀ e ∈ seg, e.agentOrAnyone = true) →
      (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
        z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
        z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
      (∀ signer p a following to, Event.beginSwap signer p a following to ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p a route n, Event.finishSwap p a route n ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (∀ p, Event.executeMove p ∈ seg →
        p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist) ∧
      (seg.filterMap Event.begun).length ≤ s₀.approved.length ∧
      (seg.filterMap Event.executed).length ≤ s₀.approved.length ∧
      s₀.approved.length ≤ 8 ∧
      (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries env.deployment e ≠ [] →
        ∃ kind w, e = .stray kind w)

end Claim

private def Event.swapProposal : Event → Option Proposal
  | .beginSwap _ p .. => some p
  | .finishSwap p .. => some p
  | .executeMove p => some p
  | _ => none

/-- What stands approved and is not begun: all of it, less the slot's proposal
    while its swap is open. -/
private def startable (s : State) : List Proposal :=
  if s.swap = none then s.approved else s.sales.standing

/-- Each step begins and executes only what stands approved, uses it up, and
    adds to it only what a passkey signature approves. -/
private theorem approved_step (step : Step env s e z) :
    (e.begun.toList.length + (startable z).length ≤ (startable s).length + e.approvals.length) ∧
    (e.executed.toList.length + z.approved.length ≤ s.approved.length + e.approvals.length) ∧
    (e.approvals = [] → ∀ p ∈ z.approved, p ∈ s.approved) ∧
    ∀ p, e.swapProposal = some p → p ∈ s.approved := by
  cases step with | commit now g runtime funds seq =>
    cases e <;> simp only [Event.begun, Event.executed, Event.approvals, Event.swapProposal,
      startable, State.approved, after, controlAfter]
    case deposit =>
      exact ⟨Nat.le_of_eq (Nat.zero_add _), Nat.le_of_eq (Nat.zero_add _), fun _ _ h => h, fun _ h => by cases h⟩
    case finishSwap p a route n =>
      obtain ⟨_, _, ⟨tm, hs⟩, _, _, saved, hsw, _⟩ := g
      simp [Slot.standing, hs, hsw, Nat.add_comm]
      exact fun _ => .inr
    all_goals have none := no_open_swap seq (by simp) (by simp)
    case beginSwap signer p a following to =>
      obtain ⟨_, _, _, ⟨tm, hs, _⟩, _⟩ := g
      simp [Slot.standing, hs, none, Nat.add_comm]
    case executeMove p =>
      obtain ⟨_, _, _, ⟨tm, hs, _⟩, _⟩ := g
      simp [Slot.standing, hs, none, Nat.add_comm]
      exact fun _ => .inr
    case unlist i m t =>
      rcases s.slot.unlist_or i m with h | h <;> rcases s.sales.unlist_or i m with h' | h' <;>
        simp +contextual [h, h', none, Slot.standing, SaleList.standing]
    case approve p t => simp [Slot.standing, g.2.1, none, Nat.add_comm]
    case approveSales ps t => simp +contextual [SaleList.standing, g.2.1, none]
    case loadSale signer p =>
      obtain ⟨_, _, _, empty, ps, tm, hs, mem, _⟩ := g
      have less := filter_shorter mem
      have rest : ((SaleList.approved ps tm).without p.seq).standing = ps.filter (·.seq != p.seq) := by
        simp only [SaleList.without]; split <;> simp_all [SaleList.standing]
      simp only [empty, hs, SaleList.load, none, rest, ite_true]
      simp only [Slot.standing, SaleList.standing, List.singleton_append, List.nil_append,
        List.length_cons, List.length_nil, Option.toList]
      refine ⟨by omega, by omega, fun _ q h => ?_, by simp⟩
      rcases List.mem_cons.1 h with rfl | h
      · exact mem
      · exact (List.mem_filter.1 h).1
    all_goals simp [Slot.standing, SaleList.standing, none]

/-- Every event of a segment without the owner, seen from its first state. -/
private def segInv (d : Deployment) (s₀ : State) (seg : List Event) (z : State) : Prop :=
  (z.cfg = s₀.cfg ∧ z.creator = s₀.creator ∧ z.destinations = s₀.destinations ∧
    z.listed = s₀.listed ∧ z.counter = s₀.counter ∧ z.opened = s₀.opened ∧
    z.confirmed = s₀.confirmed ∧ z.locked = s₀.locked ∧ z.exitTo = s₀.exitTo) ∧
  (∀ e ∈ seg, ∀ p, e.swapProposal = some p → p ∈ s₀.approved) ∧
  (s₀.exitTo = none → ∀ e ∈ seg, beneficiaries d e ≠ [] → ∃ kind w, e = .stray kind w) ∧
  (∀ p ∈ z.approved, p ∈ s₀.approved) ∧
  (seg.filterMap Event.begun).length + (startable z).length ≤ (startable s₀).length ∧
  (seg.filterMap Event.executed).length + z.approved.length ≤ s₀.approved.length

private theorem emitted (f : Event → Option Nat) (e : Event) (seg : List Event) :
    ((e :: seg).filterMap f).length = (f e).toList.length + (seg.filterMap f).length := by
  cases h : f e <;> simp [h]; omega

private theorem seg_step (step : Step env s e z) (ok : e.agentOrAnyone = true)
    (inv : segInv env.deployment s₀ seg s) : segInv env.deployment s₀ (e :: seg) z := by
  obtain ⟨fixed, swaps, pays, sub, begun, executed⟩ := inv
  obtain ⟨b, x, stays, here⟩ := approved_step step
  have unsigned : e.approvals = [] := by cases e <;> first | rfl | cases ok
  simp only [unsigned, List.length_nil, Nat.add_zero] at b x
  have exitFixed : s.exitTo = s₀.exitTo := fixed.2.2.2.2.2.2.2.2
  refine ⟨?_, ?_, ?_, fun p h => sub p (stays unsigned p h), ?_, ?_⟩
  · cases step
    cases e <;> first | (cases ok; done) | exact fixed
  · intro e' mem p h
    rcases List.mem_cons.mp mem with rfl | old
    · exact sub p (here p h)
    · exact swaps e' old p h
  · intro h0 e' mem paid
    rcases List.mem_cons.mp mem with rfl | old
    · rw [h0] at exitFixed
      cases step with | commit now g =>
        cases e' <;> first | (cases ok; done) | exact ⟨_, _, rfl⟩ | (simp [beneficiaries] at paid; done) | skip
        case sweep w => rw [g.1] at exitFixed; cases exitFixed
        case sweepSol w a b i => rw [g.1] at exitFixed; cases exitFixed
    · exact pays h0 e' old paid
  · rw [emitted]; omega
  · rw [emitted]; omega

theorem agent_only_segment : Claim.agent_only_segment := by
  intro env hist seg s₀ z r run ok
  have inv : segInv env.deployment s₀ seg z := by
    induction run with
    | nil => exact ⟨⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩, by simp, by simp, by simp, by simp, by simp⟩
    | next prev step ih =>
      exact seg_step step (ok _ (.head _)) (ih (fun e mem => ok e (.tail _ mem)))
  obtain ⟨fixed, swaps, pays, _, begun, executed⟩ := inv
  have signed : ∀ p ∈ s₀.approved, p ∈ s₀.approved ∧ ApprovedBy env s₀.cfg p hist := by
    intro p h
    refine ⟨h, ?_⟩
    rcases List.mem_append.1 h with h | h
    · cases hs : s₀.slot with
      | approved q tm => rw [hs] at h; cases List.mem_singleton.1 h; exact approved_by r (.inl hs)
      | _ => simp [hs, Slot.standing] at h
    · cases hs : s₀.sales with
      | approved ps tm => rw [hs] at h; exact approved_by r (.inr ⟨ps, hs, h⟩)
      | _ => simp [hs, SaleList.standing] at h
  have fewer : (startable s₀).length ≤ s₀.approved.length := by
    simp only [startable]; split
    · exact Nat.le_refl _
    · simp [State.approved]
  have eight : s₀.approved.length ≤ 8 := by
    refine Nat.le_trans ?_ (held_terms r).2.2
    simp only [State.approved, State.held, List.length_append]
    exact Nat.add_le_add (by cases s₀.slot <;> simp [Slot.held, Slot.standing])
      (by cases s₀.sales <;> simp [SaleList.held, SaleList.standing])
  exact ⟨fixed, fun _ p _ _ _ mem => signed p (swaps _ mem p rfl),
    fun p _ _ _ mem => signed p (swaps _ mem p rfl), fun p mem => signed p (swaps _ mem p rfl),
    by omega, by omega, eight, pays⟩


/-! ## Counting begins against approvals -/

namespace Claim

/-- **No more swaps than approved proposals.** In any reachable history the
    number of accepted `beginSwap` events is at most the number of proposals
    the passkey approved: one for each accepted `approve`, and the length of
    the list for each accepted `approveSales` (at most eight, by
    `sales_only_sell`), each of which carried a passkey signature over all of
    them (`passkey_events_signed`). With `begun_proposals_unique` and
    `sleeve_token_debit_classified` this bounds the total the agent can ever
    take out through swaps: at most one debit per approved proposal, each of
    exactly the amount that proposal names.

    Not claimed: that every approval is used, or anything about what the
    route returns (see `swap_round_trip`). -/
def begins_bounded_by_approvals : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    (hist.filterMap Event.begun).length ≤ (hist.flatMap Event.approvals).length

end Claim

theorem begins_bounded_by_approvals : Claim.begins_bounded_by_approvals := by
  intro env hist s r
  suffices h : (hist.filterMap Event.begun).length + (startable s).length ≤
      (hist.flatMap Event.approvals).length by omega
  induction r with
  | nil => simp [startable, State.approved, Slot.standing, SaleList.standing, initial]
  | @next past a e b prev step ih =>
    have := (approved_step step).1
    rw [emitted, List.flatMap_cons, List.length_append]
    omega


/-! ## A second limit of the model: a swap's output paid from the sleeve's own SOL -/

namespace SelfFunded
open Example

/-- Sell 50 units of the listed token (mint 12) for at least 1,000 lamports
    of wrapped SOL (mint 8). -/
def sale : Proposal := ⟨1, 12, 8, 6, 9, 50, 1000, 1, 50, 1, 1, false⟩
def swapAccounts : SwapAccounts := ⟨2, 322, 201⟩
def world : Env := { Example.env with
  initialTokens := fun _ _ => 0
  signed := fun k m => k = 42 ∧ m ∈
    [⟨1, 1, 2, 14, t0, .confirm 100 11⟩, ⟨1, 1, 2, 2, t1, .approve sale⟩] }

def tokensIn := Event.deposit 99 322 0 12 50
def solAtSleeve := Event.deposit 99 101 1000 8 1000
def beginSale := Event.beginSwap 9 sale swapAccounts (some (5, swapAccounts)) executorAccount
def finishSale := Event.finishSwap sale swapAccounts 101 1000

def s₁ := after deployment 0 (initial world) (.walletOpen opening t0)
def s₂ := after deployment 0 s₁ tokensIn
def s₃ := after deployment 0 s₂ solAtSleeve
def s₄ := after deployment 1 s₃ (.record 9 sale)
def s₅ := after deployment 2 s₄ (.approve sale t1)
def s₆ := after deployment 3 s₅ beginSale
def s₇ := after deployment 3 s₆ finishSale
end SelfFunded

namespace Claim

/-- **A limit of the model: the route source is not kept away from the
    vault's own accounts.** `finishSwap` requires the route source to
    differ from every sleeve's account for the output mint, but not from the
    vault account, the intake or a sleeve's authority address, and `deposit` can credit wrapped-SOL
    units at any address. In this trace of the model sleeve 1's authority
    (address 101) holds 1,000 lamports and is credited 1,000 wrapped units by a
    `deposit`; the agent begins an approved sale of 50 token units, which
    leave the sleeve's token account (322) for the executor's account (16);
    the finish names the sleeve authority as the route source and is
    accepted, moving the sleeve's own 1,000 lamports into the wrapped
    account (201). The approved minimum is met, yet nothing arrived from
    outside after the begin.

    So in the model `swap_round_trip`'s "output rose by at least the
    minimum" does not by itself mean the vault's accounts as a whole gained
    that much. The step that makes this possible, wrapped units credited at
    the sleeve authority's address, stands for nothing a token program does
    (that address is not a token account); the model does not rule it out
    because it does not type its addresses. This is a statement about the
    model, not about the program. -/
def swap_output_from_custody : Prop :=
  ∃ z, Reach SelfFunded.world
      [.finishSwap SelfFunded.sale ⟨2, 322, 201⟩ 101 1000,
       .beginSwap 9 SelfFunded.sale ⟨2, 322, 201⟩ (some (5, ⟨2, 322, 201⟩)) ⟨16, 9, {}⟩,
       .approve SelfFunded.sale Example.t1, .record 9 SelfFunded.sale,
       .deposit 99 101 1000 8 1000, .deposit 99 322 0 12 50,
       .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.sleeveAt 1 = 101 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 12 322 = 0 ∧ z.tokens 12 16 = 50 ∧
    z.lamports 101 = 0 ∧ z.lamports 201 = 1000 ∧ z.tokens 8 201 = 1000

end Claim

open SelfFunded Example in
/-- The balance checks of the sale's begin and finish: unfold the transfers,
    then compute. -/
local macro "funded_swap" : tactic =>
  `(tactic| (simp +decide only [balancesOK, beginSale, finishSale, moves, tokenTransfer,
    wrappedCredit, funded, sale, swapAccounts, world, Example.env, deployment, executorAccount,
    ↓reduceIte]; try decide))

open SelfFunded Example in
theorem swap_output_from_custody : Claim.swap_output_from_custody := by
  have c₁ : Step world (initial world) (.walletOpen opening t0) s₁ :=
    .commit 0 (by
      refine ⟨by decide, ?_, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify world; decide) trivial
      (by unfold balancesOK; dsimp [moves, funded, tokenTransfer, wrappedCredit]; decide)
      (.inl rfl)
  have c₂ : Step world s₁ tokensIn s₂ :=
    .commit 0 trivial trivial
      (by unfold balancesOK tokensIn; dsimp [tokenTransfer, wrappedCredit]; decide)
      (.inl rfl)
  have c₃ : Step world s₂ solAtSleeve s₃ :=
    .commit 0 trivial trivial
      (by unfold balancesOK solAtSleeve; dsimp [tokenTransfer, wrappedCredit]; decide)
      (.inl rfl)
  have c₄ : Step world s₃ (.record 9 sale) s₄ :=
    .commit 1 (by
      simp only [Allowed, Active, free, s₃, s₂, s₁, tokensIn, solAtSleeve, after, controlAfter]
      decide) trivial (by trivial) (.inl rfl)
  have c₅ : Step world s₄ (.approve sale t1) s₅ :=
    .commit 2 (by unfold Allowed Active verify world; decide) trivial (by trivial) (.inl rfl)
  have c₆ : Step world s₅ beginSale s₆ :=
    .commit 3 (by
      refine ⟨rfl, rfl, rfl, ⟨2, rfl, ?_, ?_⟩, rfl, rfl, rfl, rfl, by decide⟩ <;> decide)
      trivial (by funded_swap) (.inl rfl)
  have c₇ : Step world s₆ finishSale s₇ :=
    .commit 3 ⟨rfl, rfl, ⟨2, rfl⟩, by decide,
      fun j => by by_cases hj : j = 0 <;> simp [holding, world, Example.env, deployment, sale, hj] <;> exact Nat.ne_of_lt (Nat.lt_of_lt_of_le (by decide) (Nat.le_add_right 200 j)),
      snapshot s₅ sale swapAccounts,
      rfl, rfl, by decide, by decide⟩ trivial (by funded_swap)
      (.inr (.inl ⟨_, _, _, _, rfl⟩))
  exact ⟨s₇, ((((((Run.nil.next c₁).next c₂).next c₃).next c₄).next c₅).next c₆).next c₇,
    rfl, rfl, by decide, by decide, by decide, by decide, by decide⟩

end Vault
