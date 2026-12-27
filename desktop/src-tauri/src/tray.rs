use crate::{open_dashboard, open_home, set_paused, App};
use serde_json::Value;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, MenuBuilder, MenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_autostart::ManagerExt;

struct Tray {
    icon: TrayIcon<Wry>,
    status: MenuItem<Wry>,
    detail: MenuItem<Wry>,
    stop: MenuItem<Wry>,
    pause: CheckMenuItem<Wry>,
}

/// Two lines for the menu and a short text next to the icon while a test runs.
fn describe(status: &Value, tr: bool) -> (String, String, Option<String>) {
    let t = |tr_text: &str, en_text: &str| (if tr { tr_text } else { en_text }).to_string();
    let job = &status["job"];
    if job.is_object() {
        let rps = job["rps"].as_f64().unwrap_or(0.0).round();
        let vus = job["vus"].as_f64().unwrap_or(0.0).round();
        let name = format!("{} · {}", job["name"].as_str().unwrap_or(""), job["host"].as_str().unwrap_or(""));
        let detail = if tr { format!("{vus} kullanıcı · saniyede {rps} istek") } else { format!("{vus} users · {rps} requests/s") };
        return (name, detail, Some(format!("{rps}/s")));
    }
    let line = if status["paused"] == Value::Bool(true) && status["connection"] != "unpaired" {
        t("Duraklatıldı", "Paused")
    } else {
        match status["connection"].as_str() {
            Some("online") => t("Hazır, test bekliyor", "Ready for tests"),
            Some("connecting") => t("Bağlanıyor…", "Connecting…"),
            Some("offline") => t("LoadLab’e ulaşılamıyor", "LoadLab cannot be reached"),
            Some("revoked") => t("Bağlantı iptal edildi", "Connection was revoked"),
            Some(_) => t("LoadLab’e bağlı değil", "Not connected to LoadLab"),
            None => t("Başlatılıyor…", "Starting…"),
        }
    };
    let detail = status["name"].as_str().unwrap_or("LoadLab").to_string();
    (line, detail, None)
}

pub fn install(app: &AppHandle, tr: bool) -> tauri::Result<()> {
    let t = |tr_text: &'static str, en_text: &'static str| if tr { tr_text } else { en_text };
    let none = None::<&str>;
    let status = MenuItem::with_id(app, "status", "…", false, none)?;
    let detail = MenuItem::with_id(app, "detail", "LoadLab", false, none)?;
    let home = MenuItem::with_id(app, "home", t("Bu Bilgisayar", "This Computer"), true, none)?;
    let dashboard = MenuItem::with_id(app, "dashboard", t("LoadLab Paneli", "LoadLab Dashboard"), true, none)?;
    let stop = MenuItem::with_id(app, "stop", t("Testi Durdur", "Stop Test"), false, none)?;
    let paused = app.state::<App>().store.lock().unwrap().settings.paused;
    let pause = CheckMenuItem::with_id(app, "pause", t("Yeni Test Alma", "Take No New Tests"), true, paused, none)?;
    let login = CheckMenuItem::with_id(app, "login", t("Oturum Açılınca Başlat", "Open at Login"), true, app.autolaunch().is_enabled().unwrap_or(false), none)?;
    let quit = MenuItem::with_id(app, "quit", t("LoadLab’den Çık", "Quit LoadLab"), true, none)?;
    let menu = MenuBuilder::new(app)
        .items(&[&status, &detail])
        .separator()
        .items(&[&home, &dashboard])
        .separator()
        .items(&[&stop, &pause, &login])
        .separator()
        .item(&quit)
        .build()?;
    let login_item = login.clone();
    let icon = TrayIconBuilder::with_id("main")
        .icon_templated(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "stop" => {
                let _ = app.state::<App>().agent.stop_test();
            }
            "pause" => {
                let now = app.state::<App>().store.lock().unwrap().settings.paused;
                let _ = set_paused(app.state(), !now);
            }
            "login" => {
                let want = login_item.is_checked().unwrap_or(false);
                // a new macOS account may not have the folder that login items go to
                #[cfg(target_os = "macos")]
                if let Some(home) = std::env::var_os("HOME") {
                    let _ = std::fs::create_dir_all(std::path::Path::new(&home).join("Library/LaunchAgents"));
                }
                let launch = app.autolaunch();
                if (if want { launch.enable() } else { launch.disable() }).is_err() {
                    let _ = login_item.set_checked(!want);
                }
            }
            "home" => open_home(app),
            "dashboard" => {
                if open_dashboard(app).is_err() {
                    open_home(app);
                }
            }
            // "quit" also exists in the app menu and is handled there
            _ => {}
        })
        .build(app)?;
    let tray = Tray { icon, status, detail, stop, pause };
    let app = app.clone();
    std::thread::spawn(move || loop {
        let state = app.state::<App>();
        let status = state.agent.status();
        let (line, detail, title) = describe(&status, tr);
        let _ = tray.status.set_text(line);
        let _ = tray.detail.set_text(detail);
        let _ = tray.stop.set_enabled(status["job"].is_object());
        let _ = tray.pause.set_checked(state.store.lock().unwrap().settings.paused);
        let _ = tray.icon.set_title(title);
        std::thread::sleep(Duration::from_secs(1));
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_menu_says_what_the_computer_is_doing() {
        assert_eq!(describe(&Value::Null, false).0, "Starting…");
        assert_eq!(describe(&json!({"connection":"online","paused":false,"name":"Mac"}), false), ("Ready for tests".into(), "Mac".into(), None));
        assert_eq!(describe(&json!({"connection":"online","paused":true}), true).0, "Duraklatıldı");
        let (name, detail, title) = describe(&json!({"connection":"online","job":{"name":"Checkout","host":"shop.example.com","vus":12,"rps":34.4}}), false);
        assert_eq!((name.as_str(), detail.as_str(), title.as_deref()), ("Checkout · shop.example.com", "12 users · 34 requests/s", Some("34/s")));
    }
}
