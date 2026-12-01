//! The rolling 24-hour cap.
//!
//! Buys are added to the bucket of the hour they happen in, and a buy is
//! allowed only if it plus every bucket of the current hour and the 24 hours
//! before it stays within the cap. Two buys less than 24 hours apart are at
//! most 24 hour-buckets apart, so both are always counted together: no
//! 24-hour period, wherever it starts, can hold more than the cap. The price
//! of using whole hours is that a buy keeps counting for up to 25 hours.

use crate::state::LeU64;

pub const BUCKETS: usize = 25;
pub const BUCKET_SECS: i64 = 3600;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Window {
    /// The latest hour (unix time / 3600) any buy was counted in.
    pub hour: LeU64,
    /// Reserve spent per hour; the bucket of hour `h` is `spent[h % 25]`.
    pub spent: [LeU64; BUCKETS],
}

impl Window {
    /// Moves the window forward to the hour of `now`, emptying the buckets of
    /// hours that are now more than 24 hours old. If the clock reads earlier
    /// than the latest hour seen, the latest hour is kept (never moves back).
    fn roll(&mut self, now: i64) {
        let hour = (now.max(0) / BUCKET_SECS) as u64;
        let last = self.hour.get();
        if hour <= last {
            return;
        }
        let gap = hour - last;
        if gap >= BUCKETS as u64 {
            self.spent = [LeU64::default(); BUCKETS];
        } else {
            for k in 1..=gap {
                self.spent[((last + k) % BUCKETS as u64) as usize] = LeU64::default();
            }
        }
        self.hour.set(hour);
    }

    /// Total of the 25 buckets, or `None` on overflow.
    pub fn total(&self) -> Option<u64> {
        self.spent.iter().try_fold(0u64, |acc, b| acc.checked_add(b.get()))
    }

    /// Counts a buy of `amount` at `now` if the window stays within `cap`.
    /// Returns false (and changes nothing that matters) otherwise.
    pub fn try_spend(&mut self, now: i64, amount: u64, cap: u64) -> bool {
        self.roll(now);
        let Some(total) = self.total().and_then(|t| t.checked_add(amount)) else { return false };
        if total > cap {
            return false;
        }
        let slot = (self.hour.get() % BUCKETS as u64) as usize;
        // Cannot overflow: the bucket is part of `total`, which fitted.
        let Some(updated) = self.spent[slot].get().checked_add(amount) else { return false };
        self.spent[slot].set(updated);
        true
    }
}
