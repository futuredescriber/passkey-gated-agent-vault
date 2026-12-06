import Core

namespace Vault
open Spec

/-- Addresses are symbolic. Blob ids denote exact byte strings modulo equality. -/
inductive OpeningMode | receipt | wallet deriving DecidableEq, Repr, Inhabited

structure Config where
  hash : Nat := 0
  network : Nat := 0
  credential : Nat := 0
  agent : Address := 0
  recovery : Address := 0
  window : Nat := 0
  expandable : Bool := false
  starterTokens : List Address := []
  openingMode : OpeningMode := .receipt
  deriving DecidableEq, Repr, Inhabited

abbrev Key := Address

structure Deployment where
  program : Address
  vault : Address
  intake : Address
  sleeve : Address
  wrapped : Address
  helper : Address
  cyclesRecipient : Address
  nativeMint : Address
  committedSetup : Config
  committedFloat : Nat
  vaultRent : Nat
  ataRent : Nat
  sleeveToken : Address → Address
  supportedMint : Address → Bool  -- result of read_mint on the supplied account

  distinct : helper ≠ cyclesRecipient
  nonzero : cyclesRecipient ≠ 0
  vaultRoleSeparation : vault ∉ [helper, cyclesRecipient]
  wrappedRoleSeparation : wrapped ∉ [helper, cyclesRecipient]

def treasury (d : Deployment) (mint : Address) :=
  if mint = d.nativeMint then d.wrapped else d.sleeveToken mint

structure Opening where
  cfg : Config
  candidate : Address
  signer : Address
  recipient : Address
  float : Nat
  refund : Nat
  held : Nat
  vaultRentCharge : Nat
  ataRentCharge : Nat
  deriving DecidableEq, Repr

structure Proposal where
  seq : Nat
  input : Address
  output : Address
  inputDecimals : Nat
  outputDecimals : Nat
  amount : Nat
  minOut : Nat
  recordedAt : Int
  approveBy : Int
  deriving DecidableEq, Repr

structure Withdrawal where
  wallet : Address
  mint : Address
  decimals : Nat
  amount : Nat
  deriving DecidableEq, Repr

inductive Payload
  | confirm (hash wallet : Nat)
  | addMint (mint : Address)
  | approve (proposal : Proposal)
  | withdraw (request : Withdrawal)
  | exit (target : Address) (current : Option Address)
  | lock
  deriving DecidableEq, Repr

structure Ticket where
  counter : Nat
  expires : Int
  deriving DecidableEq, Repr
structure Message where
  network : Nat
  program : Address
  vault : Address
  kind : Nat
  ticket : Ticket
  payload : Payload
  deriving DecidableEq, Repr

abbrev Signatures := Nat → Message → Prop

inductive Slot | empty | pending (p : Proposal) | approved (p : Proposal) (atTime : Int)
  deriving DecidableEq, Repr

structure SwapAccounts where
  vault : Address
  input : Address
  output : Address
  deriving DecidableEq, Repr

structure SwapSnapshot where
  accounts : SwapAccounts
  inputBefore : Int
  outputBefore : Int
  deriving DecidableEq, Repr

structure State where
  opened : Bool := false
  cfg : Config := {}
  creator : Address := 0
  destinations : List Key := []
  listed : List Address := []
  confirmed : Bool := false
  locked : Bool := false
  exitTo : Option Address := none
  counter : Nat := 0
  seq : Nat := 0
  slot : Slot := .empty
  swap : Option SwapSnapshot := none
  lamports : Ledger := fun _ => 0
  tokens : Address → Ledger := fun _ _ => 0

def Active (s : State) := s.opened = true ∧ s.confirmed = true ∧ s.locked = false ∧ s.exitTo = none

def verify (d : Deployment) (sig : Signatures) (s : State) (now : Int) (k : Nat)
    (t : Ticket) (payload : Payload) : Prop :=
  sig s.cfg.credential ⟨s.cfg.network, d.program, d.vault, k, t, payload⟩ ∧
  t.counter = s.counter ∧ s.counter < max64 ∧ now ≤ t.expires ∧ t.expires - now ≤ 900

structure Sweep where
  wallet : Address
  authority : Address
  owner : Address
  tokenAccount : Address
  ataOwner : Address
  mint : Address
  tokens : Nat
  rent : Nat
  close : Bool
  deriving DecidableEq, Repr

inductive Event
  | walletOpen (o : Opening) (t : Ticket)
  | enroll (mint : Address) (t : Ticket)
  | opening (o : Opening)
  | confirm (wallet key : Nat) (t : Ticket)
  | record (signer : Address) (p : Proposal)
  | cancel (signer : Address)
  | approve (p : Proposal) (t : Ticket)
  | beginSwap (executor : Address) (p : Proposal) (accounts : SwapAccounts)
      (firstFollowing : Option (Nat × SwapAccounts))
  | finishSwap (p : Proposal) (accounts : SwapAccounts) (routeSource : Address) (received : Nat)
  | withdraw (w : Withdrawal) (ataOwner : Address) (t : Ticket)
  | exit (wallet : Address) (t : Ticket)
  | close (signer : Address)
  | sweep (w : Sweep)
  | sweepSol (wallet sleeveHeld vaultExcess : Nat)
  | stray (kind : Nat) (w : Sweep)
  | lock (t : Ticket)
  | wrap (source dest held : Nat)
  | sweepIn (source dest held : Nat)
  | invalid (tag : Nat)
  deriving DecidableEq, Repr

def Event.tags : Event → List Nat
  | .walletOpen .. => [29] | .enroll .. => [28]
  | .opening _ => [21] | .confirm .. => [24] | .record .. => [1] | .cancel _ => [2]
  | .approve .. => [3] | .beginSwap .. => [4] | .finishSwap .. => [5] | .withdraw .. => [7] | .exit .. => [8]
  | .close _ => [26] | .sweep _ => [11] | .sweepSol .. => [12] | .stray .. => [27]
  | .lock _ => [13] | .wrap .. => [17] | .sweepIn .. => [23] | .invalid k => [k]

def free (s : State) (now : Int) : Prop :=
  match s.slot with
  | .empty => True
  | .pending q => now > q.approveBy
  | .approved _ atTime => now > min (2^63-1) (atTime + s.cfg.window)

structure openingOK (d : Deployment) (o : Opening) (payer : Address := d.helper) (mode : OpeningMode := .receipt) : Prop where
  path : d.committedSetup.openingMode = mode
  signer : o.signer = payer
  recipient : o.recipient = d.cyclesRecipient
  candidate : o.candidate ∉ [0, d.intake, d.vault, d.sleeve, o.cfg.recovery, o.cfg.agent, d.helper, d.cyclesRecipient]
  floatMin : 1000000 ≤ o.float
  floatMax : o.float ≤ 10000000
  refundCap : o.refund ≤ 500000
  threshold : 60000000 ≤ o.held
  heldBound : o.held ≤ max64
  enough : o.vaultRentCharge + o.ataRentCharge + o.float + o.refund + 3000000 < o.held
  setup : o.cfg = d.committedSetup
  agentFloat : o.float = d.committedFloat
  agent : o.cfg.agent ∉ [0, o.cfg.recovery, d.helper, d.cyclesRecipient]
  recovery : o.cfg.recovery ∉ [0, d.helper, d.cyclesRecipient]
  listBound : o.cfg.starterTokens.length ≤ 8

def tokenTarget (d : Deployment) (w : Sweep) : Prop :=
  w.tokens > 0 → ¬(w.close = true ∧ w.mint = d.nativeMint) → w.ataOwner = w.wallet

def snapshot (s : State) (p : Proposal) (a : SwapAccounts) : SwapSnapshot :=
  ⟨a, s.tokens p.input a.input, s.tokens p.output a.output⟩

/-- The route transfers its output immediately before the finish account read. -/
def Settles (s : State) (p : Proposal) (a : SwapAccounts) (received : Nat) : Prop :=
  ∃ saved, s.swap = some saved ∧ saved.accounts = a ∧
    saved.inputBefore = s.tokens p.input a.input + p.amount ∧
    saved.outputBefore + p.minOut ≤ s.tokens p.output a.output + received

def canListMint (d : Deployment) (mint : Address) : Bool :=
  mint != 0 && mint != d.nativeMint && d.supportedMint mint

def Allowed (d : Deployment) (sig : Signatures) (now : Int) (s : State) : Event → Prop
  | .opening o => (!s.opened ∧ s.counter = 0 ∧ s.seq = 0 ∧ !s.locked ∧ s.exitTo = none) ∧ openingOK d o
  | .walletOpen o t => (!s.opened ∧ s.counter = 0 ∧ s.seq = 0 ∧ !s.locked ∧ s.exitTo = none) ∧
      openingOK d o o.candidate .wallet ∧ o.refund = 0 ∧
      (o.cfg.starterTokens.Nodup ∧ o.cfg.starterTokens.all (canListMint d)) ∧
      verify d sig { s with cfg := o.cfg } now 14 t (.confirm o.cfg.hash o.signer)
  | .enroll mint t => Active s ∧ s.cfg.expandable ∧ canListMint d mint ∧
      mint ∉ s.listed ∧ s.listed.length < 8 ∧ verify d sig s now 13 t (.addMint mint)
  | .confirm w key t => s.opened ∧ !s.confirmed ∧ !s.locked ∧ s.exitTo = none ∧
      w = s.creator ∧ key = s.cfg.credential ∧ verify d sig s now 11 t (.confirm s.cfg.hash w)
  | .record signer p => Active s ∧ signer = s.cfg.agent ∧ free s now ∧
      p.seq = s.seq+1 ∧ p.seq ≤ max64 ∧ p.amount > 0 ∧ p.minOut > 0 ∧
      p.input ≠ p.output ∧ (p.input = d.nativeMint ∨ p.output = d.nativeMint) ∧
      p.amount ≤ max64 ∧ p.minOut ≤ max64 ∧ p.recordedAt = now ∧ now < p.approveBy ∧ p.approveBy - now ≤ 1800 ∧
      (if p.input = d.nativeMint then p.output else p.input) ∈ s.listed
  | .cancel signer => s.opened ∧ signer = s.cfg.agent ∧ s.slot ≠ .empty
  | .approve p t => Active s ∧ s.slot = .pending p ∧ now ≤ p.approveBy ∧
      verify d sig s now 2 t (.approve p)
  | .beginSwap signer p a following => signer = s.cfg.agent ∧ !s.locked ∧ s.exitTo = none ∧
      (∃ atTime, s.slot = .approved p atTime ∧ atTime + s.cfg.window < 2^63 ∧
        now ≤ atTime + s.cfg.window) ∧ following = some (5, a) ∧
      a.vault = d.vault ∧ a.input = treasury d p.input ∧ a.output = treasury d p.output ∧
      a.input ≠ a.output
  | .finishSwap p a route n => !s.locked ∧ s.exitTo = none ∧
      (∃ tm, s.slot = .approved p tm) ∧ route ≠ a.output ∧ Settles s p a n
  | .withdraw w owner t => w.wallet ∈ s.destinations ∧ owner = w.wallet ∧ w.amount > 0 ∧ w.amount ≤ max64 ∧
      verify d sig s now 3 t (.withdraw w)
  | .exit w t => w ∈ s.destinations ∧
      verify d sig s now (if s.exitTo.isSome then 10 else 4) t (.exit w s.exitTo)
  | .close signer => s.opened ∧ s.confirmed ∧ s.exitTo = none ∧
      (signer = s.creator ∨ signer = s.cfg.recovery)
  | .sweep w => s.exitTo = some w.wallet ∧ w.authority = d.sleeve ∧ w.owner = w.authority ∧ tokenTarget d w
  | .sweepSol w .. => s.exitTo = some w
  | .stray kind w => s.opened ∧ s.confirmed ∧ w.wallet = s.creator ∧ w.owner = w.authority ∧
      ((kind = 0 ∧ w.authority = d.intake) ∨ (kind = 1 ∧ w.authority = d.vault)) ∧
      (w.tokens > 0 ∨ w.close) ∧ tokenTarget d w
  | .lock t => s.confirmed ∧ !s.locked ∧ verify d sig s now 6 t .lock
  | .wrap a b _ => s.opened ∧ a = d.sleeve ∧ b = d.wrapped
  | .sweepIn a b _ => s.opened ∧ a = d.intake ∧ b = d.wrapped
  | .invalid _ => False

def controlAfter (now : Int) (s : State) : Event → State
  | .opening o => { opened := true, cfg := o.cfg, creator := o.candidate, listed := o.cfg.starterTokens }
  | .walletOpen o _ => { opened := true, cfg := o.cfg, creator := o.signer, listed := o.cfg.starterTokens,
                         confirmed := true, counter := s.counter + 1, destinations := [o.signer] }
  | .enroll m _ => { s with listed := s.listed ++ [m], counter := s.counter+1 }
  | .confirm .. => { s with confirmed := true, destinations := s.creator :: s.destinations, counter := s.counter+1 }
  | .record _ p => { s with seq := p.seq, slot := .pending p }
  | .beginSwap _ p a _ => { s with swap := some (snapshot s p a) }
  | .finishSwap .. => { s with slot := .empty, swap := none }
  | .cancel _ => { s with slot := .empty }
  | .approve p _ => { s with slot := .approved p now, counter := s.counter+1 }
  | .withdraw .. => { s with counter := s.counter+1 }
  | .exit w _ => { s with exitTo := some w, slot := .empty, counter := s.counter+1 }
  | .close _ => { s with exitTo := some s.creator, slot := .empty }
  | .lock _ => { s with locked := true, slot := .empty, counter := s.counter+1 }
  | _ => s

def Event.counterUsed : Event → Option Nat
  | .walletOpen _ t | .enroll _ t | .confirm _ _ t | .approve _ t | .withdraw _ _ t | .exit _ t | .lock t => some t.counter
  | _ => none
def Event.executed : Event → Option Nat
  | .finishSwap p .. => some p.seq
  | _ => none
def Event.wallet : Event → Option Address
  | .withdraw w .. => some w.wallet
  | .sweep w | .stray _ w => some w.wallet
  | .sweepSol w .. => some w
  | _ => none

/-- Beneficiaries of actual payout operations. A token transfer uses the
    owner read from the destination account. Closing or unwrapping names
    the wallet directly. A zero-balance sweep can have no payout at all. -/
def sweepBeneficiaries (d : Deployment) (w : Sweep) : List Address :=
  if w.close && w.mint == d.nativeMint then [w.wallet]
  else (if w.tokens > 0 then [w.ataOwner] else []) ++ (if w.close then [w.wallet] else [])

def beneficiaries (d : Deployment) : Event → List Address
  | .withdraw _ ataOwner _ => [ataOwner]
  | .sweep w | .stray _ w => sweepBeneficiaries d w
  | .sweepSol w sleeveHeld excess => if sleeveHeld + excess > 0 then [w] else []
  | _ => []

def wrapAmount (o : Opening) :=
  o.held - (o.vaultRentCharge + o.ataRentCharge + o.float + o.refund + 3000000)

def allocation (d : Deployment) (o : Opening) : List Move :=
  [⟨d.intake, d.vault, o.vaultRentCharge⟩, ⟨d.intake, d.wrapped, o.ataRentCharge⟩,
   ⟨d.intake, o.cfg.agent, o.float⟩, ⟨d.intake, o.signer, o.refund⟩,
   ⟨d.intake, o.recipient, 3000000⟩, ⟨d.intake, d.wrapped, wrapAmount o⟩]

/-- Wallet token accounts are projected to their checked beneficiary. The
    route's external SOL delivery is separate from the program's own CPIs. -/
def sweepMoves (d : Deployment) (w : Sweep) : List Move :=
  [⟨w.tokenAccount, w.wallet,
    (if w.mint = d.nativeMint then w.tokens else 0) + (if w.close then w.rent else 0)⟩]

def moves (d : Deployment) : Event → List Move
  | .walletOpen o _ => [⟨o.signer, d.vault, o.vaultRentCharge⟩, ⟨o.signer, d.wrapped, o.ataRentCharge⟩,
      ⟨o.signer, o.cfg.agent, o.float⟩, ⟨o.signer, o.recipient, 3000000⟩, ⟨o.signer, d.wrapped, wrapAmount o⟩]
  | .opening o => allocation d o
  | .sweepIn a b n | .wrap a b n => [⟨a,b,n⟩]
  | .beginSwap signer p a _ =>
    if p.input = d.nativeMint then [⟨a.input, signer, p.amount⟩] else []
  | .finishSwap p a route n =>
    if p.output = d.nativeMint then [⟨route, a.output, n⟩] else []
  | .withdraw w .. =>
    if w.mint = d.nativeMint then [⟨d.wrapped, w.wallet, w.amount⟩] else []
  | .sweep w | .stray _ w => sweepMoves d w
  | .sweepSol w a b => [⟨d.sleeve,w,a⟩, ⟨d.vault,w,b⟩]
  | _ => []

/-- Debit and credit each transfer in order with checked u64 endpoints. -/
def funded (l : Ledger) : List Move → Prop
  | [] => True
  | m :: ms => m.amount ≤ max64 ∧ (m.amount : Int) ≤ l m.src ∧
      0 ≤ l m.dst ∧ l m.src ≤ max64 ∧
      applyMoves l [m] m.dst ≤ max64 ∧ funded (applyMoves l [m]) ms

def tokenTransfer (d : Deployment) : Event → Option (Address × Move)
  | .beginSwap signer p a _ => some (p.input, ⟨a.input, signer, p.amount⟩)
  | .finishSwap p a route n => some (p.output, ⟨route, a.output, n⟩)
  | .withdraw w owner _ => some (w.mint, ⟨treasury d w.mint, owner, w.amount⟩)
  | .sweep w | .stray _ w =>
    if w.close && w.mint == d.nativeMint then none
    else some (w.mint, ⟨w.tokenAccount, w.ataOwner, w.tokens⟩)
  | _ => none

def wrappedCredit (d : Deployment) : Event → Option (Address × Nat)
  | .walletOpen o _ | .opening o => some (d.wrapped, wrapAmount o)
  | .sweepIn _ b n | .wrap _ b n => some (b, n)
  | _ => none

def tokenAfter (d : Deployment) (s : State) (e : Event) (mint : Address) : Ledger :=
  match tokenTransfer d e with
  | some (m, transfer) => if m = mint then applyMoves (s.tokens m) [transfer] else s.tokens mint
  | none => fun a =>
    match wrappedCredit d e with
    | some (b, n) => s.tokens mint a + (if mint = d.nativeMint ∧ a = b then (n : Int) else 0)
    | none => match e with
      | .sweep w | .stray _ w => if mint = w.mint ∧ a = w.tokenAccount then 0 else s.tokens mint a
      | _ => s.tokens mint a

def balancesOK (d : Deployment) (s : State) (e : Event) : Prop :=
  funded s.lamports (moves d e) ∧
  (match tokenTransfer d e with
    | some (m, t) => funded (s.tokens m) [t] ∧ t.src ≠ t.dst
    | none => True) ∧
  (match wrappedCredit d e with
    | some (b, n) => 0 ≤ s.tokens d.nativeMint b ∧ s.tokens d.nativeMint b + n ≤ max64
    | none => True) ∧
  match e with
  | .beginSwap _ p a _ => 0 ≤ s.tokens p.output a.output ∧ s.tokens p.output a.output ≤ max64
  | .walletOpen o _ => o.held ≤ s.lamports o.signer ∧
      o.vaultRentCharge = d.vaultRent - (s.lamports d.vault).toNat ∧
      o.ataRentCharge ≤ d.ataRent - (s.lamports d.wrapped).toNat
  | .opening o => s.lamports d.intake = o.held ∧
      o.vaultRentCharge = d.vaultRent - (s.lamports d.vault).toNat ∧
      o.ataRentCharge ≤ d.ataRent - (s.lamports d.wrapped).toNat
  | .sweepIn a _ n | .wrap a _ n => s.lamports a = n
  | .sweepSol _ held excess => s.lamports d.sleeve = held ∧
      excess = (s.lamports d.vault).toNat - d.vaultRent
  | .sweep w | .stray _ w => s.tokens w.mint w.tokenAccount = w.tokens ∧
      (w.close = true → s.lamports w.tokenAccount =
        (w.rent : Int) + (if w.mint = d.nativeMint then (w.tokens : Int) else 0))
  | _ => True

def after (d : Deployment) (now : Int) (s : State) (e : Event) : State :=
  { controlAfter now s e with
    lamports := applyMoves s.lamports (moves d e)
    tokens := tokenAfter d s e }

/-- The remaining decoder, signer-meta, account, position, cap and successful
    CPI checks may reject any input. The universal safety results allow every
    interpretation of these checks. -/
structure Env where
  deployment : Deployment
  initialLamports : Ledger
  initialTokens : Address → Ledger
  signed : Signatures
  runtimeOK : Int → State → Event → Prop

inductive Step (env : Env) : State → Event → State → Prop
  | commit (now : Int) (guards : Allowed env.deployment env.signed now s e)
      (runtime : env.runtimeOK now s e) (funds : balancesOK env.deployment s e)
      (sequence : s.swap = none ∨ (∃ p a route n, e = .finishSwap p a route n)) :
      Step env s e (after env.deployment now s e)

def initial (env : Env) : State := { lamports := env.initialLamports, tokens := env.initialTokens }

abbrev Reach (env : Env) := Run (Step env) (initial env)

end Vault
