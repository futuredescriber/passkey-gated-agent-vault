import Core

namespace Vault
open Spec

/-- One sleeve's settings, fixed at opening: its reserve asset, whether
    the passkey may add tokens to its list and remove them, whether it has no
    list and trades any token, and its starting list. The program also
    refuses a sleeve without a list that is expandable, names a starting
    token or is the treasury; the model does not need that. -/
structure SleeveCfg where
  reserve : Address := 0
  expandable : Bool := false
  anyToken : Bool := false
  starterTokens : List Address := []
  deriving DecidableEq, Repr, Inhabited

/-- Addresses are symbolic. Blob ids denote exact byte strings modulo
    equality. Sleeve 0 is the treasury, which holds and pays out but never
    trades; the others are trading sleeves. -/
structure Config where
  hash : Nat := 0
  network : Nat := 0
  credential : Nat := 0
  /-- The one agent key. The account stores it twice, as proposer and executor;
      the opening refuses a setup where they differ (`check_setup_shape`). -/
  agent : Address := 0
  recovery : Address := 0
  window : Nat := 0
  sleeves : List SleeveCfg := []
  deriving DecidableEq, Repr, Inhabited

/-- Sleeve `i`'s settings (the default for an index past the last sleeve). -/
def Config.sleeve (c : Config) (i : Nat) : SleeveCfg := c.sleeves.getD i {}

/-- The number of sleeves the vault opened with. -/
def Config.count (c : Config) : Nat := c.sleeves.length

abbrev Key := Address

structure Deployment where
  program : Address
  vault : Address
  intake : Address
  /-- Sleeve `i`'s authority (a PDA of the vault and `i`). -/
  sleeveAt : Nat → Address
  /-- Sleeve `i`'s wrapped-SOL account. -/
  wrappedAt : Nat → Address
  /-- Wrapped SOL, the classic token program's native mint. -/
  nativeMint : Address
  /-- Token-2022's own wrapped SOL, a different mint. The program treats it
      as an ordinary token, but its units move lamports too (`isNative`). -/
  nativeMint2022 : Address
  /-- The other reserve asset a trading sleeve may have (USDC). -/
  usdcMint : Address
  committedSetup : Config
  committedFloat : Nat
  vaultRent : Nat
  ataRent : Nat
  /-- Sleeve `i`'s token account for a mint other than wrapped SOL. -/
  tokenAt : Nat → Address → Address
  supportedMint : Address → Bool  -- result of read_mint on the supplied account

/-- The treasury's (sleeve 0's) authority. -/
def Deployment.sleeve (d : Deployment) : Address := d.sleeveAt 0
/-- The treasury's wrapped-SOL account. -/
def Deployment.wrapped (d : Deployment) : Address := d.wrappedAt 0

/-- The account where sleeve `i` holds `mint`. -/
def holding (d : Deployment) (i : Nat) (mint : Address) :=
  if mint = d.nativeMint then d.wrappedAt i else d.tokenAt i mint

/-- The mints whose units are backed by lamports, so that a transfer of units
    moves as many lamports: wrapped SOL under each token program. -/
def isNative (d : Deployment) (mint : Address) : Prop := mint = d.nativeMint ∨ mint = d.nativeMint2022

instance (d : Deployment) (mint : Address) : Decidable (isNative d mint) := inferInstanceAs (Decidable (_ ∨ _))

/-- The account where the treasury (sleeve 0) holds `mint`. -/
def treasury (d : Deployment) (mint : Address) := holding d 0 mint

/-- The reserve assets: wrapped SOL and USDC. Only these can be moved
    between sleeves, and every sleeve's reserve is one of them. -/
abbrev isReserve (d : Deployment) (mint : Address) : Prop := mint = d.nativeMint ∨ mint = d.usdcMint

/-- A mint's transfer-fee setting in effect for one transfer (Token-2022's
    `TransferFeeConfig`): a rate in basis points, at most 10,000 (Token-2022
    refuses more, `MAX_FEE_BASIS_POINTS`), capped at `maximum` units. The
    default, no fee, is every other mint's. -/
structure TransferFee where
  basisPoints : Fin 10001 := 0
  maximum : Nat := 0
  deriving DecidableEq, Repr, Inhabited

/-- The units withheld from a transfer of `n`: the rate, rounded up, capped
    at the maximum (Token-2022's `calculate_fee`). -/
def TransferFee.on (c : TransferFee) (n : Nat) : Nat :=
  min c.maximum ((n * c.basisPoints.val + 9999) / 10000)

/-- The fee never exceeds the amount transferred. -/
theorem TransferFee.on_le (c : TransferFee) (n : Nat) : c.on n ≤ n := by
  have hm : n * c.basisPoints.val ≤ n * 10000 := Nat.mul_le_mul_left n (Nat.le_of_lt_succ c.basisPoints.isLt)
  have hlt : (n * c.basisPoints.val + 9999) / 10000 < n + 1 := by
    rw [Nat.div_lt_iff_lt_mul (by decide)]
    generalize n * c.basisPoints.val = q at hm ⊢
    omega
  exact Nat.le_trans (Nat.min_le_right _ _) (by omega)

/-- What a transfer of `n` units of `mint` out of the vault withholds at its
    destination: nothing for wrapped SOL, else the mint's fee. -/
def charge (d : Deployment) (mint : Address) (c : TransferFee) (n : Nat) : Nat :=
  if isNative d mint then 0 else c.on n

theorem charge_le (d : Deployment) (mint : Address) (c : TransferFee) (n : Nat) :
    charge d mint c n ≤ n := by
  unfold charge; split
  · exact Nat.zero_le n
  · exact TransferFee.on_le c n

/-- Where a token transfer out of the vault goes: the token account
    credited, its owner as the program read it, and the mint's transfer fee. -/
structure Payee where
  account : Address
  owner : Address
  fee : TransferFee := {}
  deriving DecidableEq, Repr

structure Opening where
  cfg : Config
  signer : Address
  float : Nat
  held : Nat
  vaultRentCharge : Nat
  ataRentCharge : Nat
  deriving DecidableEq, Repr

/-- A proposal: a swap in trading sleeve `sleeve` (`toSleeve = sleeve`,
    never the treasury), or a move
    of `amount` of the reserve asset `input` (= `output`) from sleeve
    `sleeve` to sleeve `toSleeve` (`isMove`). Approval signs all of it. -/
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
  sleeve : Nat
  toSleeve : Nat
  isMove : Bool
  deriving DecidableEq, Repr

structure Withdrawal where
  wallet : Address
  mint : Address
  decimals : Nat
  amount : Nat
  deriving DecidableEq, Repr

inductive Payload
  | confirm (hash wallet : Nat)
  | addMint (mint : Address) (sleeve : Nat)
  | removeMint (mint : Address) (sleeve : Nat)
  /-- A new daily limit for a reserve asset, in its base units, and 1 if the
      owner was shown a raise, else 0. -/
  | dayLimit (mint : Address) (limit : Nat) (raise : Nat)
  | approve (proposal : Proposal)
  /-- A whole sale list: every sale in it, with all its terms. -/
  | approveSales (sales : List Proposal)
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

/-- The sale list: up to 8 sales one passkey signature approves. Pending, it
    holds every recorded sale; approved, the ones not loaded into the
    proposal slot yet. A list whose last sale was loaded is `empty`. -/
inductive SaleList | empty | pending (ps : List Proposal) | approved (ps : List Proposal) (atTime : Int)
  deriving DecidableEq, Repr

/-- The proposal in the slot, if any, as a list. -/
def Slot.held : Slot → List Proposal
  | .empty => [] | .pending p | .approved p _ => [p]
/-- The sales in the list, pending or approved. -/
def SaleList.held : SaleList → List Proposal
  | .empty => [] | .pending ps | .approved ps _ => ps

/-- Whether the proposal is a swap in sleeve `i` with `mint` on one side. -/
def Proposal.trades (p : Proposal) (i : Nat) (mint : Address) : Bool :=
  !p.isMove && p.sleeve == i && (p.input == mint || p.output == mint)
/-- The slot once `mint` leaves sleeve `i`'s list: emptied if it trades it. -/
def Slot.unlist (i : Nat) (mint : Address) (q : Slot) : Slot :=
  if q.held.any (·.trades i mint) then .empty else q
/-- The sale list once `mint` leaves sleeve `i`'s list: emptied if any of its
    sales trades it. -/
def SaleList.unlist (i : Nat) (mint : Address) (l : SaleList) : SaleList :=
  if l.held.any (·.trades i mint) then .empty else l
theorem Slot.unlist_or (i : Nat) (m : Address) (q : Slot) : q.unlist i m = q ∨ q.unlist i m = .empty := by
  unfold Slot.unlist; split <;> simp
theorem SaleList.unlist_or (i : Nat) (m : Address) (l : SaleList) :
    l.unlist i m = l ∨ l.unlist i m = .empty := by
  unfold SaleList.unlist; split <;> simp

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
  /-- Each sleeve's listed tokens. -/
  listed : Nat → List Address := fun _ => []
  confirmed : Bool := false
  locked : Bool := false
  exitTo : Option Address := none
  counter : Nat := 0
  seq : Nat := 0
  slot : Slot := .empty
  sales : SaleList := .empty
  swap : Option SwapSnapshot := none
  lamports : Ledger := fun _ => 0
  tokens : Address → Ledger := fun _ _ => 0

def Active (s : State) := s.opened = true ∧ s.confirmed = true ∧ s.locked = false ∧ s.exitTo = none

def verify (d : Deployment) (sig : Signatures) (s : State) (now : Int) (k : Nat)
    (t : Ticket) (payload : Payload) : Prop :=
  sig s.cfg.credential ⟨s.cfg.network, d.program, d.vault, k, t, payload⟩ ∧
  t.counter = s.counter ∧ s.counter < max64 ∧ now ≤ t.expires ∧ t.expires - now ≤ 900

structure Sweep where
  /-- The sleeve whose account an exit sweep empties (unused by `stray`). -/
  sleeve : Nat
  wallet : Address
  authority : Address
  owner : Address
  tokenAccount : Address
  ataOwner : Address
  dest : Address  -- the wallet's token account a transfer credits
  mint : Address
  tokens : Nat
  rent : Nat
  close : Bool
  fee : TransferFee := {}
  deriving DecidableEq, Repr

inductive Event
  | walletOpen (o : Opening) (t : Ticket)
  | enroll (sleeve : Nat) (mint : Address) (t : Ticket)
  /-- Takes `mint` off sleeve `sleeve`'s list. -/
  | unlist (sleeve : Nat) (mint : Address) (t : Ticket)
  /-- Changes the daily limit for the reserve asset `mint` (tag 35). The model
      holds no limits, so it says only who asked for what: the extracted
      rules' own claims say what a limit does. -/
  | setDayLimit (mint : Address) (limit : Nat) (raise : Nat) (t : Ticket)
  | record (signer : Address) (p : Proposal)
  | cancel (signer : Address)
  | approve (p : Proposal) (t : Ticket)
  /-- Records a list of sales (the agent, tag 31). -/
  | recordSales (signer : Address) (ps : List Proposal)
  /-- Approves the whole pending list (the passkey, tag 32). -/
  | approveSales (ps : List Proposal) (t : Ticket)
  /-- Puts one approved sale of the list into the empty slot (the agent, tag 33). -/
  | loadSale (signer : Address) (p : Proposal)
  | beginSwap (executor : Address) (p : Proposal) (accounts : SwapAccounts)
      (firstFollowing : Option (Nat × SwapAccounts)) (to : Payee)
  | finishSwap (p : Proposal) (accounts : SwapAccounts) (routeSource : Address) (received : Nat)
  | withdraw (w : Withdrawal) (to : Payee) (t : Ticket)
  | exit (wallet : Address) (t : Ticket)
  | close (signer : Address)
  | sweep (w : Sweep)
  | sweepSol (wallet sleeveHeld vaultExcess sleeve : Nat)
  | stray (kind : Nat) (w : Sweep)
  | lock (t : Ticket)
  | wrap (source dest held : Nat)
  | sweepIn (source dest held : Nat)
  /-- Carries out the approved move `p` (anyone, tag 30). -/
  | executeMove (p : Proposal)
  | invalid (tag : Nat)
  /-- Not an instruction of the program: anyone outside it credits `account`
      with `lamports` from `source` and with `units` of `mint`. -/
  | deposit (source account : Address) (lamports : Nat) (mint : Address) (units : Nat)
  deriving DecidableEq, Repr

def Event.tags : Event → List Nat
  | .walletOpen .. => [29] | .enroll .. => [28] | .unlist .. => [34]
  | .setDayLimit .. => [35]
  | .record .. => [1] | .cancel _ => [2]
  | .recordSales .. => [31] | .approveSales .. => [32] | .loadSale .. => [33]
  | .approve .. => [3] | .beginSwap .. => [4] | .finishSwap .. => [5] | .withdraw .. => [7] | .exit .. => [8]
  | .close _ => [26] | .sweep _ => [11] | .sweepSol .. => [12] | .stray .. => [27]
  | .lock _ => [13] | .wrap .. => [17] | .sweepIn .. => [23] | .executeMove _ => [30] | .invalid k => [k]
  | .deposit .. => []

/-- Neither a proposal nor a sale list is live: the vault holds one thing
    waiting for the owner, or for the agent, at a time. -/
def free (s : State) (now : Int) : Prop :=
  (match s.slot with
  | .empty => True
  | .pending q => now > q.approveBy
  | .approved _ atTime => now > min (2^63-1) (atTime + s.cfg.window)) ∧
  match s.sales with
  | .empty => True
  | .pending ps => ∀ q ∈ ps, now > q.approveBy
  | .approved _ atTime => now > min (2^63-1) (atTime + s.cfg.window)

/-- An approval to trade `mint` in sleeve `i`, the slot's or the sale list's,
    is still inside its execution window. -/
def approvedToTrade (s : State) (now : Int) (i : Nat) (mint : Address) : Prop :=
  (∃ p atTime, s.slot = .approved p atTime ∧ p.trades i mint = true ∧
    now ≤ min (2^63-1) (atTime + s.cfg.window)) ∨
  ∃ ps atTime, s.sales = .approved ps atTime ∧ (∃ p ∈ ps, p.trades i mint = true) ∧
    now ≤ min (2^63-1) (atTime + s.cfg.window)

structure openingOK (d : Deployment) (o : Opening) : Prop where
  signer : o.signer ∉ [0, d.intake, d.vault, d.sleeve, o.cfg.recovery, o.cfg.agent]
  floatMin : 1000000 ≤ o.float
  floatMax : o.float ≤ 10000000
  threshold : 60000000 ≤ o.held
  heldBound : o.held ≤ max64
  enough : o.vaultRentCharge + o.ataRentCharge + o.float < o.held
  setup : o.cfg = d.committedSetup
  agentFloat : o.float = d.committedFloat
  agent : o.cfg.agent ∉ [0, o.cfg.recovery]
  recovery : o.cfg.recovery ≠ 0
  sleeveCount : 1 ≤ o.cfg.count ∧ o.cfg.count ≤ 4
  treasuryReserve : (o.cfg.sleeve 0).reserve = d.nativeMint
  treasuryTokens : (o.cfg.sleeve 0).starterTokens = [] ∧ (o.cfg.sleeve 0).expandable = false
  reserves : ∀ c ∈ o.cfg.sleeves, isReserve d c.reserve
  listBound : ∀ c ∈ o.cfg.sleeves, c.starterTokens.length ≤ 8

def tokenTarget (d : Deployment) (w : Sweep) : Prop :=
  w.tokens > 0 → ¬(w.close = true ∧ w.mint = d.nativeMint) → w.ataOwner = w.wallet

def snapshot (s : State) (p : Proposal) (a : SwapAccounts) : SwapSnapshot :=
  ⟨a, s.tokens p.input a.input, s.tokens p.output a.output⟩

/-- The route transfers its output immediately before the finish account read. -/
def Settles (s : State) (p : Proposal) (a : SwapAccounts) (received : Nat) : Prop :=
  ∃ saved, s.swap = some saved ∧ saved.accounts = a ∧
    saved.inputBefore = s.tokens p.input a.input + p.amount ∧
    saved.outputBefore + p.minOut ≤ s.tokens p.output a.output + received

/-- **Assumed, not proved: a fact about the token program, which the vault
    program does not check.** A finished swap's route source is never an
    account where a sleeve of this deployment (any index) holds the swap's
    output mint. Why it is assumed to hold: the token program moves tokens
    out of an account only with its owner's (or a delegate's) signature; a
    sleeve's token accounts are owned by that sleeve's authority, an address
    derived from the vault program that only the vault program can sign for;
    the program signs for a sleeve only inside its own instructions, makes
    only `TransferChecked`, `CloseAccount` and `SyncNative` token calls
    (never `Approve` or `SetAuthority`), and rejects a sleeve account that
    has a delegate or close authority (`check_sleeve_fields`). The route runs
    between `begin_swap` and `finish_swap` as another program's
    instructions, so it has no sleeve signature. The model does not type its
    addresses, so it states this as a guard of `finishSwap`. Only the output
    mint's sleeve accounts are named, as only that mint's ledger is debited
    by the finish; other addresses of the vault (the vault account, the
    intake and the sleeve authorities, which are not token accounts) are not
    excluded (see `swap_output_from_custody`). -/
def RouteOutsideSleeves (d : Deployment) (p : Proposal) (route : Address) : Prop :=
  ∀ j, route ≠ holding d j p.output

/-- A mint a sleeve with reserve `reserve` can list. -/
def canListMint (d : Deployment) (reserve mint : Address) : Bool :=
  mint != 0 && mint != reserve && d.supportedMint mint

/-- Sleeve `i`'s reserve asset. -/
def reserveOf (s : State) (i : Nat) : Address := (s.cfg.sleeve i).reserve

/-- Sleeve `i` may trade `m` against its reserve: it has no list, or lists
    `m`. The program also checks the mint itself (`read_mint`) each time a
    trade is proposed, which the model leaves out. -/
abbrev mayTrade (s : State) (i : Nat) (m : Address) : Prop :=
  (s.cfg.sleeve i).anyToken = true ∨ m ∈ s.listed i

/-- What `record_sales` checks of one sale: a swap out of a token the sleeve may
    trade into the reserve of a trading sleeve, with a minimum. -/
def saleTerms (s : State) (now : Int) (p : Proposal) : Prop :=
  p.amount > 0 ∧ p.amount ≤ max64 ∧ p.minOut > 0 ∧ p.minOut ≤ max64 ∧
  p.recordedAt = now ∧ now < p.approveBy ∧ p.approveBy - now ≤ 1800 ∧
  p.sleeve < s.cfg.count ∧ p.sleeve ≠ 0 ∧ p.toSleeve = p.sleeve ∧ p.isMove = false ∧
  p.input ≠ p.output ∧ p.output = reserveOf s p.sleeve ∧ mayTrade s p.sleeve p.input

def Allowed (d : Deployment) (sig : Signatures) (now : Int) (s : State) : Event → Prop
  | .walletOpen o t => (!s.opened ∧ s.counter = 0 ∧ s.seq = 0 ∧ !s.locked ∧ s.exitTo = none) ∧
      openingOK d o ∧
      (∀ c ∈ o.cfg.sleeves, c.starterTokens.Nodup ∧ c.starterTokens.all (canListMint d c.reserve)) ∧
      verify d sig { s with cfg := o.cfg } now 14 t (.confirm o.cfg.hash o.signer)
  | .enroll i mint t => Active s ∧ i < s.cfg.count ∧ (s.cfg.sleeve i).expandable ∧
      canListMint d (reserveOf s i) mint ∧
      mint ∉ s.listed i ∧ (s.listed i).length < 8 ∧ verify d sig s now 13 t (.addMint mint i)
  | .unlist i mint t => Active s ∧ i < s.cfg.count ∧ (s.cfg.sleeve i).expandable ∧
      mint ∈ s.listed i ∧ ¬approvedToTrade s now i mint ∧ verify d sig s now 16 t (.removeMint mint i)
  | .setDayLimit mint limit raise t => Active s ∧ isReserve d mint ∧ limit ≤ max64 ∧
      verify d sig s now 17 t (.dayLimit mint limit raise)
  | .record signer p => Active s ∧ signer = s.cfg.agent ∧ free s now ∧
      p.seq = s.seq+1 ∧ p.seq ≤ max64 ∧ p.amount > 0 ∧
      p.amount ≤ max64 ∧ p.minOut ≤ max64 ∧ p.recordedAt = now ∧ now < p.approveBy ∧ p.approveBy - now ≤ 1800 ∧
      p.sleeve < s.cfg.count ∧ p.toSleeve < s.cfg.count ∧
      if p.isMove then
        p.toSleeve ≠ p.sleeve ∧ p.minOut = 0 ∧ p.input = p.output ∧ isReserve d p.input
      else
        p.sleeve ≠ 0 ∧ p.toSleeve = p.sleeve ∧ p.minOut > 0 ∧ p.input ≠ p.output ∧
        (p.input = reserveOf s p.sleeve ∨ p.output = reserveOf s p.sleeve) ∧
        mayTrade s p.sleeve (if p.input = reserveOf s p.sleeve then p.output else p.input)
  | .cancel signer => s.opened ∧ signer = s.cfg.agent ∧ (s.slot ≠ .empty ∨ s.sales ≠ .empty)
  | .recordSales signer ps => Active s ∧ signer = s.cfg.agent ∧ free s now ∧
      ps ≠ [] ∧ ps.length ≤ 8 ∧ s.seq + ps.length ≤ max64 ∧
      ps.map (·.seq) = List.range' (s.seq + 1) ps.length ∧
      (∀ p ∈ ps, ∀ q ∈ ps, p.approveBy = q.approveBy) ∧ ∀ p ∈ ps, saleTerms s now p
  | .approveSales ps t => Active s ∧ s.sales = .pending ps ∧ (∀ p ∈ ps, now ≤ p.approveBy) ∧
      verify d sig s now 15 t (.approveSales ps)
  | .loadSale signer p => signer = s.cfg.agent ∧ !s.locked ∧ s.exitTo = none ∧ s.slot = .empty ∧
      ∃ ps atTime, s.sales = .approved ps atTime ∧ p ∈ ps ∧ atTime + s.cfg.window < 2^63 ∧
        now ≤ atTime + s.cfg.window
  | .approve p t => Active s ∧ s.slot = .pending p ∧ now ≤ p.approveBy ∧
      verify d sig s now 2 t (.approve p)
  | .beginSwap signer p a following _ => signer = s.cfg.agent ∧ !s.locked ∧ s.exitTo = none ∧
      (∃ atTime, s.slot = .approved p atTime ∧ atTime + s.cfg.window < 2^63 ∧
        now ≤ atTime + s.cfg.window) ∧ following = some (5, a) ∧
      a.vault = d.vault ∧ a.input = holding d p.sleeve p.input ∧ a.output = holding d p.sleeve p.output ∧
      a.input ≠ a.output ∧ p.isMove = false
  | .finishSwap p a route n => !s.locked ∧ s.exitTo = none ∧
      (∃ tm, s.slot = .approved p tm) ∧ route ≠ a.output ∧
      RouteOutsideSleeves d p route ∧ Settles s p a n
  | .withdraw w to t => w.wallet ∈ s.destinations ∧ to.owner = w.wallet ∧ w.amount > 0 ∧ w.amount ≤ max64 ∧
      verify d sig s now 3 t (.withdraw w)
  | .exit w t => w ∈ s.destinations ∧
      verify d sig s now (if s.exitTo.isSome then 10 else 4) t (.exit w s.exitTo)
  | .close signer => s.opened ∧ s.confirmed ∧ s.exitTo = none ∧
      (signer = s.creator ∨ signer = s.cfg.recovery)
  | .sweep w => s.exitTo = some w.wallet ∧ w.authority = d.sleeveAt w.sleeve ∧ w.sleeve < s.cfg.count ∧
      w.owner = w.authority ∧ tokenTarget d w
  | .sweepSol w _ _ i => s.exitTo = some w ∧ i < s.cfg.count
  | .stray kind w => s.opened ∧ s.confirmed ∧ w.wallet = s.creator ∧ w.owner = w.authority ∧
      ((kind = 0 ∧ w.authority = d.intake) ∨ (kind = 1 ∧ w.authority = d.vault)) ∧
      (w.tokens > 0 ∨ w.close) ∧ tokenTarget d w
  | .lock t => s.confirmed ∧ !s.locked ∧ verify d sig s now 6 t .lock
  | .wrap a b _ => s.opened ∧ ∃ i, i < s.cfg.count ∧ a = d.sleeveAt i ∧ b = d.wrappedAt i
  | .sweepIn a b _ => s.opened ∧ a = d.intake ∧ b = d.wrapped
  | .executeMove p => !s.locked ∧ s.exitTo = none ∧ p.isMove = true ∧
      (∃ atTime, s.slot = .approved p atTime ∧ atTime + s.cfg.window < 2^63 ∧
        now ≤ atTime + s.cfg.window) ∧
      p.sleeve < s.cfg.count ∧ p.toSleeve < s.cfg.count ∧ p.sleeve ≠ p.toSleeve
  | .invalid _ => False
  | .deposit .. => True

/-- The list once the sale with sequence number `n` has left it. -/
def SaleList.without (n : Nat) : SaleList → SaleList
  | .approved ps atTime =>
    let rest := ps.filter (·.seq != n)
    if rest = [] then .empty else .approved rest atTime
  | l => l

/-- The slot after a load of `p`: approved when the list was. -/
def SaleList.load (p : Proposal) : SaleList → Slot
  | .approved _ atTime => .approved p atTime
  | _ => .empty

def controlAfter (now : Int) (s : State) : Event → State
  | .walletOpen o _ => { opened := true, cfg := o.cfg, creator := o.signer,
                         listed := fun i => (o.cfg.sleeve i).starterTokens,
                         confirmed := true, counter := s.counter + 1, destinations := [o.signer] }
  | .enroll i m _ => { s with listed := fun j => if j = i then s.listed j ++ [m] else s.listed j,
                               counter := s.counter+1 }
  | .unlist i m _ => { s with listed := fun j => if j = i then (s.listed j).filter (· != m) else s.listed j,
                               slot := s.slot.unlist i m, sales := s.sales.unlist i m,
                               counter := s.counter+1 }
  | .setDayLimit .. => { s with counter := s.counter+1 }
  | .record _ p => { s with seq := p.seq, slot := .pending p, sales := .empty }
  | .recordSales _ ps => { s with seq := s.seq + ps.length, slot := .empty, sales := .pending ps }
  | .approveSales ps _ => { s with sales := .approved ps now, counter := s.counter+1 }
  | .loadSale _ p => { s with slot := s.sales.load p, sales := s.sales.without p.seq }
  | .beginSwap _ p a _ _ => { s with swap := some (snapshot s p a) }
  | .finishSwap .. => { s with slot := .empty, swap := none }
  | .executeMove _ => { s with slot := .empty }
  | .cancel _ => { s with slot := .empty, sales := .empty }
  | .approve p _ => { s with slot := .approved p now, counter := s.counter+1 }
  | .withdraw .. => { s with counter := s.counter+1 }
  | .exit w _ => { s with exitTo := some w, slot := .empty, sales := .empty, counter := s.counter+1 }
  | .close _ => { s with exitTo := some s.creator, slot := .empty, sales := .empty }
  | .lock _ => { s with locked := true, slot := .empty, sales := .empty, counter := s.counter+1 }
  | _ => s

def Event.counterUsed : Event → Option Nat
  | .walletOpen _ t | .enroll _ _ t | .unlist _ _ t | .setDayLimit _ _ _ t | .approve _ t | .approveSales _ t | .withdraw _ _ t | .exit _ t | .lock t => some t.counter
  | _ => none
def Event.executed : Event → Option Nat
  | .finishSwap p .. => some p.seq
  | .executeMove p => some p.seq
  | _ => none
def Event.wallet : Event → Option Address
  | .withdraw w .. => some w.wallet
  | .sweep w | .stray _ w => some w.wallet
  | .sweepSol w .. => some w
  | _ => none

/-- Beneficiaries of actual payout operations: the owner of each account
    credited. A token transfer credits the destination token account, whose
    owner the program read. Closing or unwrapping credits the wallet
    directly. A zero-balance sweep can have no payout at all. -/
def sweepBeneficiaries (d : Deployment) (w : Sweep) : List Address :=
  if w.close && w.mint == d.nativeMint then [w.wallet]
  else (if w.tokens > 0 then [w.ataOwner] else []) ++ (if w.close then [w.wallet] else [])

def beneficiaries (d : Deployment) : Event → List Address
  | .withdraw _ to _ => [to.owner]
  | .sweep w | .stray _ w => sweepBeneficiaries d w
  | .sweepSol w sleeveHeld excess _ => if sleeveHeld + excess > 0 then [w] else []
  | _ => []

def wrapAmount (o : Opening) :=
  o.held - (o.vaultRentCharge + o.ataRentCharge + o.float)

/-- The lamports a sweep moves. Closing a wrapped-SOL account pays all of them
    to the wallet (an unwrap). Any other sweep first transfers the units to
    the destination token account, with their lamports if the mint is native,
    and then, if it closes the account, pays the rest to the wallet. -/
def sweepMoves (d : Deployment) (w : Sweep) : List Move :=
  if w.close && w.mint == d.nativeMint then [⟨w.tokenAccount, w.wallet, w.tokens + w.rent⟩]
  else [⟨w.tokenAccount, w.dest, if isNative d w.mint then w.tokens else 0⟩,
    ⟨w.tokenAccount, w.wallet, if w.close then w.rent else 0⟩]

/-- The lamports each event moves. The swap route's delivery of wrapped SOL
    (`finishSwap`) is another program's transfer, not one of the vault's. -/
def moves (d : Deployment) : Event → List Move
  | .walletOpen o _ => [⟨o.signer, d.vault, o.vaultRentCharge⟩, ⟨o.signer, d.wrapped, o.ataRentCharge⟩,
      ⟨o.signer, o.cfg.agent, o.float⟩, ⟨o.signer, d.wrapped, wrapAmount o⟩]
  | .sweepIn a b n | .wrap a b n => [⟨a,b,n⟩]
  | .beginSwap _ p a _ to =>
    if isNative d p.input then [⟨a.input, to.account, p.amount⟩] else []
  | .finishSwap p a route n =>
    if isNative d p.output then [⟨route, a.output, n⟩] else []
  | .withdraw w to _ =>
    if isNative d w.mint then [⟨treasury d w.mint, to.account, w.amount⟩] else []
  | .sweep w | .stray _ w => sweepMoves d w
  | .sweepSol w a b i => [⟨d.sleeveAt i,w,a⟩, ⟨d.vault,w,b⟩]
  | .executeMove p =>
    if isNative d p.input then [⟨holding d p.sleeve p.input, holding d p.toSleeve p.input, p.amount⟩] else []
  | .deposit src b n _ _ => [⟨src, b, n⟩]
  | _ => []

/-- Debit and credit each transfer in order with checked u64 endpoints. -/
def funded (l : Ledger) : List Move → Prop
  | [] => True
  | m :: ms => m.amount ≤ max64 ∧ (m.amount : Int) ≤ l m.src ∧
      0 ≤ l m.dst ∧ l m.src ≤ max64 ∧
      applyMoves l [m] m.dst ≤ max64 ∧ funded (applyMoves l [m]) ms

/-- The units each token transfer takes from its source. A transfer out of
    the vault credits a token account, which receives them less the units
    withheld (`withheld`). -/
def tokenTransfer (d : Deployment) : Event → Option (Address × Move)
  | .beginSwap _ p a _ to => some (p.input, ⟨a.input, to.account, p.amount⟩)
  | .finishSwap p a route n => some (p.output, ⟨route, a.output, n⟩)
  | .withdraw w to _ => some (w.mint, ⟨treasury d w.mint, to.account, w.amount⟩)
  | .sweep w | .stray _ w =>
    if w.close && w.mint == d.nativeMint then none
    else some (w.mint, ⟨w.tokenAccount, w.dest, w.tokens⟩)
  | .executeMove p => some (p.input, ⟨holding d p.sleeve p.input, holding d p.toSleeve p.input, p.amount⟩)
  | _ => none

/-- The units the token program withholds at the destination of an event's
    token transfer (its mint's transfer fee). `finishSwap`'s `received` is
    what reached the output account. -/
def withheld (d : Deployment) : Event → Nat
  | .beginSwap _ p _ _ to => charge d p.input to.fee p.amount
  | .withdraw w to _ => charge d w.mint to.fee w.amount
  | .sweep w | .stray _ w => charge d w.mint w.fee w.tokens
  | _ => 0

def wrappedCredit (d : Deployment) : Event → Option (Address × Nat)
  | .walletOpen o _ => some (d.wrapped, wrapAmount o)
  | .sweepIn _ b n | .wrap _ b n => some (b, n)
  | _ => none

def tokenAfter (d : Deployment) (s : State) (e : Event) (mint : Address) : Ledger :=
  match tokenTransfer d e with
  | some (m, transfer) =>
    if m = mint then fun a => applyMoves (s.tokens m) [transfer] a -
      (if a = transfer.dst then (withheld d e : Int) else 0)
    else s.tokens mint
  | none => fun a =>
    match wrappedCredit d e with
    | some (b, n) => s.tokens mint a + (if mint = d.nativeMint ∧ a = b then (n : Int) else 0)
    | none => match e with
      | .sweep w | .stray _ w => if mint = w.mint ∧ a = w.tokenAccount then 0 else s.tokens mint a
      | .deposit _ b _ m u => s.tokens mint a + (if mint = m ∧ a = b then (u : Int) else 0)
      | _ => s.tokens mint a

/-- A deposit's source is outside the vault: the model does not check what
    it holds, only that the credited balances stay `u64`s. -/
def balancesOK (d : Deployment) (s : State) (e : Event) : Prop :=
  (match e with
    | .deposit _ b n _ _ => 0 ≤ s.lamports b ∧ s.lamports b + n ≤ max64
    | _ => funded s.lamports (moves d e)) ∧
  (match tokenTransfer d e with
    | some (m, t) => funded (s.tokens m) [t] ∧ t.src ≠ t.dst
    | none => True) ∧
  (match wrappedCredit d e with
    | some (b, n) => 0 ≤ s.tokens d.nativeMint b ∧ s.tokens d.nativeMint b + n ≤ max64
    | none => True) ∧
  match e with
  | .beginSwap _ p a _ _ => 0 ≤ s.tokens p.output a.output ∧ s.tokens p.output a.output ≤ max64
  | .walletOpen o _ => o.held ≤ s.lamports o.signer ∧
      o.vaultRentCharge = d.vaultRent - (s.lamports d.vault).toNat ∧
      o.ataRentCharge ≤ d.ataRent - (s.lamports d.wrapped).toNat
  | .sweepIn a _ n | .wrap a _ n => s.lamports a = n
  | .sweepSol _ held excess i => s.lamports (d.sleeveAt i) = held ∧
      -- the network's rent minimum at this step, which may differ from the
      -- one paid at the opening (`vaultRent`)
      ∃ minimum : Nat, excess = if i = 0 then (s.lamports d.vault).toNat - minimum else 0
  | .sweep w | .stray _ w => s.tokens w.mint w.tokenAccount = w.tokens ∧
      (w.close = true → s.lamports w.tokenAccount =
        (w.rent : Int) + (if isNative d w.mint then (w.tokens : Int) else 0))
  | .deposit _ b _ m u => 0 ≤ s.tokens m b ∧ s.tokens m b + u ≤ max64
  | _ => True

def after (d : Deployment) (now : Int) (s : State) (e : Event) : State :=
  { controlAfter now s e with
    lamports := applyMoves s.lamports (moves d e)
    tokens := tokenAfter d s e }

/-- The remaining decoder, signer-meta, account, position, daily-limit and successful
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
      (sequence : s.swap = none ∨ (∃ p a route n, e = .finishSwap p a route n) ∨
        ∃ src b n m u, e = .deposit src b n m u) :
      Step env s e (after env.deployment now s e)

def initial (env : Env) : State := { lamports := env.initialLamports, tokens := env.initialTokens }

abbrev Reach (env : Env) := Run (Step env) (initial env)

end Vault
