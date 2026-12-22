//! Sign-ins in the OS keychain — Keychain on macOS, Credential Manager on
//! Windows, Secret Service on Linux. Never the SQLite file, which is readable
//! by anything running as the user.
//!
//! macOS decides who may read an item when the item is created, and saving over
//! it later leaves that decision alone. Two things are recorded: the app's
//! signature, and a "partition" — the signer's Apple team, or, for a signature
//! with no team behind it, the hash of that exact build. The app used to be
//! signed with a self-made certificate, so every item was tied to one build and
//! each rebuild asked for the login password again. It's now signed with an
//! Apple Development certificate, but the items from before still carry the old
//! terms. So items live under new names, and one found under its old name is
//! moved the first time it's needed. That read is the last that should prompt.

use anyhow::{Context, Result};
use std::sync::Mutex;

/// One move at a time, so two readers of the same item can't both prompt.
static MOVING: Mutex<()> = Mutex::new(());

/// One kind of saved sign-in, keyed by account address.
pub struct Vault {
    pub service: &'static str,
    /// The name used before the app was signed with a team's certificate.
    pub old_service: &'static str,
}

impl Vault {
    pub fn save(&self, account: &str, secret: &str) -> Result<()> {
        self.save_in(&System, account, secret)
    }

    /// Blocking: macOS may stop to ask the user.
    pub fn load(&self, account: &str) -> Result<Option<String>> {
        self.load_from(&System, account)
    }

    pub fn delete(&self, account: &str) -> Result<()> {
        self.delete_from(&System, account)
    }

    fn save_in(&self, items: &impl Items, account: &str, secret: &str) -> Result<()> {
        items.set(self.service, account, secret)?;
        self.drop_old(items, account);
        Ok(())
    }

    fn load_from(&self, items: &impl Items, account: &str) -> Result<Option<String>> {
        let _moving = MOVING.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(secret) = items.get(self.service, account)? {
            return Ok(Some(secret));
        }
        let Some(secret) = items.get(self.old_service, account)? else {
            return Ok(None);
        };
        // The old item goes only once the new one is written, so a failure at
        // any point leaves a copy that works.
        match items.set(self.service, account, &secret) {
            Ok(()) => self.drop_old(items, account),
            Err(e) => tracing::warn!("could not move the keychain entry for {account}: {e:#}"),
        }
        Ok(Some(secret))
    }

    fn delete_from(&self, items: &impl Items, account: &str) -> Result<()> {
        // Old first: left behind, it would be moved back into use.
        items.remove(self.old_service, account)?;
        items.remove(self.service, account)
    }

    fn drop_old(&self, items: &impl Items, account: &str) {
        if let Err(e) = items.remove(self.old_service, account) {
            tracing::warn!("could not remove the old keychain entry for {account}: {e:#}");
        }
    }
}

/// What a keychain does, so the move can be tested without a real one.
trait Items {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>>;
    fn set(&self, service: &str, account: &str, secret: &str) -> Result<()>;
    /// Removing what isn't there is fine.
    fn remove(&self, service: &str, account: &str) -> Result<()>;
}

struct System;

impl System {
    fn entry(service: &str, account: &str) -> Result<keyring::Entry> {
        keyring::Entry::new(service, account).context("opening the system keychain")
    }
}

impl Items for System {
    fn get(&self, service: &str, account: &str) -> Result<Option<String>> {
        match System::entry(service, account)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e).context("reading the saved sign-in from the keychain"),
        }
    }

    fn set(&self, service: &str, account: &str, secret: &str) -> Result<()> {
        System::entry(service, account)?
            .set_password(secret)
            .context("saving the sign-in to the keychain")
    }

    /// `keyring` reads an item before deleting it, which on an old item would
    /// ask for the password a second time. This doesn't read it.
    #[cfg(target_os = "macos")]
    fn remove(&self, service: &str, account: &str) -> Result<()> {
        const NOT_FOUND: i32 = -25300; // errSecItemNotFound
        match security_framework::passwords::delete_generic_password(service, account) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == NOT_FOUND => Ok(()),
            Err(e) => Err(e).context("removing the saved sign-in from the keychain"),
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn remove(&self, service: &str, account: &str) -> Result<()> {
        match System::entry(service, account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e).context("removing the saved sign-in from the keychain"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    const VAULT: Vault = Vault { service: "new", old_service: "old" };
    const ME: &str = "me@gmail.com";

    #[derive(Default)]
    struct Fake {
        items: RefCell<HashMap<String, String>>,
        old_reads: Cell<u32>,
        full: bool,
    }

    impl Fake {
        fn with(service: &str, secret: &str) -> Fake {
            let fake = Fake::default();
            fake.items.borrow_mut().insert(service.into(), secret.into());
            fake
        }
        fn holds(&self, service: &str) -> Option<String> {
            self.items.borrow().get(service).cloned()
        }
    }

    impl Items for Fake {
        fn get(&self, service: &str, _: &str) -> Result<Option<String>> {
            if service == "old" {
                self.old_reads.set(self.old_reads.get() + 1);
            }
            Ok(self.holds(service))
        }
        fn set(&self, service: &str, _: &str, secret: &str) -> Result<()> {
            anyhow::ensure!(!self.full, "refused");
            self.items.borrow_mut().insert(service.into(), secret.into());
            Ok(())
        }
        fn remove(&self, service: &str, _: &str) -> Result<()> {
            self.items.borrow_mut().remove(service);
            Ok(())
        }
    }

    #[test]
    fn an_old_item_is_read_once_and_moved() {
        let fake = Fake::with("old", "token");
        for _ in 0..2 {
            assert_eq!(VAULT.load_from(&fake, ME).unwrap().as_deref(), Some("token"));
        }
        assert_eq!(fake.old_reads.get(), 1);
        assert_eq!(fake.holds("new").as_deref(), Some("token"));
        assert_eq!(fake.holds("old"), None);
    }

    #[test]
    fn a_failed_move_keeps_the_sign_in() {
        let fake = Fake { full: true, ..Fake::with("old", "token") };
        assert_eq!(VAULT.load_from(&fake, ME).unwrap().as_deref(), Some("token"));
        assert_eq!(fake.holds("old").as_deref(), Some("token"));
    }

    #[test]
    fn saving_and_deleting_leave_no_old_copy() {
        let fake = Fake::with("old", "stale");
        VAULT.save_in(&fake, ME, "fresh").unwrap();
        assert_eq!(fake.holds("old"), None);
        assert_eq!(VAULT.load_from(&fake, ME).unwrap().as_deref(), Some("fresh"));

        let fake = Fake::with("old", "stale");
        VAULT.delete_from(&fake, ME).unwrap();
        assert_eq!(VAULT.load_from(&fake, ME).unwrap(), None);
    }
}
