import Vault.Model

namespace Vault
open Spec
namespace Example
/-- A treasury and one trading sleeve, both on wrapped SOL (mint 8); the
    trading sleeve lists token 12. -/
def cfg : Config :=
  ⟨100, 1, 42, 9, 10, 60, [{ reserve := 8 }, { reserve := 8, starterTokens := [12] }]⟩
/-- Sleeve 0 uses addresses 4 (authority) and 5 (wrapped SOL); sleeve `i > 0`
    uses `100 + i` and `200 + i`. A mint `m` other than wrapped SOL sits at
    `m + 1` in sleeve 0 and at `300 + 10 i + m` in sleeve `i`. USDC is 20 and
    Token-2022's wrapped SOL is 21. -/
def deployment : Deployment :=
  ⟨1, 2, 3, (fun i => if i = 0 then 4 else 100 + i), (fun i => if i = 0 then 5 else 200 + i), 8, 21, 20,
   cfg, 1000000, 6000000, 800000, (fun i m => if i = 0 then m + 1 else 300 + 10 * i + m),
   (fun m => m == 12 || m == 13 || m == 20)⟩
def opening : Opening := ⟨cfg, 11, 1000000, 60000000, 6000000, 800000⟩
/-- Move 1,000,000 units of wrapped SOL from the treasury to sleeve 1. -/
def move : Proposal := ⟨1, 8, 8, 9, 9, 1000000, 0, 1, 50, 0, 1, true⟩
/-- In sleeve 1, sell 1,000 units of wrapped SOL for at least 60 of token 12. -/
def proposal : Proposal := ⟨2, 8, 12, 9, 6, 1000, 60, 4, 50, 1, 1, false⟩
/-- Withdraw 20 units of wrapped SOL from the treasury. -/
def request : Withdrawal := ⟨11, 8, 9, 20⟩
def accounts : SwapAccounts := ⟨2, 201, 322⟩
def t0 : Ticket := ⟨0, 40⟩
def t1 : Ticket := ⟨1, 40⟩
def t2 : Ticket := ⟨2, 40⟩
def t3 : Ticket := ⟨3, 40⟩
/-- After that swap, sell the 65 units of token 12 it bought: 30, then 35,
    each for at least 1,000 units of wrapped SOL (a sale list). -/
def saleOne : Proposal := ⟨3, 12, 8, 6, 9, 30, 1000, 7, 50, 1, 1, false⟩
def saleTwo : Proposal := { saleOne with seq := 4, amount := 35 }
/-- What the passkey signed. Counter 3 is used by the withdrawal in one run
    and by the sale list in another. -/
def signatures : List Message :=
  [⟨1, 1, 2, 14, t0, .confirm 100 11⟩, ⟨1, 1, 2, 2, t1, .approve move⟩,
   ⟨1, 1, 2, 2, t2, .approve proposal⟩, ⟨1, 1, 2, 3, t3, .withdraw request⟩,
   ⟨1, 1, 2, 15, t3, .approveSales [saleOne, saleTwo]⟩]
def env : Env := {
  deployment
  initialLamports := fun a => if a = 11 then 60000000 else if a = 14 then 2000 else 0
  initialTokens := fun mint a =>
    if mint = 12 ∧ a = 14 then 65 else if mint = 8 ∧ a = 14 then 2000 else 0
  signed := fun k m => k = 42 ∧ m ∈ signatures
  runtimeOK := fun _ _ _ => True
}

/-- The executor's token account (16) and the wallet's (15). -/
def executorAccount : Payee := ⟨16, 9, {}⟩
def walletAccount : Payee := ⟨15, 11, {}⟩
def beginTrade := Event.beginSwap 9 proposal accounts (some (5, accounts)) executorAccount
def finishTrade := Event.finishSwap proposal accounts 14 65
def events : List Event :=
  [.walletOpen opening t0, .record 9 move, .approve move t1, .executeMove move,
   .record 9 proposal, .approve proposal t2, beginTrade, finishTrade,
   .withdraw request walletAccount t3, .close 10]

def opened := after deployment 0 (initial env) (.walletOpen opening t0)
def moveRecorded := after deployment 1 opened (.record 9 move)
def moveApproved := after deployment 2 moveRecorded (.approve move t1)
def moved := after deployment 3 moveApproved (.executeMove move)
def recorded := after deployment 4 moved (.record 9 proposal)
def approved := after deployment 5 recorded (.approve proposal t2)
def begun := after deployment 6 approved beginTrade
def settled := after deployment 6 begun finishTrade
def withdrawn := after deployment 7 settled (.withdraw request walletAccount t3)
def closed := after deployment 8 withdrawn (.close 10)
end Example

open Example

local macro "funded_step" : tactic =>
  `(tactic| (simp +decide only [balancesOK, env, moves, tokenTransfer, wrappedCredit,
    funded, beginTrade, finishTrade, proposal, move, holding, deployment, request, executorAccount,
    walletAccount, ↓reduceIte]; try decide))

theorem Example.reach_moved :
    Reach env [.executeMove move, .approve move t1, .record 9 move, .walletOpen opening t0] moved := by
  have c₀ : Step env (initial env) (.walletOpen opening t0) opened :=
    .commit 0 (by
      refine ⟨by decide, ?_, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify env; decide) trivial (by funded_step) (.inl rfl)
  have c₁ : Step env opened (.record 9 move) moveRecorded :=
    .commit 1 (by simp only [Allowed, Active, free, opened, after, controlAfter]; decide) trivial (by funded_step) (.inl rfl)
  have c₂ : Step env moveRecorded (.approve move t1) moveApproved :=
    .commit 2 (by unfold Allowed Active verify env; decide) trivial (by funded_step) (.inl rfl)
  have c₃ : Step env moveApproved (.executeMove move) moved :=
    .commit 3 ⟨rfl, rfl, rfl, ⟨2, rfl, by decide, by decide⟩, by decide, by decide, by decide⟩
      trivial (by funded_step) (.inl rfl)
  exact (((Run.nil.next c₀).next c₁).next c₂).next c₃

/-- The run up to the end of the swap: the sleeve has bought 65 of token 12. -/
theorem Example.reach_settled :
    Reach env [finishTrade, beginTrade, .approve proposal t2, .record 9 proposal,
      .executeMove move, .approve move t1, .record 9 move, .walletOpen opening t0] settled := by
  have c₄ : Step env moved (.record 9 proposal) recorded :=
    .commit 4 (by
      simp only [Allowed, Active, free, moved, moveApproved, moveRecorded, opened, after, controlAfter]
      decide) trivial (by funded_step) (.inl rfl)
  have c₅ : Step env recorded (.approve proposal t2) approved :=
    .commit 5 (by unfold Allowed Active verify env; decide) trivial (by funded_step) (.inl rfl)
  have c₆ : Step env approved beginTrade begun :=
    .commit 6 (by
      refine ⟨rfl, rfl, rfl, ⟨5, rfl, ?_, ?_⟩, rfl, rfl, rfl, rfl, by decide⟩ <;> decide)
      trivial (by funded_step) (.inl rfl)
  have c₇ : Step env begun finishTrade settled :=
    .commit 6 ⟨rfl, rfl, ⟨5, rfl⟩, by decide,
      fun j => by by_cases hj : j = 0 <;> simp [holding, env, deployment, proposal, hj] <;> omega,
      snapshot approved proposal accounts,
      rfl, rfl, by decide, by decide⟩ trivial (by funded_step) (.inr (.inl ⟨_, _, _, _, rfl⟩))
  exact (((reach_moved.next c₄).next c₅).next c₆).next c₇

/-- An opening, a move from the treasury into a trading sleeve, a swap
    there, a withdrawal from the treasury and a key close, in one history. -/
theorem positive_reachability :
    ∃ z, Reach env events.reverse z ∧ events.flatMap Event.tags = [29,1,3,30,1,3,4,5,7,26] ∧
      z.confirmed ∧ z.exitTo = some 11 ∧ z.counter = 4 ∧ z.seq = 2 ∧
      z.tokens 8 5 = 51199980 ∧ z.tokens 8 201 = 999000 ∧ z.tokens 12 322 = 65 ∧ z.tokens 8 15 = 20 ∧
      z.lamports 11 = 0 ∧ z.lamports 5 = 51999980 := by
  have c₈ : Step env settled (.withdraw request walletAccount t3) withdrawn :=
    .commit 7 (by unfold Allowed verify env; decide) trivial (by funded_step) (.inl rfl)
  have c₉ : Step env withdrawn (.close 10) closed :=
    .commit 8 ⟨rfl, rfl, rfl, Or.inr rfl⟩ trivial (by funded_step) (.inl rfl)
  exact ⟨closed, (reach_settled.next c₈).next c₉,
    rfl, rfl, rfl, rfl, rfl, by decide, by decide, by decide, by decide, by decide, by decide⟩

/-- Even with arbitrary signature evidence and any destination account,
    overdrawing withdrawals fail the balance check. -/
theorem overdraw_rejected (amount : Nat) (tooLarge : 51200000 < amount) :
    ∀ sig to t z, ¬ Step { env with signed := sig } settled
      (.withdraw { request with amount } to t) z := by
  intro sig to t z step
  cases step with | commit _ _ _ funds _ =>
    have enough : (amount : Int) ≤ settled.tokens 8 5 := funds.2.1.1.2.1
    have balance : settled.tokens 8 5 = 51200000 := by decide
    omega

/-- One wallet signature and one later enrollment in a trading sleeve, followed by a key exit. -/
theorem add_token_reachable :
    ∃ (world : Env) (o : Opening) (z : State),
      Reach world [.close o.signer, .enroll 1 13 t1, .walletOpen o t0] z ∧
      z.destinations = [o.signer] ∧ z.exitTo = some o.signer ∧ z.listed 0 = [] ∧ z.listed 1 = [12,13] ∧ z.counter = 2 := by
  let config := { cfg with hash := 101, sleeves := [{ reserve := 8 }, { reserve := 8, expandable := true, starterTokens := [12] }] }
  let d := { deployment with committedSetup := config }
  let o := { opening with cfg := config }
  let world : Env := { env with
    deployment := d
    signed := fun k m => k = config.credential ∧ m ∈
      [⟨1,1,2,14,t0,.confirm 101 11⟩, ⟨1,1,2,13,t1,.addMint 13 1⟩] }
  let a := after d 0 (initial world) (.walletOpen o t0)
  let b := after d 1 a (.enroll 1 13 t1)
  have openingStep : Step world (initial world) (.walletOpen o t0) a :=
    .commit 0 (by
      refine ⟨by decide, ?_, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify; decide) trivial (by unfold balancesOK; dsimp [moves, funded, tokenTransfer, wrappedCredit]; decide) (.inl rfl)
  have add : Step world a (.enroll 1 13 t1) b :=
    .commit 1 (by unfold Allowed Active verify; decide) trivial (by trivial) (.inl rfl)
  have close : Step world b (.close o.signer) (after d 2 b (.close o.signer)) :=
    .commit 2 ⟨rfl, rfl, rfl, Or.inl rfl⟩ trivial (by trivial) (.inl rfl)
  exact ⟨world, o, _, ((Run.nil.next openingStep).next add).next close, rfl, rfl, rfl, rfl, rfl⟩

end Vault
