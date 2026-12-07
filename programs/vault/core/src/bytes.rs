//! Writing fixed-size byte records.

/// Writes into a fixed buffer whose size the caller computed exactly.
/// Writing past the end, or `done` before the end, is a bug and panics
/// (which aborts the transaction).
pub struct Writer<'a> {
    buf: &'a mut [u8],
    pos: usize,
}

impl<'a> Writer<'a> {
    pub fn new(buf: &'a mut [u8]) -> Self {
        Writer { buf, pos: 0 }
    }
    pub fn put(&mut self, bytes: &[u8]) {
        self.buf[self.pos..self.pos + bytes.len()].copy_from_slice(bytes);
        self.pos += bytes.len();
    }
    pub fn done(self) {
        assert!(self.pos == self.buf.len());
    }
}
