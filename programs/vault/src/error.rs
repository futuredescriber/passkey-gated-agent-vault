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
    /// The signer is not the vault's proposer, executor, creator or refund key.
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
    /// A setup's starting configuration breaks a rule.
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
    /// No longer raised: the limit on one trade was removed. Never reuse.
    TradeCap = 27,
    /// A buy exceeds what is left of the vault's daily limit for its reserve asset.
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
    /// A list (passkeys, destinations, sleeves, tokens, positions) is full.
    ListFull = 34,
    /// The destination is not enrolled.
    DestinationNotEnrolled = 35,
    /// No longer raised: settings changes were removed. Never reuse.
    ChangeNotFound = 36,
    /// No longer raised: settings changes were removed. Never reuse.
    ChangeNotReady = 37,
    /// A daily limit exceeds the maximum the vault's setup names.
    CeilingExceeded = 38,
    /// The vault would have no way out for its owner (see `vault_core::opening`).
    WouldStrand = 39,
    /// The instruction needs the vault to be exiting.
    NotExiting = 40,
    /// Arithmetic overflow.
    Overflow = 41,
    /// No longer raised: recovery exits were removed. Never reuse.
    RecoveryState = 42,
    /// The account to create already holds data or belongs to another program.
    AccountInUse = 43,
    /// A sell of units the sleeve did not buy (see `core/src/position.rs`).
    NoPosition = 44,
    /// A wrapped-SOL sleeve account holds SOL its balance does not show yet:
    /// put a SyncNative instruction before `begin_swap`.
    NotSynced = 45,
    /// No longer raised: recovery exits were removed. Never reuse.
    PasskeyTooNew = 46,
    /// Backstop: the vault is not active. `wallet_open` activates every vault
    /// in the transaction that creates it.
    Inactive = 47,
    /// No longer raised: settings changes were removed. Never reuse.
    ChangeStale = 48,
    /// The opening amount is below the minimum, or not enough to leave
    /// anything in the vault after the setup costs.
    DepositTooSmall = 49,
    /// No longer raised: receipt opening was removed. Never reuse.
    HelperRefundTooLarge = 50,
    /// This address cannot be a vault's creator (see `ix/open.rs`).
    BadCreator = 51,
    /// No longer raised: every vault is made by `wallet_open`. Never reuse.
    VaultOpened = 52,
    /// Backstop: only an opened vault takes this instruction, and
    /// `wallet_open` makes every vault.
    VaultNotOpened = 53,
    /// No longer raised: creator confirmation was removed. Never reuse.
    CreatorConfirmed = 54,
    // Never reuse 55 (RecoveryDestination), which was removed.
    /// The deposit address, the vault address named as an authority, or the
    /// agent account is not the setup's.
    WrongSetupAccount = 56,
    /// Backstop: a vault without `creator_confirmed` cannot be locked down,
    /// closed to its creator, have tokens added, or have stray tokens swept.
    /// `wallet_open` sets it on every vault.
    CreatorNotConfirmed = 57,
    /// The sleeve still holds units of this token that it bought, so it cannot
    /// come off the list.
    TokenHeld = 58,
    /// The passkey signed a change of a daily limit as a raise and it is not
    /// one, or the other way round.
    LimitDirection = 59,
}

impl From<vault_core::Error> for VaultError {
    fn from(e: vault_core::Error) -> Self {
        use vault_core::Error as E;
        match e {
            E::InvalidInstruction => VaultError::InvalidInstruction,
            E::WrongTokenAccount => VaultError::WrongTokenAccount,
            E::ListFull => VaultError::ListFull,
            E::DestinationNotEnrolled => VaultError::DestinationNotEnrolled,
            E::Overflow => VaultError::Overflow,
            E::NoPosition => VaultError::NoPosition,
            E::WrongSigner => VaultError::WrongSigner,
            E::WrongProposalState => VaultError::WrongProposalState,
            E::LockedDown => VaultError::LockedDown,
            E::Inactive => VaultError::Inactive,
            E::Exiting => VaultError::Exiting,
            E::ProposalExpired => VaultError::ProposalExpired,
            E::CreatorNotConfirmed => VaultError::CreatorNotConfirmed,
            E::VaultNotOpened => VaultError::VaultNotOpened,
            E::NotExiting => VaultError::NotExiting,
            E::ProposalSlotBusy => VaultError::ProposalSlotBusy,
            E::BadConfig => VaultError::BadConfig,
            E::WrongMint => VaultError::WrongMint,
            E::ReserveNotOnOneSide => VaultError::ReserveNotOnOneSide,
            E::TokenNotListed => VaultError::TokenNotListed,
            E::SwapSequence => VaultError::SwapSequence,
            E::ApprovalLapsed => VaultError::ApprovalLapsed,
            E::WindowCap => VaultError::WindowCap,
            E::InputMismatch => VaultError::InputMismatch,
            E::MinOutNotMet => VaultError::MinOutNotMet,
            E::WrongSetupAccount => VaultError::WrongSetupAccount,
            E::BadCreator => VaultError::BadCreator,
            E::WouldStrand => VaultError::WouldStrand,
            E::CeilingExceeded => VaultError::CeilingExceeded,
            E::WrongPasskey => VaultError::WrongPasskey,
            E::BadPrecompile => VaultError::BadPrecompile,
            E::MissingSigner => VaultError::MissingSigner,
            E::NotWritable => VaultError::NotWritable,
            E::WrongProgramAccount => VaultError::WrongProgramAccount,
            E::WrongVaultAccount => VaultError::WrongVaultAccount,
            E::WrongSleeveAuthority => VaultError::WrongSleeveAuthority,
            E::RefusedToken => VaultError::RefusedToken,
            E::NotSynced => VaultError::NotSynced,
            E::AccountInUse => VaultError::AccountInUse,
            E::WrongRelyingParty => VaultError::WrongRelyingParty,
            E::UserNotVerified => VaultError::UserNotVerified,
            E::ClientDataHash => VaultError::ClientDataHash,
            E::ClientDataRejected => VaultError::ClientDataRejected,
            E::TokenHeld => VaultError::TokenHeld,
            E::LimitDirection => VaultError::LimitDirection,
        }
    }
}

/// A `vault-core` result with the program's error type.
pub fn core<T>(r: Result<T, vault_core::Error>) -> Result<T, ProgramError> {
    r.map_err(|e| VaultError::from(e).into())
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
