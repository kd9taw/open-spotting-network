//! OSN Companion: listens to the status messages WSJT-X broadcasts, shows a score beside the
//! stations it is decoding, and, only if the operator opts in, sends contact-outcome records.
//!
//! It only listens to WSJT-X. Nothing here writes to the WSJT-X socket, so it cannot key a
//! transmitter or change what WSJT-X does.
//!
//! Everything but [`shell`] runs without a window and is what the tests drive.

pub mod core;
pub mod http;
pub mod listener;
pub mod outbox;
pub mod score;
pub mod settings;
pub mod shell;
