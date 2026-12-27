//! What the owner of this computer decided. Nothing in here is secret; the key is in the credential store.
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::Url;

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Host {
    pub host: String,
    pub private: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Settings {
    /// Address of LoadLab, for its dashboard
    pub server: Option<String>,
    /// There should be a key in the credential store. Without one the system is not asked, so no prompt appears.
    pub paired: bool,
    pub paused: bool,
    pub cores: usize,
    pub max_vus: Option<u32>,
    pub hosts: Vec<Host>,
}

pub fn total_cores() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}

impl Default for Settings {
    fn default() -> Self {
        // half of the computer stays free for its owner
        Settings { server: None, paired: false, paused: false, cores: (total_cores() / 2).max(1), max_vus: None, hosts: Vec::new() }
    }
}

pub struct Store {
    file: PathBuf,
    pub settings: Settings,
}

impl Store {
    pub fn load(dir: PathBuf) -> Self {
        let file = dir.join("settings.json");
        let settings = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Store { file, settings }
    }

    pub fn change(&mut self, edit: impl FnOnce(&mut Settings)) -> Result<(), String> {
        let mut next = self.settings.clone();
        edit(&mut next);
        next.cores = next.cores.clamp(1, total_cores());
        let dir = self.file.parent().ok_or("no folder")?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        // replaced as a whole, so a crash cannot leave half a file
        let temp = self.file.with_extension("tmp");
        std::fs::write(&temp, serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(&temp, &self.file).map_err(|e| e.to_string())?;
        self.settings = next;
        Ok(())
    }
}

/// The address of a LoadLab. The key is sent there, so it has to be HTTPS; only this computer itself may use HTTP.
pub fn server_url(raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    let with_scheme = if raw.contains("://") { raw.to_string() } else { format!("https://{raw}") };
    let url = Url::parse(&with_scheme).map_err(|_| "invalid_url")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err("https_required".into());
    }
    if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err("invalid_url".into());
    }
    Ok(url)
}

/// The same names that the test server program accepts.
pub fn host_name(raw: &str, private: bool) -> Result<String, String> {
    let host = raw.trim().to_lowercase();
    // people paste whole addresses
    let host = host.split_once("://").map_or(host.as_str(), |(_, rest)| rest).split(['/', '?', '#']).next().unwrap_or("").to_string();
    let host = if host.starts_with('[') { host.split_inclusive(']').next().unwrap_or("").to_string() } else { host.split(':').next().unwrap_or("").to_string() };
    if host == "*" {
        return if private { Err("invalid_host".into()) } else { Ok(host) };
    }
    let name = host.strip_prefix("*.").unwrap_or(&host);
    let v6 = name.starts_with('[') && name.ends_with(']') && name[1..name.len() - 1].chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.');
    let ok = !name.is_empty() && host.len() <= 255 && (v6 || name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "_.-".contains(c)));
    if ok {
        Ok(host)
    } else {
        Err("invalid_host".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_key_only_goes_to_https_or_this_computer() {
        for ok in ["https://loadlab.example.com", "loadlab.example.com", "https://loadlab.example.com:8443/", "http://localhost:8080"] {
            assert!(server_url(ok).is_ok(), "{ok}");
        }
        for bad in ["http://loadlab.example.com", "https://user@example.com", "https://example.com/path", "https://example.com/?x=1", "ftp://example.com", "", "http://localhost.example.com"] {
            assert!(server_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn hosts_are_names_without_anything_around_them() {
        assert_eq!(host_name(" https://Shop.example.com:8443/cart?x ", false).unwrap(), "shop.example.com");
        assert_eq!(host_name("*.example.com", false).unwrap(), "*.example.com");
        assert_eq!(host_name("http://[::1]:8080/", true).unwrap(), "[::1]");
        assert_eq!(host_name("*", false).unwrap(), "*");
        for (bad, private) in [("*", true), ("", false), ("a b", false), ("shop.*", false), ("\"x\"", false)] {
            assert!(host_name(bad, private).is_err(), "{bad}");
        }
    }

    #[test]
    fn settings_survive_a_restart_and_keep_the_cores_in_range() {
        let dir = std::env::temp_dir().join(format!("loadlab-settings-{}", std::process::id()));
        let mut store = Store::load(dir.clone());
        assert!(!store.settings.paused && store.settings.hosts.is_empty());
        store
            .change(|s| {
                s.cores = 10_000;
                s.hosts.push(Host { host: "shop.example.com".into(), private: false });
            })
            .unwrap();
        let again = Store::load(dir.clone());
        assert_eq!(again.settings.cores, total_cores());
        assert_eq!(again.settings.hosts.len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
