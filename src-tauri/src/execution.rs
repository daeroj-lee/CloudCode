use cloudcode_core::{Store, Uuid};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub type Result<T> = std::result::Result<T, String>;
pub type Events = Arc<dyn Fn(Value) + Send + Sync>;
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Forward {
    pub local_port: u16,
    pub remote_port: u16,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Target {
    Local,
    Ssh {
        alias: String,
        root: String,
        forwards: Vec<Forward>,
    },
}

pub fn validate_target(target: &Target) -> Result<()> {
    if let Target::Ssh {
        alias,
        root,
        forwards,
    } = target
    {
        if alias.is_empty()
            || alias.len() > 128
            || alias.starts_with('-')
            || !alias
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-@".contains(&c))
        {
            return Err("Choose an SSH config alias or user@hostname without spaces.".into());
        }
        if !root.starts_with('/') || root.len() > 4096 || root.chars().any(char::is_control) {
            return Err(
                "SSH workspace requires an absolute POSIX directory, such as /Users/name/project."
                    .into(),
            );
        }
        if forwards.len() > 10
            || forwards
                .iter()
                .any(|f| f.local_port == 0 || f.remote_port == 0)
        {
            return Err("Use up to ten nonzero forwarding ports.".into());
        }
        let mut ports = std::collections::HashSet::new();
        if forwards.iter().any(|f| !ports.insert(f.local_port)) {
            return Err("Local forwarding ports must be unique.".into());
        }
    }
    Ok(())
}
pub fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}
pub fn ssh_executable() -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
            .join("System32/OpenSSH/ssh.exe")
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("/usr/bin/ssh")
    }
}
pub fn shell_executable() -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
            .join("System32/WindowsPowerShell/v1.0/powershell.exe")
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from("/bin/zsh"))
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from("/bin/bash"))
    }
}
pub fn ssh_args(alias: &str, interactive: bool) -> Vec<String> {
    let mut args: Vec<String> = [
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ConnectionAttempts=1",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=2",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ForwardX11=no",
        "-o",
        "PermitLocalCommand=no",
        "-o",
        "RemoteCommand=none",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPath=none",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if interactive {
        args.push("-tt".into());
    } else {
        args.extend([
            "-T".into(),
            "-o".into(),
            "BatchMode=yes".into(),
            "-o".into(),
            "ClearAllForwardings=yes".into(),
        ]);
    }
    args.push(alias.into());
    args
}
pub fn local_root(store: &Store, workspace: Uuid) -> Result<PathBuf> {
    store.resolve(workspace, "", false)
}
fn forward_terminal_batches(receive: std::sync::mpsc::Receiver<Vec<u8>>, id: Uuid, emit: Events) {
    use std::sync::mpsc::RecvTimeoutError;
    let mut carry = None;
    loop {
        let Some(mut bytes) = carry.take().or_else(|| receive.recv().ok()) else {
            break;
        };
        let deadline = Instant::now() + Duration::from_millis(8);
        let mut closed = false;
        while bytes.len() < 32768 {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            match receive.recv_timeout(remaining) {
                Ok(next) => {
                    if bytes.len() + next.len() > 32768 {
                        carry = Some(next);
                        break;
                    }
                    bytes.extend_from_slice(&next);
                }
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    closed = true;
                    break;
                }
            }
        }
        emit(json!({"kind":"terminal-data","sessionId":id,"bytes":bytes}));
        if closed {
            break;
        }
    }
    emit(json!({"kind":"terminal-exit","sessionId":id}));
}
pub struct Session {
    pub workspace: Uuid,
    pub target: Target,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    _group: ProcessGroup,
}
pub struct Terminals {
    sessions: Mutex<HashMap<Uuid, Session>>,
}
impl Default for Terminals {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }
}
impl Terminals {
    pub fn open(
        &self,
        store: &Store,
        workspace: Uuid,
        target: Target,
        emit: Events,
    ) -> Result<Uuid> {
        validate_target(&target)?;
        let root = local_root(store, workspace)?;
        let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        if sessions.len() >= 8 {
            return Err("Close a terminal before opening another (limit eight).".into());
        }
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
        let mut command = match &target {
            Target::Local => {
                let mut c = CommandBuilder::new(shell_executable());
                if cfg!(windows) {
                    c.args(["-NoLogo", "-NoProfile"]);
                }
                c.cwd(root);
                c
            }
            Target::Ssh {
                alias,
                root,
                forwards,
            } => {
                let mut c = CommandBuilder::new(ssh_executable());
                let mut args = ssh_args(alias, true);
                args.pop();
                args.extend([
                    "-o".into(),
                    "ExitOnForwardFailure=yes".into(),
                    "-o".into(),
                    "ClearAllForwardings=yes".into(),
                ]);
                // Explicit rules belong only to this terminal-owned connection.
                if !forwards.is_empty() {
                    args.truncate(args.len() - 2);
                    args.extend(["-o".into(), "ClearAllForwardings=no".into()]);
                }
                for f in forwards {
                    args.extend([
                        "-L".into(),
                        format!("127.0.0.1:{}:127.0.0.1:{}", f.local_port, f.remote_port),
                    ]);
                }
                args.push(alias.clone());
                args.push(format!(
                    "cd -- {} && exec \"${{SHELL:-/bin/sh}}\" -l",
                    quote(root)
                ));
                c.args(args);
                c
            }
        };
        command.env("TERM", "xterm-256color");
        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(|e| format!("Could not start terminal: {e}"))?;
        let group = ProcessGroup::attach_pty(&mut child)?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let id = Uuid::new_v4();
        sessions.insert(
            id,
            Session {
                workspace,
                target,
                master: pair.master,
                writer,
                child,
                _group: group,
            },
        );
        let (send, receive) = std::sync::mpsc::sync_channel(8);
        std::thread::spawn(move || {
            let mut buffer = [0; 8192];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(size) => {
                        if send.send(buffer[..size].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        std::thread::spawn(move || forward_terminal_batches(receive, id, emit));
        Ok(id)
    }
    pub fn list(&self, workspace: Uuid) -> Result<Vec<Value>> {
        let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        Ok(sessions.iter_mut().filter(|(_, s)| s.workspace == workspace).map(|(id, s)| json!({"id":id,"target":s.target,"exited":s.child.try_wait().ok().flatten().is_some()})).collect())
    }
    pub fn target(&self, id: Uuid, workspace: Uuid) -> Result<Target> {
        let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions
            .get_mut(&id)
            .ok_or("Terminal is closed. Open a terminal before starting an agent.")?;
        if session.workspace != workspace {
            return Err("Terminal belongs to another workspace.".into());
        }
        if session
            .child
            .try_wait()
            .map_err(|e| e.to_string())?
            .is_some()
        {
            return Err("Terminal disconnected. Reconnect before running tools.".into());
        }
        Ok(session.target.clone())
    }
    pub fn write(&self, id: Uuid, data: &str) -> Result<()> {
        if data.len() > 65536 {
            return Err("Terminal input exceeds 64 KiB.".into());
        }
        let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions.get_mut(&id).ok_or("Terminal is closed.")?;
        session
            .writer
            .write_all(data.as_bytes())
            .and_then(|_| session.writer.flush())
            .map_err(|e| e.to_string())
    }
    pub fn resize(&self, id: Uuid, rows: u16, cols: u16) -> Result<()> {
        if !(2..=500).contains(&rows) || !(2..=500).contains(&cols) {
            return Err("Invalid terminal size.".into());
        }
        self.sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)
            .ok_or("Terminal is closed.")?
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())
    }
    pub fn close(&self, id: Uuid) -> Result<()> {
        if let Some(mut s) = self.sessions.lock().map_err(|e| e.to_string())?.remove(&id) {
            let _ = s.child.kill();
            let _ = s.child.wait();
        }
        Ok(())
    }
    pub fn shutdown(&self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            for (_, mut s) in sessions.drain() {
                let _ = s.child.kill();
                let _ = s.child.wait();
            }
        }
    }
}
impl Drop for Terminals {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn bounded(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.into();
    }
    let mut head = limit / 2;
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    let mut tail = text.len() - limit / 2;
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    format!("{}\n[OUTPUT TRUNCATED]\n{}", &text[..head], &text[tail..])
}
pub(crate) fn hidden(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
}
fn kill_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        let mut kill = Command::new(
            PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
                .join("System32/taskkill.exe"),
        );
        kill.args(["/F", "/T", "/PID", &child.id().to_string()]);
        hidden(&mut kill);
        let _ = kill.output();
    }
    let _ = child.kill();
    let _ = child.wait();
}
pub fn run(
    command: Command,
    input: Option<Vec<u8>>,
    cancel: Arc<AtomicBool>,
    emit: Events,
) -> Result<Value> {
    run_limited(command, input, cancel, emit, Duration::from_secs(60))
}
pub fn run_limited(
    mut command: Command,
    input: Option<Vec<u8>>,
    cancel: Arc<AtomicBool>,
    emit: Events,
    timeout: Duration,
) -> Result<Value> {
    if cancel.load(Ordering::SeqCst) {
        return Err("Command cancelled before execution.".into());
    }
    hidden(&mut command);
    command
        .env("CI", "1")
        .env("NONINTERACTIVE", "1")
        .env("HOMEBREW_NO_INTERACTIVE", "1")
        .env("DEBIAN_FRONTEND", "noninteractive");
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start command: {e}"))?;
    let job = ProcessGroup::attach(&mut child)?;
    let stdin = child.stdin.take();
    let writer = std::thread::spawn(move || {
        if let (Some(mut pipe), Some(bytes)) = (stdin, input) {
            let _ = pipe.write_all(&bytes);
        }
    });
    let output = Arc::new(Mutex::new(String::new()));
    let retained = Arc::new(Mutex::new((String::new(), false)));
    let mut readers = Vec::new();
    for (stream_index, mut stream) in [
        Box::new(child.stdout.take().ok_or("Missing stdout")?) as Box<dyn Read + Send>,
        Box::new(child.stderr.take().ok_or("Missing stderr")?) as Box<dyn Read + Send>,
    ]
    .into_iter()
    .enumerate()
    {
        let output = output.clone();
        let retained = retained.clone();
        let emit = emit.clone();
        readers.push(std::thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(n) = stream.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let text = String::from_utf8_lossy(&buf[..n]);
                emit(json!({"kind":"command-output", "stream":if stream_index == 0 {"stdout"} else {"stderr"}, "text":text}));
                if let Ok(mut result) = output.lock() {
                    result.push_str(&text);
                    if result.len() > 32768 {
                        *result = bounded(&result, 16384);
                    }
                }
                if let Ok(mut full) = retained.lock() {
                    if !full.1 {
                        let remaining =
                            crate::tool_output::MAX_RETAINED_OUTPUT_BYTES.saturating_sub(full.0.len());
                        if text.len() <= remaining {
                            full.0.push_str(&text);
                        } else {
                            let mut end = remaining;
                            while end > 0 && !text.is_char_boundary(end) {
                                end -= 1;
                            }
                            full.0.push_str(&text[..end]);
                            full.1 = true;
                        }
                    }
                }
            }
        }));
    }
    let start = Instant::now();
    let outcome = loop {
        if cancel.load(Ordering::SeqCst) {
            kill_tree(&mut child);
            break Err("Command cancelled.".into());
        }
        if start.elapsed() > timeout {
            kill_tree(&mut child);
            break Err(format!("Command timed out after {} seconds. Run persistent servers separately in the terminal.", timeout.as_secs()));
        }
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status.code().unwrap_or(-1)),
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => {
                kill_tree(&mut child);
                break Err(e.to_string());
            }
        }
    };
    // Detached descendants may retain inherited pipes. Do not wait indefinitely for EOF.
    drop(job);
    let drain = Instant::now();
    while (!writer.is_finished() || readers.iter().any(|r| !r.is_finished()))
        && drain.elapsed() < Duration::from_secs(2)
    {
        std::thread::sleep(Duration::from_millis(10));
    }
    let text = output.lock().map_err(|e| e.to_string())?.clone();
    let (retained_text, retained_truncated) = {
        let guard = retained.lock().map_err(|e| e.to_string())?;
        (guard.0.clone(), guard.1)
    };
    outcome.map(|code| {
        json!({
            "exitCode": code,
            "output": bounded(&text, 16000),
            "retainedOutput": retained_text,
            "retainedTruncated": retained_truncated,
            "retainedLimitBytes": crate::tool_output::MAX_RETAINED_OUTPUT_BYTES,
        })
    })
}
pub fn execute(
    store: &Store,
    workspace: Uuid,
    target: &Target,
    command: &str,
    cancel: Arc<AtomicBool>,
    emit: Events,
) -> Result<Value> {
    execute_in(store, workspace, target, command, None, cancel, emit)
}
pub fn execute_in(
    store: &Store,
    workspace: Uuid,
    target: &Target,
    command: &str,
    workdir: Option<&str>,
    cancel: Arc<AtomicBool>,
    emit: Events,
) -> Result<Value> {
    if command.trim().is_empty() || command.len() > 16384 || command.contains('\0') {
        return Err("Invalid command.".into());
    }
    validate_target(target)?;
    let workdir = workdir.map(str::trim).filter(|w| !w.is_empty());
    let mut process = match target {
        Target::Local => {
            let cwd = match workdir {
                Some(rel) => {
                    let resolved = store.resolve(workspace, rel, false)?;
                    if !resolved.is_dir() {
                        return Err("Command workdir must be an existing directory.".into());
                    }
                    resolved
                }
                None => local_root(store, workspace)?,
            };
            let mut p = Command::new(shell_executable());
            if cfg!(windows) {
                p.args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    command,
                ]);
            } else {
                p.args(["-lc", command]);
            }
            p.current_dir(cwd);
            p
        }
        Target::Ssh {
            alias,
            root,
            forwards,
        } => {
            if workdir.is_some() {
                return Err("Custom workdir is only supported on local workspaces.".into());
            }
            let mut p = Command::new(ssh_executable());
            p.args(ssh_args(alias, false));
            p.arg(format!(
                "python3 -c {}",
                quote(include_str!("remote_command.py"))
            ));
            let data =
                serde_json::to_vec(&json!({"root":root,"command":command,"forwards":forwards}))
                    .map_err(|e| e.to_string())?;
            return run(p, Some(data), cancel, emit);
        }
    };
    process.env("GIT_TERMINAL_PROMPT", "0");
    run(process, None, cancel, emit)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn targets_reject_shell_options_and_invalid_paths() {
        for alias in ["-oProxyCommand=bad", "host;bad", "host\n"] {
            assert!(validate_target(&Target::Ssh {
                alias: alias.into(),
                root: "/tmp".into(),
                forwards: vec![]
            })
            .is_err());
        }
        assert!(validate_target(&Target::Ssh {
            alias: "mini".into(),
            root: "~/project".into(),
            forwards: vec![]
        })
        .is_err());
        assert_eq!(quote("a'b"), "'a'\"'\"'b'");
    }
    #[test]
    fn output_bounds_preserve_utf8_head_and_tail() {
        let text = format!("HEAD{}TAIL", "猫".repeat(10000));
        let result = bounded(&text, 4000);
        assert!(result.starts_with("HEAD") && result.ends_with("TAIL") && result.len() < 4100);
    }
    #[test]
    fn background_command_has_exit_code_and_no_interactive_input() {
        let mut command = Command::new(shell_executable());
        if cfg!(windows) {
            command.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Write-Output native-command; exit 7",
            ]);
        } else {
            command.args(["-c", "echo native-command; exit 7"]);
        }
        let result = run(
            command,
            None,
            Arc::new(AtomicBool::new(false)),
            Arc::new(|_| {}),
        )
        .unwrap();
        assert_eq!(result["exitCode"], 7);
    }
}

#[cfg(windows)]
pub(crate) struct ProcessGroup {
    _handle: std::os::windows::io::OwnedHandle,
}
#[cfg(windows)]
impl ProcessGroup {
    fn handle(handle: windows_sys::Win32::Foundation::HANDLE) -> Result<Self> {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::System::JobObjects::*;
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err("Could not create command process group.".into());
            }
            let owned = std::os::windows::io::OwnedHandle::from_raw_handle(job as _);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(job, handle) == 0
            {
                return Err("Could not contain the process tree.".into());
            }
            Ok(Self { _handle: owned })
        }
    }
    pub(crate) fn attach_tokio(child: &tokio::process::Child) -> Result<Self> {
        Self::handle(
            child
                .raw_handle()
                .ok_or("MCP child process handle unavailable.")? as _,
        )
    }
    pub(crate) fn attach(child: &mut std::process::Child) -> Result<Self> {
        use std::os::windows::io::AsRawHandle;
        Self::handle(AsRawHandle::as_raw_handle(child) as _).map_err(|error| {
            kill_tree(child);
            error
        })
    }
    pub(crate) fn attach_pty(child: &mut Box<dyn Child + Send + Sync>) -> Result<Self> {
        let handle = child
            .as_raw_handle()
            .ok_or("Terminal did not provide a process handle.")?;
        Self::handle(handle as _).map_err(|error| {
            let _ = child.kill();
            let _ = child.wait();
            error
        })
    }
}
#[cfg(not(windows))]
pub(crate) struct ProcessGroup;
#[cfg(not(windows))]
impl ProcessGroup {
    pub(crate) fn attach_tokio(_: &tokio::process::Child) -> Result<Self> {
        Ok(Self)
    }
    pub(crate) fn attach(_: &mut std::process::Child) -> Result<Self> {
        Ok(Self)
    }
    pub(crate) fn attach_pty(_: &mut Box<dyn Child + Send + Sync>) -> Result<Self> {
        Ok(Self)
    }
}

#[cfg(test)]
mod batching_tests {
    use super::*;
    #[test]
    fn burst_output_keeps_every_byte_in_order_and_flushes_before_exit() {
        let (send, receive) = std::sync::mpsc::sync_channel(8);
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let output = seen.clone();
        let worker = std::thread::spawn(move || {
            forward_terminal_batches(
                receive,
                Uuid::new_v4(),
                Arc::new(move |v| output.lock().unwrap().push(v)),
            )
        });
        let expected = "αβ\r\n".repeat(12000).into_bytes();
        for chunk in expected.chunks(137) {
            send.send(chunk.to_vec()).unwrap();
        }
        drop(send);
        worker.join().unwrap();
        let events = seen.lock().unwrap();
        assert_eq!(events.last().unwrap()["kind"], "terminal-exit");
        let mut actual = vec![];
        for event in events.iter().filter(|v| v["kind"] == "terminal-data") {
            let bytes = event["bytes"].as_array().unwrap();
            assert!(bytes.len() <= 32768);
            actual.extend(bytes.iter().map(|v| v.as_u64().unwrap() as u8));
        }
        assert_eq!(actual, expected);
        assert!(events.len() < expected.len() / 137);
    }
    #[test]
    fn idle_input_flushes_without_waiting_for_another_read() {
        let (send, receive) = std::sync::mpsc::sync_channel(8);
        let (events, output) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            forward_terminal_batches(
                receive,
                Uuid::new_v4(),
                Arc::new(move |v| {
                    let _ = events.send(v);
                }),
            )
        });
        send.send(vec![65]).unwrap();
        let first = output.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(first["bytes"], json!([65]));
        drop(send);
        assert_eq!(
            output.recv_timeout(Duration::from_secs(1)).unwrap()["kind"],
            "terminal-exit"
        );
        worker.join().unwrap();
    }

    #[test]
    fn run_captures_retained_output_before_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::Store::open(dir.path().to_path_buf()).unwrap();
        let workspace = store.add_workspace(dir.path().to_path_buf()).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let emit: Events = Arc::new(|_| {});
        let command = if cfg!(windows) {
            "0..240 | ForEach-Object { if ($_ -eq 120) { 'HIDDEN_FAILURE_MARKER_120' } else { ('pad_' + $_ + '_' + ('x' * 90)) } }"
        } else {
            "i=0; while [ $i -lt 240 ]; do if [ $i -eq 120 ]; then echo HIDDEN_FAILURE_MARKER_120; else printf 'pad_%d_%090d\\n' $i 0; fi; i=$((i+1)); done"
        };
        let result = execute(&store, workspace.id, &Target::Local, command, cancel, emit).unwrap();
        let preview = result["output"].as_str().unwrap();
        let retained = result["retainedOutput"].as_str().unwrap();
        assert!(preview.len() <= 16100);
        assert!(retained.len() > 20000);
        assert!(preview.len() < retained.len());
        assert!(!preview.contains("HIDDEN_FAILURE_MARKER_120"));
        assert!(retained.contains("HIDDEN_FAILURE_MARKER_120"));
        assert_eq!(result["retainedTruncated"], false);
    }
}
