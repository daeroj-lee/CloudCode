use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
#[derive(Deserialize, Serialize)]
struct Request {
    nonce: String,
    protocol: String,
    host: String,
    path: String,
}
#[derive(Deserialize, Serialize)]
struct Answer {
    username: String,
    password: String,
}
pub struct Bridge {
    pub address: String,
    pub nonce: String,
    stop: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Bridge {
    pub fn new(
        host: String,
        path: String,
        username: String,
        password: String,
    ) -> Result<Self, String> {
        if username.is_empty()
            || password.is_empty()
            || username.chars().any(char::is_control)
            || password.chars().any(char::is_control)
        {
            return Err("Invalid Git credential.".into());
        }
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|_| "Cannot start private Git credential channel.")?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "Cannot configure credential channel.")?;
        let address = listener
            .local_addr()
            .map_err(|_| "Cannot read credential channel address.")?
            .to_string();
        let nonce = Uuid::new_v4().to_string();
        let key = nonce.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let halted = stop.clone();
        let worker = std::thread::spawn(move || {
            while !halted.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                        let mut line = String::new();
                        let read = BufReader::new((&stream).take(8192)).read_line(&mut line);
                        if read.is_ok() {
                            if let Ok(request) = serde_json::from_str::<Request>(&line) {
                                if allowed(&request, &key, &host, &path)
                                    && !halted.load(Ordering::SeqCst)
                                {
                                    let answer = Answer {
                                        username: username.clone(),
                                        password: password.clone(),
                                    };
                                    if let Ok(mut bytes) = serde_json::to_vec(&answer) {
                                        bytes.push(b'\n');
                                        let _ = stream.write_all(&bytes);
                                    }
                                }
                            }
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(20))
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            address,
            nonce,
            stop,
            worker: Some(worker),
        })
    }
}
fn allowed(r: &Request, nonce: &str, host: &str, path: &str) -> bool {
    r.nonce == nonce
        && r.protocol == "https"
        && r.host == host
        && r.path.trim_start_matches('/') == path
}
impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
pub fn helper() -> Result<(), String> {
    if std::env::args().last().as_deref() != Some("get") {
        return Ok(());
    }
    let mut input = String::new();
    std::io::stdin()
        .take(8192)
        .read_to_string(&mut input)
        .map_err(|_| "Invalid credential request.")?;
    let field = |key: &str| {
        input
            .lines()
            .find_map(|line| line.strip_prefix(&format!("{key}=")))
            .unwrap_or("")
            .to_owned()
    };
    let address =
        std::env::var("CLOUDCODE_GIT_CHANNEL").map_err(|_| "Credential channel missing.")?;
    let address: std::net::SocketAddr = address.parse().map_err(|_| "Invalid channel.")?;
    if address.ip() != std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST) {
        return Err("Invalid channel host.".into());
    }
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))
        .map_err(|_| "Credential channel unavailable.")?;
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|_| "Channel timeout.")?;
    let request = Request {
        nonce: std::env::var("CLOUDCODE_GIT_NONCE")
            .map_err(|_| "Channel authorization missing.")?,
        protocol: field("protocol"),
        host: field("host"),
        path: field("path"),
    };
    let mut bytes = serde_json::to_vec(&request).map_err(|_| "Invalid request.")?;
    bytes.push(b'\n');
    stream.write_all(&bytes).map_err(|_| "Channel closed.")?;
    let mut response = String::new();
    BufReader::new(stream.take(32768))
        .read_line(&mut response)
        .map_err(|_| "Channel closed.")?;
    let answer: Answer =
        serde_json::from_str(&response).map_err(|_| "Credential request denied.")?;
    writeln!(
        std::io::stdout(),
        "username={}\npassword={}\n",
        answer.username,
        answer.password
    )
    .map_err(|_| "Git input closed.".to_owned())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn channel_is_nonce_host_and_repository_bound_and_closes() {
        let bridge = Bridge::new(
            "github.com".into(),
            "company/project.git".into(),
            "selected".into(),
            "fixture-token".into(),
        )
        .unwrap();
        for (nonce, host, path, expected) in [
            (&bridge.nonce[..], "github.com", "company/project.git", true),
            ("wrong", "github.com", "company/project.git", false),
            (
                &bridge.nonce[..],
                "evil.example",
                "company/project.git",
                false,
            ),
            (&bridge.nonce[..], "github.com", "other/repo.git", false),
        ] {
            let mut stream = TcpStream::connect(&bridge.address).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut bytes = serde_json::to_vec(&Request {
                nonce: nonce.into(),
                protocol: "https".into(),
                host: host.into(),
                path: path.into(),
            })
            .unwrap();
            bytes.push(b'\n');
            stream.write_all(&bytes).unwrap();
            let mut response = String::new();
            match BufReader::new(stream).read_line(&mut response) {
                Ok(_) => assert_eq!(!response.is_empty(), expected),
                Err(error)
                    if !expected
                        && matches!(
                            error.kind(),
                            std::io::ErrorKind::ConnectionReset
                                | std::io::ErrorKind::ConnectionAborted
                        ) =>
                {
                    assert!(response.is_empty())
                }
                Err(error) => {
                    panic!("Credential channel did not return the expected response: {error}")
                }
            }
        }
        let address = bridge.address.clone();
        drop(bridge);
        assert!(TcpStream::connect(address).is_err());
    }
}

#[cfg(test)]
mod native_helper_tests {
    use super::*;
    #[test]
    #[ignore = "Requires the built native executable; exercises real Git credential fill without network access"]
    fn native_git_helper_uses_only_operation_credentials() {
        let exe = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target/debug/cloudcode-rust-preview.exe");
        assert!(exe.exists(), "Build the native preview first");
        for selected in ["Personal", "Work"] {
            let bridge = Bridge::new(
                "github.com".into(),
                "company/project.git".into(),
                selected.into(),
                format!("fixture-{selected}"),
            )
            .unwrap();
            let helper = format!(
                "!'{}' --cloudcode-git-credential",
                exe.to_string_lossy()
                    .replace('\\', "/")
                    .replace("'", "'\"'\"'")
            );
            for valid in [true, false] {
                let mut cmd = std::process::Command::new("git");
                cmd.args([
                    "-c",
                    "credential.helper=",
                    "-c",
                    &format!("credential.helper={helper}"),
                    "-c",
                    "credential.useHttpPath=true",
                    "credential",
                    "fill",
                ])
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_ASKPASS", "")
                .env("SSH_ASKPASS", "")
                .env("CLOUDCODE_GIT_CHANNEL", &bridge.address)
                .env("CLOUDCODE_GIT_NONCE", &bridge.nonce);
                let input = format!(
                    "protocol=https\nhost=github.com\npath={}\n\n",
                    if valid {
                        "company/project.git"
                    } else {
                        "unrelated/repo.git"
                    }
                );
                let result = crate::execution::run_limited(
                    cmd,
                    Some(input.into_bytes()),
                    Arc::new(AtomicBool::new(false)),
                    Arc::new(|_| {}),
                    Duration::from_secs(15),
                )
                .unwrap();
                if valid {
                    assert_eq!(result["exitCode"], 0);
                    let output = result["output"].as_str().unwrap();
                    assert!(output.contains(&format!("username={selected}")));
                    assert!(output.contains(&format!("password=fixture-{selected}")));
                } else {
                    assert_ne!(result["exitCode"], 0);
                    assert!(!result["output"].as_str().unwrap_or("").contains("fixture-"));
                }
            }
        }
    }
}
