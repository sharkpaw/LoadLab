//! The test server program (server/src/agent.ts), started next to the app. It gets its key and settings as JSON lines
//! over stdin, so they are in no argument, environment variable or file, and it ends when that pipe closes.
use crate::settings::Settings;
use crate::vault::{self, Credential};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

type Reply = Result<Credential, String>;

#[derive(Default)]
struct Shared {
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
    status: Mutex<Value>,
    /// Somebody waits for the answer to "pair"
    pairing: Mutex<Option<mpsc::Sender<Reply>>>,
    quitting: AtomicBool,
}

#[derive(Clone)]
pub struct Agent {
    shared: Arc<Shared>,
    program: PathBuf,
    k6: PathBuf,
    work_dir: PathBuf,
}

/// Bundled programs are next to the app's own one.
fn sibling(name: &str) -> PathBuf {
    let dir = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)).unwrap_or_default();
    dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
}

impl Agent {
    pub fn new(work_dir: PathBuf) -> Self {
        Agent { shared: Arc::default(), program: sibling("loadlab-agent"), k6: sibling("k6"), work_dir }
    }

    pub fn status(&self) -> Value {
        self.shared.status.lock().unwrap().clone()
    }

    fn send(&self, command: Value) -> Result<(), String> {
        let mut stdin = self.shared.stdin.lock().unwrap();
        let pipe = stdin.as_mut().ok_or("agent_stopped")?;
        writeln!(pipe, "{command}").and_then(|_| pipe.flush()).map_err(|_| "agent_stopped".to_string())
    }

    pub fn apply(&self, s: &Settings) -> Result<(), String> {
        self.send(json!({ "do": "settings", "paused": s.paused, "cores": s.cores, "maxVus": s.max_vus, "hosts": s.hosts }))
    }

    pub fn connect(&self, c: &Credential) -> Result<(), String> {
        self.send(json!({ "do": "connect", "server": c.server, "key": c.key }))
    }

    pub fn disconnect(&self) -> Result<(), String> {
        self.send(json!({ "do": "disconnect" }))
    }

    pub fn stop_test(&self) -> Result<(), String> {
        self.send(json!({ "do": "stop" }))
    }

    /// Swaps a pairing code for a key, which is stored before this returns.
    pub fn pair(&self, server: &str, code: &str) -> Reply {
        let (tx, rx) = mpsc::channel();
        *self.shared.pairing.lock().unwrap() = Some(tx);
        self.send(json!({ "do": "pair", "server": server, "code": code }))?;
        rx.recv_timeout(Duration::from_secs(25)).unwrap_or_else(|_| Err("no_answer".into()))
    }

    /// Starts the program and keeps it running. `begin` sends settings and key to every new process.
    pub fn start(&self, begin: impl Fn(&Agent) + Send + 'static) {
        let agent = self.clone();
        std::thread::spawn(move || {
            while !agent.shared.quitting.load(Ordering::SeqCst) {
                let started = Instant::now();
                match agent.spawn() {
                    Ok(stdout) => {
                        begin(&agent);
                        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                            agent.hear(&line);
                        }
                    }
                    Err(e) => eprintln!("Cannot start the test server program: {e}"),
                }
                *agent.shared.stdin.lock().unwrap() = None;
                *agent.shared.status.lock().unwrap() = Value::Null;
                if let Some(mut child) = agent.shared.child.lock().unwrap().take() {
                    let _ = child.wait();
                }
                // it should never end by itself; if it does so at once, do not spin
                std::thread::sleep(if started.elapsed() > Duration::from_secs(60) { Duration::from_secs(1) } else { Duration::from_secs(10) });
            }
        });
    }

    fn spawn(&self) -> std::io::Result<std::process::ChildStdout> {
        let mut command = Command::new(&self.program);
        // none of the owner's environment, which could hold proxies or tokens
        command.arg("--stdio").env_clear().env("K6_BIN", &self.k6).env("WORK_DIR", &self.work_dir);
        for name in ["HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMPDIR"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // no console window
        }
        let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn()?;
        *self.shared.stdin.lock().unwrap() = child.stdin.take();
        let stdout = child.stdout.take().expect("stdout is a pipe");
        *self.shared.child.lock().unwrap() = Some(child);
        Ok(stdout)
    }

    fn hear(&self, line: &str) {
        let Ok(mut message) = serde_json::from_str::<Value>(line) else { return };
        if message.get("status").is_some() {
            *self.shared.status.lock().unwrap() = message["status"].take();
        } else if let Some(paired) = message.get("paired") {
            let reply = serde_json::from_value::<Credential>(paired.clone())
                .map_err(|e| e.to_string())
                .and_then(|c| vault::save(&c).map(|_| c).map_err(|_| "keychain_failed".to_string()));
            self.answer(reply);
        } else if let Some(error) = message.get("error").and_then(Value::as_str) {
            self.answer(Err(error.to_string()));
        } else if let Some(log) = message.get("log").and_then(Value::as_str) {
            eprintln!("{log}");
        }
    }

    fn answer(&self, reply: Reply) {
        if let Some(waiting) = self.shared.pairing.lock().unwrap().take() {
            let _ = waiting.send(reply);
        }
    }

    /// Closes the pipe: the program ends its test, reports that and exits.
    pub fn quit(&self) {
        self.shared.quitting.store(true, Ordering::SeqCst);
        *self.shared.stdin.lock().unwrap() = None;
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            match self.shared.child.lock().unwrap().as_mut() {
                None => return,
                Some(child) => match child.try_wait() {
                    Ok(None) if Instant::now() < deadline => {}
                    Ok(None) => {
                        let _ = child.kill();
                        return;
                    }
                    _ => return,
                },
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}
