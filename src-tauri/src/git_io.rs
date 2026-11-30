use std::{
    io::{Read, Write},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
pub struct Output {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}
pub fn run(
    mut command: Command,
    input: Option<Vec<u8>>,
    cancel: Arc<AtomicBool>,
    seconds: u64,
) -> Result<Output, String> {
    if cancel.load(Ordering::SeqCst) {
        return Err("Operation cancelled.".into());
    }
    crate::execution::hidden(&mut command);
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
        .map_err(|_| "Git or SSH could not start. Check its installation and PATH.")?;
    let group = crate::execution::ProcessGroup::attach(&mut child)?;
    let stdin = child.stdin.take();
    let writer = std::thread::spawn(move || {
        if let (Some(mut pipe), Some(data)) = (stdin, input) {
            let _ = pipe.write_all(&data);
        }
    });
    let stdout = child.stdout.take().ok_or("Missing Git output.")?;
    let stderr = child.stderr.take().ok_or("Missing Git error stream.")?;
    fn read(mut pipe: impl Read, limit: usize) -> (Vec<u8>, bool) {
        let mut data = Vec::new();
        let mut oversized = false;
        let mut buffer = [0; 8192];
        while let Ok(n) = pipe.read(&mut buffer) {
            if n == 0 {
                break;
            }
            let take = n.min(limit.saturating_sub(data.len()));
            data.extend_from_slice(&buffer[..take]);
            oversized |= take < n;
        }
        (data, oversized)
    }
    let out = std::thread::spawn(move || read(stdout, 8 * 1024 * 1024));
    let err = std::thread::spawn(move || read(stderr, 65536));
    let start = Instant::now();
    let result: Result<i32, String> = loop {
        if cancel.load(Ordering::SeqCst) || start.elapsed() > Duration::from_secs(seconds) {
            let _ = child.kill();
            let _ = child.wait();
            break Err(if cancel.load(Ordering::SeqCst) {
                "Operation cancelled; existing files and worktrees were preserved.".into()
            } else {
                "Git operation timed out; inspect its state before retrying.".into()
            });
        }
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status.code().unwrap_or(-1)),
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(_) => break Err("Git process failed.".into()),
        }
    };
    drop(group);
    let drain = Instant::now();
    while (!out.is_finished() || !err.is_finished() || !writer.is_finished())
        && drain.elapsed() < Duration::from_secs(2)
    {
        std::thread::sleep(Duration::from_millis(10));
    }
    if !out.is_finished() || !err.is_finished() {
        return Err("Git output did not close. Inspect the operation before retrying.".into());
    }
    let (stdout, large) = out.join().map_err(|_| "Git output failed.")?;
    let (stderr, _) = err.join().map_err(|_| "Git error stream failed.")?;
    if large {
        return Err("Git output exceeds 8 MiB. Narrow the request to one file or inspect generated/binary file metadata.".into());
    }
    Ok(Output {
        code: result?,
        stdout,
        stderr,
    })
}
