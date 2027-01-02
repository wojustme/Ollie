//! Desktop LAN remote-control gateway for `Ollie.app`.

pub mod identity_store;
pub mod lan;
pub mod service;

pub use identity_store::{FileHostIdentityStore, HostIdentityStore, MemoryHostIdentityStore};
pub use lan::{enumerate_lan_endpoints, spawn_mdns_responder};
pub use service::{RemoteControlService, ThreadDeleteGuard};
