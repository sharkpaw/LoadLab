#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod settings;
mod tray;
mod vault;

use agent::Agent;
use serde::Serialize;
use settings::{host_name, server_url, Host, Settings, Store};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuBuilder, MenuItem, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

pub struct App {
    pub store: Mutex<Store>,
    pub agent: Agent,
    /// From an "Open in the LoadLab app" link; the person still has to confirm it
    invitation: Mutex<Option<Invitation>>,
    key: Mutex<Key>,
    quitting: AtomicBool,
}

/// Reading the key can take a while: the system may ask the person first.
#[derive(Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Key {
    Asking,
    Known,
    Missing,
}

#[derive(Serialize, Clone)]
struct Invitation {
    server: String,
    code: String,
}

#[derive(Serialize)]
struct View {
    settings: Settings,
    status: serde_json::Value,
    invitation: Option<Invitation>,
    key: Key,
    turkish: bool,
}

/// Passed at login, so the app comes up in the menu bar without a window.
const HIDDEN_ARG: &str = "--hidden";

pub fn is_turkish() -> bool {
    sys_locale::get_locale().is_some_and(|l| l.to_lowercase().starts_with("tr"))
}

// ---------------------------------------------------------------------------
// Commands of the bundled page. The dashboard is a remote page and cannot call them.
// ---------------------------------------------------------------------------

#[tauri::command]
fn view(app: State<App>) -> View {
    View {
        settings: app.store.lock().unwrap().settings.clone(),
        status: app.agent.status(),
        invitation: app.invitation.lock().unwrap().clone(),
        key: *app.key.lock().unwrap(),
        turkish: is_turkish(),
    }
}

/// Saves a change and tells the test server program.
fn change(app: &App, edit: impl FnOnce(&mut Settings)) -> Result<(), String> {
    let mut store = app.store.lock().unwrap();
    store.change(edit)?;
    app.agent.apply(&store.settings)
}

#[tauri::command]
fn set_paused(app: State<App>, paused: bool) -> Result<(), String> {
    change(&app, |s| s.paused = paused)
}

#[tauri::command]
fn set_limits(app: State<App>, cores: usize, max_vus: Option<u32>) -> Result<(), String> {
    change(&app, |s| {
        s.cores = cores;
        s.max_vus = max_vus.filter(|n| *n > 0);
    })
}

#[tauri::command]
fn allow_host(app: State<App>, host: String, private: bool) -> Result<(), String> {
    let host = host_name(&host, private)?;
    change(&app, |s| {
        // a private approval includes the plain one
        s.hosts.retain(|h| h.host != host);
        s.hosts.push(Host { host, private });
        s.hosts.sort_by(|a, b| a.host.cmp(&b.host));
    })
}

#[tauri::command]
fn remove_host(app: State<App>, host: String) -> Result<(), String> {
    change(&app, |s| s.hosts.retain(|h| h.host != host))
}

#[tauri::command]
fn stop_test(app: State<App>) -> Result<(), String> {
    app.agent.stop_test()
}

// waits for the answer of LoadLab, so it runs off the main thread
#[tauri::command(async)]
fn connect(app: State<App>, server: String, code: String) -> Result<(), String> {
    let origin = server_url(&server)?.origin().ascii_serialization();
    app.agent.pair(&origin, code.trim())?;
    *app.invitation.lock().unwrap() = None;
    *app.key.lock().unwrap() = Key::Known;
    app.store.lock().unwrap().change(|s| {
        s.server = Some(origin);
        s.paired = true;
    })
}

fn load_key(app: &AppHandle, agent: &Agent) {
    let state = app.state::<App>();
    *state.key.lock().unwrap() = Key::Asking;
    let found = vault::load().unwrap_or_else(|e| {
        eprintln!("Cannot read the key: {e}");
        None
    });
    let mut key = state.key.lock().unwrap();
    // connected with a new code in the meantime
    if *key != Key::Asking {
        return;
    }
    *key = match found {
        Some(credential) if agent.connect(&credential).is_ok() => Key::Known,
        _ => Key::Missing,
    };
}

#[tauri::command(async)]
fn disconnect(app: State<App>) -> Result<(), String> {
    let _ = app.agent.disconnect();
    app.store.lock().unwrap().change(|s| s.paired = false)?;
    vault::delete().map_err(|_| "keychain_failed".into())
}

#[tauri::command]
fn forget_invitation(app: State<App>) {
    *app.invitation.lock().unwrap() = None;
}

/// Shows the dashboard of LoadLab in this window. `server` is given the first time.
#[tauri::command]
fn show_dashboard(app: AppHandle, state: State<App>, server: Option<String>) -> Result<(), String> {
    if let Some(server) = server {
        let origin = server_url(&server)?.origin().ascii_serialization();
        state.store.lock().unwrap().change(|s| s.server = Some(origin))?;
    }
    open_dashboard(&app)
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main").ok_or_else(|| "no window".to_string())
}

fn home_url() -> Url {
    let base = if cfg!(any(windows, target_os = "android")) { "http://tauri.localhost" } else { "tauri://localhost" };
    Url::parse(&format!("{base}/index.html")).expect("a valid address")
}

fn show(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Ok(window) = main_window(app) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Without its window the app lives in the menu bar only, with no Dock icon.
fn hide(app: &AppHandle) {
    if let Ok(window) = main_window(app) {
        let _ = window.hide();
    }
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

pub fn open_home(app: &AppHandle) {
    show(app);
    if let Ok(window) = main_window(app) {
        let _ = window.navigate(home_url());
    }
}

pub fn open_dashboard(app: &AppHandle) -> Result<(), String> {
    let server = app.state::<App>().store.lock().unwrap().settings.server.clone().ok_or("no_server")?;
    let url = Url::parse(&server).map_err(|_| "invalid_url")?;
    show(app);
    main_window(app)?.navigate(url).map_err(|e| e.to_string())
}

fn open_external(url: &Url) {
    if !matches!(url.scheme(), "https" | "http") {
        return;
    }
    #[cfg(target_os = "macos")]
    let command = ("/usr/bin/open", vec![url.as_str()]);
    #[cfg(windows)]
    let command = ("rundll32", vec!["url.dll,FileProtocolHandler", url.as_str()]);
    #[cfg(target_os = "linux")]
    let command = ("xdg-open", vec![url.as_str()]);
    let _ = std::process::Command::new(command.0).args(command.1).spawn();
}

/// loadlab://pair?server=…&code=… and loadlab://computer. A web page can open such a link too, so it only fills in the
/// form: nothing is connected before the person has seen the address and agreed.
fn open_link(app: &AppHandle, url: &Url) {
    if url.host_str() == Some("pair") {
        let value = |name: &str| url.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned());
        if let (Some(server), Some(code)) = (value("server"), value("code")) {
            if let Ok(server) = server_url(&server) {
                let code: String = code.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect();
                *app.state::<App>().invitation.lock().unwrap() = Some(Invitation { server: server.origin().ascii_serialization(), code });
            }
        }
    }
    // navigating from inside a navigation event can hang
    let app = app.clone();
    std::thread::spawn(move || open_home(&app));
}

/// The window shows the bundled page and the chosen LoadLab; everything else opens in the browser.
fn may_navigate(app: &AppHandle, url: &Url) -> bool {
    if url.scheme() == "loadlab" {
        open_link(app, url);
        return false;
    }
    // not origin(): two tauri:// addresses never have the same one
    let home = home_url();
    if (url.scheme(), url.host_str()) == (home.scheme(), home.host_str()) || url.scheme() == "about" {
        return true;
    }
    let server = app.state::<App>().store.lock().unwrap().settings.server.clone();
    if server.and_then(|s| Url::parse(&s).ok()).is_some_and(|s| s.origin() == url.origin()) {
        return true;
    }
    open_external(url);
    false
}

// ---------------------------------------------------------------------------
// Menu, quitting, start
// ---------------------------------------------------------------------------

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let tr = is_turkish();
    let t = |tr_text: &'static str, en_text: &'static str| if tr { tr_text } else { en_text };
    let quit = MenuItem::with_id(app, "quit", t("LoadLab’den Çık", "Quit LoadLab"), true, Some("CmdOrCtrl+Q"))?;
    let app_menu = SubmenuBuilder::new(app, "LoadLab")
        .item(&PredefinedMenuItem::about(app, None, None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .separator()
        .item(&quit)
        .build()?;
    let edit = SubmenuBuilder::new(app, t("Düzen", "Edit")).undo().redo().separator().cut().copy().paste().select_all().build()?;
    let home = MenuItem::with_id(app, "home", t("Bu Bilgisayar", "This Computer"), true, Some("CmdOrCtrl+1"))?;
    let dashboard = MenuItem::with_id(app, "dashboard", t("LoadLab Paneli", "LoadLab Dashboard"), true, Some("CmdOrCtrl+2"))?;
    let reload = MenuItem::with_id(app, "reload", t("Yenile", "Reload"), true, Some("CmdOrCtrl+R"))?;
    let view = SubmenuBuilder::new(app, t("Görünüm", "View")).items(&[&home, &dashboard]).separator().item(&reload).build()?;
    let window = SubmenuBuilder::new(app, t("Pencere", "Window"))
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?)
        .build()?;
    MenuBuilder::new(app).items(&[&app_menu, &edit, &view, &window]).build()
}

fn quit(app: &AppHandle) {
    let state = app.state::<App>();
    if state.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Ok(window) = main_window(app) {
        let _ = window.hide();
    }
    let app = app.clone();
    std::thread::spawn(move || {
        app.state::<App>().agent.quit();
        app.exit(0);
    });
}

/// Quitting ends a running test, which is worth one question.
fn ask_to_quit(app: &AppHandle) {
    if !app.state::<App>().agent.status()["job"].is_object() {
        return quit(app);
    }
    let tr = is_turkish();
    let t = |tr_text: &str, en_text: &str| (if tr { tr_text } else { en_text }).to_string();
    let handle = app.clone();
    app.dialog()
        .message(t("Bu bilgisayarda bir test çalışıyor. Çıkarsanız test biter.", "A test is running on this computer. It ends if you quit."))
        .title("LoadLab")
        .buttons(MessageDialogButtons::OkCancelCustom(t("Testi Bitir ve Çık", "End Test and Quit"), t("Vazgeç", "Cancel")))
        .show(move |yes| {
            if yes {
                quit(&handle);
            }
        });
}

fn main() {
    let builder = tauri::Builder::default();
    // a second copy would work with the same key
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show(app)));
    let app = builder
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec![HIDDEN_ARG])))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![view, set_paused, set_limits, allow_host, remove_host, stop_test, connect, disconnect, forget_invitation, show_dashboard])
        .setup(|app| {
            let handle = app.handle().clone();
            let agent = Agent::new(app.path().app_cache_dir()?.join("runs"));
            app.manage(App { store: Mutex::new(Store::load(app.path().app_config_dir()?)), agent: agent.clone(), invitation: Mutex::new(None), key: Mutex::new(Key::Known), quitting: AtomicBool::new(false) });
            let starting = handle.clone();
            agent.start(move |agent| {
                let settings = starting.state::<App>().store.lock().unwrap().settings.clone();
                let _ = agent.apply(&settings);
                if settings.paired {
                    let (app, agent) = (starting.clone(), agent.clone());
                    std::thread::spawn(move || load_key(&app, &agent));
                }
            });
            app.set_menu(build_menu(&handle)?)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "quit" => ask_to_quit(app),
                "home" => open_home(app),
                "dashboard" => {
                    if open_dashboard(app).is_err() {
                        open_home(app);
                    }
                }
                "reload" => {
                    if let Ok(window) = main_window(app) {
                        let _ = window.reload();
                    }
                }
                _ => {}
            });
            tray::install(&handle, is_turkish())?;
            let hidden = std::env::args().any(|arg| arg == HIDDEN_ARG);
            #[cfg(target_os = "macos")]
            if hidden {
                let _ = handle.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .visible(!hidden)
                .title("LoadLab")
                .inner_size(1180.0, 800.0)
                .min_inner_size(420.0, 520.0)
                // lets the dashboard offer a way back to this computer's page
                .initialization_script("Object.defineProperty(window, '__LOADLAB_APP__', { value: true })")
                .on_navigation(move |url| may_navigate(&handle, url))
                .on_new_window(|url, _features| {
                    open_external(&url);
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                hide(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("cannot build the app");

    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            if !app.state::<App>().quitting.load(Ordering::SeqCst) {
                api.prevent_exit();
                ask_to_quit(app);
            }
        }
        RunEvent::Exit => app.state::<App>().agent.quit(),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show(app),
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            for url in urls.iter().filter(|u| u.scheme() == "loadlab") {
                open_link(app, url);
            }
        }
        _ => {}
    });
}
