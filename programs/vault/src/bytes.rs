//! Reading instruction data and writing fixed-size byte records.

use crate::error::VaultError;
use pinocchio::error::ProgramError;

/// Reads instruction data front to back. Every read is bounds-checked and
/// fails with `InvalidInstruction` when the data is too short.
pub struct Reader<'a> {
    data: &'a [u8],
}

impl<'a> Reader<'a> {
    pub fn new(data: &'a [u8]) -> Self {
        Reader { data }
    }
    pub fn take(&mut self, n: usize) -> Result<&'a [u8], ProgramError> {
        if n > self.data.len() {
            return Err(VaultError::InvalidInstruction.into());
        }
        let (head, tail) = self.data.split_at(n);
        self.data = tail;
        Ok(head)
    }
    pub fn array<const N: usize>(&mut self) -> Result<[u8; N], ProgramError> {
        let mut out = [0u8; N];
        out.copy_from_slice(self.take(N)?);
        Ok(out)
    }
    pub fn u8(&mut self) -> Result<u8, ProgramError> {
        Ok(self.array::<1>()?[0])
    }
    pub fn u16(&mut self) -> Result<u16, ProgramError> {
        Ok(u16::from_le_bytes(self.array()?))
    }
    pub fn u64(&mut self) -> Result<u64, ProgramError> {
        Ok(u64::from_le_bytes(self.array()?))
    }
    pub fn i64(&mut self) -> Result<i64, ProgramError> {
        Ok(i64::from_le_bytes(self.array()?))
    }
    /// Everything not read yet.
    pub fn rest(self) -> &'a [u8] {
        self.data
    }
    /// Fails unless every byte has been read.
    pub fn finish(self) -> Result<(), ProgramError> {
        if self.data.is_empty() {
            Ok(())
        } else {
            Err(VaultError::InvalidInstruction.into())
        }
    }
}

/// Writes into a fixed buffer (defined in `vault-core`).
pub use vault_core::bytes::Writer;
