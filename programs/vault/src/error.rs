//! Error codes. The numbers are part of the program's interface: clients and
//! the approval page show them, and tests assert them. Never renumber.

use pinocchio::error::ProgramError;

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaultError {
    /// Instruction data is malformed or has the wrong length.
    InvalidInstruction = 1,
    /// The instruction got a different number of accounts than it takes.
    WrongAccountCount = 2,
    /// The program was called from another program (only top-level calls are allowed).
    NotTopLevel = 3,
    /// The vault account is not a vault of this program at its derived address.
    WrongVaultAccount = 4,
    /// An account the instruction writes was passed read-only.
    NotWritable = 5,
    /// A required signature is missing.
    MissingSigner = 6,
    /// The signer is not the enrolled proposer, executor or recovery key.
    WrongSigner = 7,
    /// The sleeve authority account is not the sleeve's derived address.
    WrongSleeveAuthority = 8,
    /// A token account has the wrong owner, mint, address, program or state.
    WrongTokenAccount = 9,
    /// A mint account does not match the expected mint or is not a mint.
    WrongMint = 10,
    /// The token carries a refused Token-2022 extension or is not a token at all.
    RefusedToken = 11,
    /// A program or sysvar account is not the expected one.
    WrongProgramAccount = 12,
    /// A starting configuration or a settings change breaks a rule.
    BadConfig = 13,
    /// The secp256r1 instruction before this one is missing or not in the fixed layout.
    BadPrecompile = 14,
    /// The precompile's public key is not the enrolled passkey's.
    WrongPasskey = 15,
    /// authenticatorData names a different relying party (rpIdHash).
    WrongRelyingParty = 16,
    /// authenticatorData lacks the user-present or user-verified flag.
    UserNotVerified = 17,
    /// The signed message does not end with the hash of the given clientDataJSON.
    ClientDataHash = 18,
    /// clientDataJSON is not an approval for this challenge on this page address.
    ClientDataRejected = 19,
    /// The passkey message has expired, or its expiry is too far ahead.
    SignatureExpired = 20,
    /// The vault is locked down.
    LockedDown = 21,
    /// The vault is exiting.
    Exiting = 22,
    /// Another proposal is still pending or approved.
    ProposalSlotBusy = 23,
    /// There is no proposal in the state this instruction needs.
    WrongProposalState = 24,
    /// The proposal's approve-by time has passed, or was set out of bounds.
    ProposalExpired = 25,
    /// The approved proposal's execution window has closed.
    ApprovalLapsed = 26,
    /// A buy exceeds the sleeve's per-trade cap.
    TradeCap = 27,
    /// A buy exceeds the sleeve's rolling 24-hour cap.
    WindowCap = 28,
    /// Neither side of the swap is the sleeve's reserve asset.
    ReserveNotOnOneSide = 29,
    /// A strict sleeve does not list this token.
    TokenNotListed = 30,
    /// Begin and finish are not paired as required, or a swap is open.
    SwapSequence = 31,
    /// The sleeve received less than the approved minimum.
    MinOutNotMet = 32,
    /// The input account did not fall by exactly the approved input.
    InputMismatch = 33,
    /// A list (passkeys, destinations, sleeves, tokens, pending changes) is full.
    ListFull = 34,
    /// The destination is not enrolled.
    DestinationNotEnrolled = 35,
    /// No pending change with this id.
    ChangeNotFound = 36,
    /// The pending change's delay has not passed.
    ChangeNotReady = 37,
    /// A cap exceeds the hard ceiling for its reserve asset.
    CeilingExceeded = 38,
    /// The change would leave the vault without a way out (see `config::check_way_out`).
    WouldStrand = 39,
    /// The instruction needs the vault to be exiting.
    NotExiting = 40,
    /// Arithmetic overflow.
    Overflow = 41,
    /// No recovery key, or a recovery exit is already pending, or none is.
    RecoveryState = 42,
    /// The account to create already holds data or belongs to another program.
    AccountInUse = 43,
    /// A sell of units the sleeve did not buy (see `position.rs`).
    NoPosition = 44,
    /// A wrapped-SOL sleeve account holds SOL its balance does not show yet:
    /// put a SyncNative instruction before `begin_swap`.
    NotSynced = 45,
    /// The recovery exit started before this passkey became active.
    PasskeyTooNew = 46,
    /// Not every starting passkey has activated the vault yet.
    Inactive = 47,
    /// A queued change was signed against settings that have changed since.
    ChangeStale = 48,
    /// The deposit address holds less than the minimum, not enough to leave
    /// anything in the vault after the setup costs, or nothing to refund.
    DepositTooSmall = 49,
    /// The helper asked for more than its refund cap.
    HelperRefundTooLarge = 50,
    /// This address cannot be a vault's creator (see `ix/open.rs`).
    BadCreator = 51,
    /// An opened vault does not take this instruction.
    VaultOpened = 52,
    /// Only a vault made by `open` takes this instruction.
    VaultNotOpened = 53,
    /// The creator wallet has already been confirmed.
    CreatorConfirmed = 54,
    /// An opened vault's recovery exit pays only the backup wallet before the
    /// creator is confirmed, and only the creator wallet after.
    RecoveryDestination = 55,
    /// The deposit address or the agent account is not the setup's.
    WrongSetupAccount = 56,
    /// An opened vault cannot be locked down until its creator is confirmed.
    CreatorNotConfirmed = 57,
}

impl From<VaultError> for ProgramError {
    fn from(e: VaultError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

/// `require!(condition, error)` returns `Err(error)` when the condition is false.
#[macro_export]
macro_rules! require {
    ($cond:expr, $err:expr) => {
        if !($cond) {
            return Err($err.into());
        }
    };
}
