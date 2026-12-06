import Vault.Model

namespace Vault
open Spec
namespace Example
def cfg : Config := ⟨100, 1, 42, 9, 10, 60, false, [12], .receipt⟩
def deployment : Deployment := ⟨1, 2, 3, 4, 5, 6, 7, 8, cfg, 1000000, 6000000, 800000, (· + 1), (fun m => m == 12 || m == 13),
  by decide, by decide, by decide, by decide⟩
def opening : Opening := ⟨cfg, 11, 6, 7, 1000000, 10000, 60000000, 6000000, 800000⟩
def proposal : Proposal := ⟨1, 8, 12, 9, 6, 1000, 60, 1, 50⟩
def request : Withdrawal := ⟨11, 12, 6, 20⟩
def accounts : SwapAccounts := ⟨2, 5, 13⟩
def t0 : Ticket := ⟨0, 40⟩
def t1 : Ticket := ⟨1, 40⟩
def t2 : Ticket := ⟨2, 40⟩
def signatures : List Message :=
  [⟨1, 1, 2, 11, t0, .confirm 100 11⟩, ⟨1, 1, 2, 2, t1, .approve proposal⟩,
   ⟨1, 1, 2, 3, t2, .withdraw request⟩]
def env : Env := {
  deployment
  initialLamports := fun a => if a = deployment.intake then 60000000 else 0
  initialTokens := fun mint a => if mint = proposal.output ∧ a = 14 then 65 else 0
  signed := fun k m => k = 42 ∧ m ∈ signatures
  runtimeOK := fun _ _ _ => True
}

def beginTrade := Event.beginSwap 9 proposal accounts (some (5, accounts))
def finishTrade := Event.finishSwap proposal accounts 14 65
def events : List Event :=
  [.opening opening, .confirm 11 42 t0, .record 9 proposal, .approve proposal t1,
   beginTrade, finishTrade, .withdraw request 11 t2, .close 10]

def opened := after deployment 0 (initial env) (.opening opening)
def confirmed := after deployment 1 opened (.confirm 11 42 t0)
def recorded := after deployment 1 confirmed (.record 9 proposal)
def approved := after deployment 2 recorded (.approve proposal t1)
def begun := after deployment 3 approved beginTrade
def settled := after deployment 3 begun finishTrade
def withdrawn := after deployment 4 settled (.withdraw request 11 t2)
def closed := after deployment 5 withdrawn (.close 10)
end Example

open Example

local macro "funded_step" : tactic =>
  `(tactic| (simp +decide only [balancesOK, env, moves, allocation, tokenTransfer, wrappedCredit,
    funded, beginTrade, finishTrade, proposal, deployment, request, ↓reduceIte]; try decide))

theorem positive_reachability :
    ∃ z, Reach env events.reverse z ∧ events.flatMap Event.tags = [21,24,1,3,4,5,7,26] ∧
      z.confirmed ∧ z.exitTo = some 11 ∧ z.counter = 3 ∧ z.seq = 1 ∧
      z.tokens 8 5 = 49189000 ∧ z.tokens 12 13 = 45 ∧ z.tokens 12 11 = 20 ∧
      z.lamports 3 = 0 ∧ z.lamports 5 = 49989000 := by
  have c₀ : Step env (initial env) (.opening opening) opened :=
    .commit 0 (by
      constructor
      · decide
      · constructor <;> decide) trivial (by funded_step) (.inl rfl)
  have c₁ : Step env opened (.confirm 11 42 t0) confirmed :=
    .commit 1 (by unfold Allowed verify env; decide) trivial (by funded_step) (.inl rfl)
  have c₂ : Step env confirmed (.record 9 proposal) recorded :=
    .commit 1 (by simp only [Allowed, Active, free, confirmed, opened, after, controlAfter]; decide) trivial (by funded_step) (.inl rfl)
  have c₃ : Step env recorded (.approve proposal t1) approved :=
    .commit 2 (by unfold Allowed Active verify env; decide) trivial (by funded_step) (.inl rfl)
  have c₄ : Step env approved beginTrade begun :=
    .commit 3 (by
      refine ⟨rfl, rfl, rfl, ⟨2, rfl, ?_, ?_⟩, rfl, rfl, rfl, rfl, by decide⟩ <;> decide)
      trivial (by funded_step) (.inl rfl)
  have c₅ : Step env begun finishTrade settled :=
    .commit 3 ⟨rfl, rfl, ⟨2, rfl⟩, by decide, snapshot approved proposal accounts,
      rfl, rfl, by decide, by decide⟩ trivial (by funded_step) (.inr ⟨_, _, _, _, rfl⟩)
  have c₆ : Step env settled (.withdraw request 11 t2) withdrawn :=
    .commit 4 (by unfold Allowed verify env; decide) trivial (by funded_step) (.inl rfl)
  have c₇ : Step env withdrawn (.close 10) closed :=
    .commit 5 ⟨rfl, rfl, rfl, Or.inr rfl⟩ trivial (by funded_step) (.inl rfl)
  exact ⟨closed, ((((((((Run.nil.next c₀).next c₁).next c₂).next c₃).next c₄).next c₅).next c₆).next c₇),
    rfl, rfl, rfl, rfl, rfl, by decide, by decide, by decide, by decide, by decide⟩

/-- Even with arbitrary signature evidence, both withdrawals fail the balance check. -/
theorem overdraw_rejected (amount : Nat) (tooLarge : 65 < amount) :
    ∀ sig t z, ¬ Step { env with signed := sig } settled
      (.withdraw { request with amount } 11 t) z := by
  intro sig t z step
  cases step with | commit _ _ _ funds _ =>
    have enough : (amount : Int) ≤ settled.tokens 12 13 := funds.2.1.1.2.1
    have balance : settled.tokens 12 13 = 65 := by decide
    omega

/-- One wallet signature and one later enrollment, followed by a key exit. -/
theorem wallet_enrollment_reachable :
    ∃ (world : Env) (o : Opening) (z : State),
      Reach world [.close o.signer, .enroll 13 t1, .walletOpen o t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed = [12,13] ∧ z.counter = 2 := by
  let config := { cfg with hash := 101, expandable := true, openingMode := .wallet }
  let d := { deployment with committedSetup := config }
  let o := { opening with cfg := config, signer := 11, refund := 0 }
  let world : Env := { env with
    deployment := d
    initialLamports := fun a => if a = 11 then 60000000 else 0
    signed := fun k m => k = config.credential ∧ m ∈
      [⟨1,1,2,14,t0,.confirm 101 11⟩, ⟨1,1,2,13,t1,.addMint 13⟩] }
  let a := after d 0 (initial world) (.walletOpen o t0)
  let b := after d 1 a (.enroll 13 t1)
  have openingStep : Step world (initial world) (.walletOpen o t0) a :=
    .commit 0 (by
      refine ⟨by decide, ?_, rfl, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify; decide) trivial (by unfold balancesOK; dsimp [moves, funded, tokenTransfer, wrappedCredit]; decide) (.inl rfl)
  have add : Step world a (.enroll 13 t1) b :=
    .commit 1 (by unfold Allowed Active verify; decide) trivial (by trivial) (.inl rfl)
  have close : Step world b (.close o.signer) (after d 2 b (.close o.signer)) :=
    .commit 2 ⟨rfl, rfl, rfl, Or.inl rfl⟩ trivial (by trivial) (.inl rfl)
  exact ⟨world, o, _, ((Run.nil.next openingStep).next add).next close, rfl, rfl, rfl, rfl⟩

end Vault
