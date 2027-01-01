//! Versioned remote-control protocol and Noise IK end-to-end encrypted framing.
//!
//! This crate is pure protocol + cryptography with zero dependency on `ollie-engine`,
//! `ollie-storage`, `rusqlite`, `portable-pty`, or `tauri`, so both `Ollie.app` desktop
//! and the thin `src-mobile` iOS/Android shell can share exact wire types.

pub mod identity;
pub mod noise;
pub mod protocol;
#[cfg(feature = "net")]
pub mod mdns;
#[cfg(feature = "net")]
pub mod ws;

pub use identity::*;
pub use noise::*;
pub use protocol::*;
