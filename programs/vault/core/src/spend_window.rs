//! The rolling 24-hour cap.
//!
//! Buys are added to the bucket of the hour they happen in, and a buy is
//! allowed only if it plus every bucket of the current hour and the 24 hours
//! before it stays within the cap. Two buys less than 24 hours apart are at
//! most 24 hour-buckets apart, so both are always counted together: no
//! 24-hour period, wherever it starts, can hold more than the cap. The price
//! of using whole hours is that a buy keeps counting for up to 25 hours.

use crate::LeU64;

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
            // An index loop rather than `for k in 1..=gap`, which Aeneas has
            // no model of. `last + k` is at most `hour`, so it cannot overflow.
            let mut k = 1;
            while k <= gap {
                self.spent[((last + k) % BUCKETS as u64) as usize] = LeU64::default();
                k += 1;
            }
        }
        self.hour.set(hour);
    }

    /// Total of the 25 buckets, or `None` on overflow.
    pub fn total(&self) -> Option<u64> {
        // An index loop rather than `iter().try_fold(..)`, which Aeneas has
        // no model of.
        let mut acc: u64 = 0;
        let mut i = 0;
        while i < BUCKETS {
            acc = match acc.checked_add(self.spent[i].get()) {
                Some(t) => t,
                None => return None,
            };
            i += 1;
        }
        Some(acc)
    }

    /// Counts a buy of `amount` at `now` if the window stays within `cap`.
    /// Returns false (and changes nothing that matters) otherwise.
    pub fn try_spend(&mut self, now: i64, amount: u64, cap: u64) -> bool {
        self.roll(now);
        // Two matches rather than `Option::and_then`, which Aeneas has no
        // model of.
        let Some(spent) = self.total() else { return false };
        let Some(total) = spent.checked_add(amount) else { return false };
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
