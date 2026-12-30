//! OSN Companion: reads the files WSJT-X or JTDX writes and listens to WSJT-X's UDP messages,
//! shows a score beside the stations it is decoding, and, only if the operator opts in, sends
//! contact-outcome records.
//!
//! It only reads and listens. Nothing here writes to the WSJT-X socket or to the program's
//! files, so it cannot key a transmitter or change what WSJT-X does.
//!
//! Everything but [`shell`] runs without a window and is what the tests drive.

pub mod core;
pub mod files;
pub mod heard_outbox;
pub mod heard_words;
pub mod history;
pub mod history_words;
pub mod http;
pub mod listener;
pub mod live_hours;
pub mod outbox;
pub mod score;
pub mod settings;
pub mod shell;
pub mod update;
pub mod wsjtx_ini;
