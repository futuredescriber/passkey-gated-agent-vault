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

end Vault
