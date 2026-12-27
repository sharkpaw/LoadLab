//! The key of this computer lives in the system's credential store: Keychain, Credential Manager or Secret Service.
use serde::{Deserialize, Serialize};

// a development build keeps away from the installed app's entry
const SERVICE: &str = if cfg!(debug_assertions) { "io.github.loadlab.desktop.dev" } else { "io.github.loadlab.desktop" };
const ITEM: &str = "test-server-key";

#[derive(Serialize, Deserialize, Clone)]
pub struct Credential {
    pub server: String,
    pub key: String,
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, ITEM).map_err(|e| e.to_string())
}

/// Reading can also fail because the person declined the prompt.
pub fn load() -> Result<Option<Credential>, String> {
    match entry()?.get_password() {
        Ok(value) => serde_json::from_str(&value).map(Some).map_err(|e| e.to_string()),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn save(credential: &Credential) -> Result<(), String> {
    let value = serde_json::to_string(credential).map_err(|e| e.to_string())?;
    entry()?.set_password(&value).map_err(|e| e.to_string())
}

pub fn delete() -> Result<(), String> {
    match entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
