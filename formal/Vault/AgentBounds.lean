import Vault.Safety
import Vault.Replay
import Vault.Witness

/-!
# What the agent key can do on its own

Theorems about the hand-written model in `Vault/Model.lean`, not about the
deployed binary. Each public theorem `foo` proves a separately stated
proposition `Claim.foo`.

Events are sorted by what their guard (`Allowed`) demands:

* passkey-signed (`Event.passkeySigned`): `walletOpen`, `enroll`, `approve`,
  `withdraw`, `exit`, `lock`. Their guard contains `verify`, which asks the
  environment's signature relation for a message under the committed
  credential and consumes one action counter.
* agent-signed: `record`, `cancel`, `beginSwap` (the guard compares the
  signer with the configured agent key).
* funding-wallet or recovery-key signed: `close`.
* anyone: `finishSwap`, `sweep`, `sweepSol`, `stray`, `wrap`, `sweepIn`, and
  the outside `deposit`. `invalid` never steps.

`Event.agentOrAnyone` is everything except the passkey-signed events and
`close`: what the agent key, or no key at all, can get accepted.
-/

namespace Vault
open Spec

/-- The events whose guard demands a passkey signature (`verify`). -/
def Event.passkeySigned : Event → Bool
  | .walletOpen .. | .enroll .. | .approve .. | .withdraw .. | .exit .. | .lock _ => true
  | _ => false

/-- The events that need neither a passkey signature nor the funding
    wallet's or recovery key's signature: the agent's own instructions and
    the ones anyone can submit. -/
def Event.agentOrAnyone : Event → Bool
  | .walletOpen .. | .enroll .. | .approve .. | .withdraw .. | .exit .. | .lock _ => false
  | .close _ => false
  | _ => true

/-- The proposal sequence number a `beginSwap` starts executing. -/
def Event.begun : Event → Option Nat
  | .beginSwap _ p .. => some p.seq
  | _ => none

/-- The accounts whose lamports the vault holds: the vault account, the
    sleeve and intake authorities, and the sleeve's wrapped-SOL account. -/
def custodyLamports (d : Deployment) : List Address :=
  [d.vault, d.sleeve, d.intake, d.wrapped]

/-- The side condition the model's `deposit` event leaves to its reader: the
    lamports it moves come from an account outside the vault's custody. -/
def OutsideFunded (d : Deployment) : Event → Prop
  | .deposit src .. => src ∉ custodyLamports d
  | _ => True

/-- The environment with every signature removed. -/
def Env.unsignedWorld (env : Env) : Env := { env with signed := fun _ _ => False }

namespace Claim

/-- **Which events need the passkey.** For one accepted step:

    * if the event is passkey-signed, the environment's signature relation
      holds for a message under the credential committed after the step,
      bound to this network, program and vault, carrying the vault's current
      action counter, and the step consumes that counter;
    * if it is not, the very same step is accepted in the world where the
      signature relation is empty, so no signature was looked at.

    Not claimed: that the signature relation matches real WebAuthn
    verification (the environment supplies it), or who holds the passkey. -/
def passkey_events_signed : Prop :=
  ∀ {env : Env} {s : State} {e : Event} {z : State}, Step env s e z →
    (e.passkeySigned = true →
      ∃ kind t payload,
        env.signed z.cfg.credential
          ⟨z.cfg.network, env.deployment.program, env.deployment.vault, kind, t, payload⟩ ∧
        e.counterUsed = some t.counter ∧ t.counter = s.counter ∧ z.counter = s.counter + 1) ∧
    (e.passkeySigned = false → Step env.unsignedWorld s e z)

/-- **No passkey event without a signature.** With an empty signature
    relation no passkey-signed event is ever accepted, in any state, for any
    `runtimeOK` and any balances. -/
def passkey_events_need_signature : Prop :=
  ∀ {env : Env} {s : State} {e : Event} {z : State},
    Step env.unsignedWorld s e z → e.passkeySigned = false

/-- **The agent cannot change where money goes.** An accepted step whose
    event is not passkey-signed leaves the committed configuration (which
    holds the credential, agent and recovery keys), the funding wallet, the
    enrolled destinations, the listed mints, the action counter and the
    opened, confirmed and locked flags exactly as they were. The exit target
    also stays, with one exception: `close`, which the guard accepts only
    from the funding wallet or the recovery key, only when no exit is set,
    and which sets the target to the funding wallet.

    Not claimed: anything about balances (see the debit claims). -/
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
    recovery key, the vault, the sleeve and the intake, and the agent key
    differs from the recovery key; so a `close` is never signed by the agent
    key. Opening checks these exclusions once and nothing changes them. -/
def agent_key_distinct : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s → s.opened = true →
    s.creator ∉ [0, env.deployment.intake, env.deployment.vault, env.deployment.sleeve,
      s.cfg.recovery, s.cfg.agent] ∧ s.cfg.agent ∉ [0, s.cfg.recovery] ∧
    ∀ signer z, Step env s (.close signer) z → signer ≠ s.cfg.agent

end Claim

theorem passkey_events_signed : Claim.passkey_events_signed := by
  intro env s e z step
  cases step with | commit now g runtime funds seq =>
    refine ⟨fun h => ?_, fun h => ?_⟩
    · cases e <;> first | (cases h; done) | skip
      case walletOpen o t => exact ⟨14, t, _, g.2.2.2.1, rfl, g.2.2.2.2.1, rfl⟩
      case enroll m t => exact ⟨13, t, _, g.2.2.2.2.2.1, rfl, g.2.2.2.2.2.2.1, rfl⟩
      case approve p t => exact ⟨2, t, _, g.2.2.2.1, rfl, g.2.2.2.2.1, rfl⟩
      case withdraw w to t => exact ⟨3, t, _, g.2.2.2.2.1, rfl, g.2.2.2.2.2.1, rfl⟩
      case exit w t => exact ⟨_, t, _, g.2.1, rfl, g.2.2.1, rfl⟩
      case lock t => exact ⟨6, t, _, g.2.2.1, rfl, g.2.2.2.1, rfl⟩
    · cases e <;> first | (cases h; done) | skip
      all_goals exact Step.commit (env := env.unsignedWorld) now g runtime funds seq

theorem passkey_events_need_signature : Claim.passkey_events_need_signature := by
  intro env s e z step
  cases step with | commit now g runtime funds seq =>
    cases e <;> first
      | rfl
      | (simp [Allowed, verify, Env.unsignedWorld] at g)

theorem unsigned_step_keeps_routing : Claim.unsigned_step_keeps_routing := by
  intro env s e z step h
  cases step with | commit now g runtime funds seq =>
    cases e <;> first | (cases h; done) | skip
    case close signer =>
      exact ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, .inr ⟨signer, rfl, g.2.2.2, g.2.2.1, rfl⟩⟩
    all_goals exact ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, .inl rfl⟩

private theorem roles (r : Reach env hist s) : s.opened = true →
    s.creator ∉ [0, env.deployment.intake, env.deployment.vault, env.deployment.sleeve,
      s.cfg.recovery, s.cfg.agent] ∧ s.cfg.agent ∉ [0, s.cfg.recovery] := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e
      case walletOpen o t => exact fun _ => ⟨g.2.1.signer, g.2.1.agent⟩
      all_goals exact ih

theorem agent_key_distinct : Claim.agent_key_distinct := by
  intro env hist s r opened
  obtain ⟨creator, agent⟩ := roles r opened
  refine ⟨creator, agent, ?_⟩
  intro signer z step
  cases step with | commit now g runtime funds seq =>
    simp only [List.mem_cons, List.not_mem_nil, or_false, not_or] at creator agent
    rcases g.2.2.2 with rfl | rfl
    · exact creator.2.2.2.2.2
    · exact fun h => agent.2 h.symm


/-! ## Approvals cannot be stretched, and a swap is bounded by its approval -/

/-- The record guard's terms for whichever proposal sits in the slot. -/
private theorem slot_terms (r : Reach env hist s) :
    ∀ p, (s.slot = .pending p ∨ ∃ tm, s.slot = .approved p tm) →
      p.input ≠ p.output ∧ p.seq = s.seq := by
  induction r with
  | nil => intro p h; simp [initial] at h
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> intro p h <;> simp only [after, controlAfter] at h ⊢
      case record signer q =>
        have : q = p := by simpa using h
        subst this
        exact ⟨g.2.2.2.2.2.2.2.1, rfl⟩
      case approve q t =>
        have : q = p := by simpa using h
        subst this
        exact ih q (.inl g.2.1)
      all_goals first
        | exact ih p h
        | (simp at h; done)

/-- The approved proposal in the slot was approved by an earlier passkey
    signature, at a step time no later than its approve-by time and its
    ticket's expiry. -/
private theorem approval_window (r : Reach env hist s) :
    ∀ p atTime, s.slot = .approved p atTime →
      ∃ t, Event.approve p t ∈ hist ∧ env.signed s.cfg.credential
        ⟨s.cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩ ∧
        atTime ≤ p.approveBy ∧ atTime ≤ t.expires := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [after, controlAfter] <;> intro p tm eq <;> try contradiction
      case approve q t =>
        cases eq
        exact ⟨t, .head _, g.2.2.2.1, g.2.2.1, g.2.2.2.2.2.2.1⟩
      all_goals
        obtain ⟨t, mem, sig, by1, by2⟩ := ih _ _ eq
        exact ⟨t, .tail _ mem, sig, by1, by2⟩

/-- While a swap is open the slot holds its approved proposal and the saved
    accounts are the sleeve's accounts for the proposal's two mints. -/
private theorem open_swap (r : Reach env hist s) :
    ∀ saved, s.swap = some saved →
      ∃ p tm, s.slot = .approved p tm ∧
        saved.accounts.input = treasury env.deployment p.input ∧
        saved.accounts.output = treasury env.deployment p.output := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> intro saved h <;> simp only [after, controlAfter] at h ⊢
      case beginSwap signer p a following to =>
        obtain ⟨_, _, _, ⟨tm, hs, _⟩, _, _, hin, hout, _⟩ := g
        cases h
        exact ⟨p, tm, hs, hin, hout⟩
      case deposit => exact ih saved h
      all_goals first
        | (cases h; done)
        | (rcases seq with sn | ⟨_, _, _, _, eq⟩ | ⟨_, _, _, _, _, eq⟩
           · rw [sn] at h; cases h
           · cases eq
           · cases eq)

private theorem fresh_trace (r : Reach env hist s) (emit : Event → Option Nat) (bound : State → Nat)
    (law : ∀ {past a e b}, Reach env past a → Step env a e b →
      bound a ≤ bound b ∧ ∀ n, emit e = some n → bound a ≤ n ∧ n < bound b) :
    (hist.filterMap emit).Nodup ∧ ∀ n ∈ hist.filterMap emit, n < bound s := by
  induction r with
  | nil => simp
  | @next past a e b prev step ih =>
    obtain ⟨mono, advance⟩ := law prev step
    cases he : emit e with
    | none =>
      simp only [List.filterMap_cons, he]
      exact ⟨ih.1, fun n hn => Nat.lt_of_lt_of_le (ih.2 n hn) mono⟩
    | some v =>
      obtain ⟨lo, hi⟩ := advance _ he
      simp only [List.filterMap_cons, he, List.nodup_cons, List.mem_cons]
      exact ⟨⟨fun mem => Nat.not_lt_of_le lo (ih.2 v mem), ih.1⟩, fun n hn => by
        rcases hn with rfl | old
        · exact hi
        · exact Nat.lt_of_lt_of_le (ih.2 n old) mono⟩

private def beginFrontier (s : State) : Nat :=
  s.seq + if s.swap ≠ none ∨ s.slot = .empty then 1 else 0

namespace Claim

/-- **An approval is begun at most once.** In any reachable history the
    sequence numbers of the proposals that `beginSwap` started are pairwise
    different. Together with the certified `begin_authorized` (each begin's
    proposal, with all its terms including the sequence number, was approved
    by an earlier passkey signature) this means one signature starts at most
    one swap. Unlike `executed_proposals_unique`, which counts finishes, this
    also covers a history that ends at a begin. -/
def begun_proposals_unique : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State},
    Reach env hist s → (hist.filterMap Event.begun).Nodup

/-- **A begin is inside the approval's window.** An accepted `beginSwap` of
    proposal `p` was let through at a clock reading `now` (the one its
    `runtimeOK` check saw) for which some earlier accepted, passkey-signed
    `approve p t` exists with `now ≤ p.approveBy + window` and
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
        Event.approve p t ∈ hist ∧
        env.signed s.cfg.credential
          ⟨s.cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩ ∧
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
    than `p.minOut`. Nothing is said about prices or whether the minimum was
    adequate, or about the lamport side of a wrapped-SOL leg. -/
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

theorem begun_proposals_unique : Claim.begun_proposals_unique := by
  intro env hist s r
  apply (fresh_trace r Event.begun beginFrontier ?_).1
  intro past a e b prev step
  have terms := slot_terms prev
  cases step with | commit now g runtime funds seq =>
    cases e <;> simp only [Event.begun, beginFrontier, after, controlAfter]
    case beginSwap signer p acc following to =>
      obtain ⟨_, _, _, ⟨tm, hs, _⟩, _⟩ := g
      have none : a.swap = none := by
        rcases seq with sn | ⟨_, _, _, _, eq⟩ | ⟨_, _, _, _, _, eq⟩
        · exact sn
        · cases eq
        · cases eq
      have cur := (terms p (.inr ⟨tm, hs⟩)).2
      simp [none, hs, cur]
    case walletOpen o t => simp [g.1.2.2.1]; split <;> omega
    case record signer p => simp [g.2.2.2.1]; split <;> split <;> omega
    case finishSwap p acc route n =>
      obtain ⟨saved, hsw, _⟩ := g.2.2.2.2
      simp [hsw]
    case approve p t => simp [g.2.1]
    all_goals
      refine ⟨?_, fun n h => by cases h⟩
      first
        | exact Nat.le_refl _
        | (split <;> simp)

theorem begin_within_window : Claim.begin_within_window := by
  intro env hist s signer p a following to z r step
  cases step with | commit now g runtime funds seq =>
    obtain ⟨_, _, _, ⟨tm, hs, _, live⟩, _⟩ := g
    obtain ⟨t, mem, sig, by1, by2⟩ := approval_window r p tm hs
    exact ⟨now, t, runtime, mem, sig, by omega, by omega⟩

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
    have mints : p.input ≠ p.output := (distinct (.inr ⟨tm, hs⟩)).1
    obtain ⟨sw, sl, deps, mono, same⟩ := open_segment run (snapshot s₀ p a) rfl nofin
    cases finish with | commit now₂ g₂ _ funds₂ _ =>
      obtain ⟨_, _, ⟨tm', hs'⟩, away, saved, hsaved, hacc, hinput, houtput⟩ := g₂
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

end Vault
