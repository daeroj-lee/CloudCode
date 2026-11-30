use std::{env, fs, io::{self, BufRead, Read, Write}, time::Duration};
fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let has = |value: &str| args.iter().any(|arg| arg == value);
    let state = env::var("CLOUDCODE_FIXTURE_STATE").unwrap();
    if has("status") { if fs::metadata(state).is_ok() { eprintln!("Logged in using ChatGPT"); return; } eprintln!("Not logged in"); std::process::exit(1); }
    if has("models") { if fs::metadata(state).is_ok() { println!("gemini-fixture"); return; } std::process::exit(1); }
    if has("app-server") {
        let stdin=io::stdin();let mut input=stdin.lock();let mut line=String::new();input.read_line(&mut line).unwrap();
        if !line.contains("initialize") { std::process::exit(3); }
        println!("{{\"id\":1,\"result\":{{}}}}");io::stdout().flush().unwrap();line.clear();input.read_line(&mut line).unwrap();if !line.contains("initialized") {std::process::exit(3);}line.clear();input.read_line(&mut line).unwrap();if !line.contains("model/list") {std::process::exit(3);}
        drop(input);
        let (send,receive)=std::sync::mpsc::channel();std::thread::spawn(move || {let mut next=String::new();let _=send.send(io::stdin().read_line(&mut next).unwrap_or(0));});
        std::thread::sleep(Duration::from_millis(100));if receive.try_recv()==Ok(0) {std::process::exit(3);}
        println!("{{\"id\":2,\"result\":{{\"data\":[{{\"model\":\"fixture-codex\"}}]}}}}");io::stdout().flush().unwrap();std::thread::sleep(Duration::from_secs(60));return;
    }
    if has("exec") || has("--input-format") {
        let mut input=String::new();io::stdin().read_to_string(&mut input).unwrap();
        let response = if input.contains("__CLOUDCODE_CLI_TOOL_FIXTURE__") && !input.contains("role\\\":\\\"tool") && !input.contains("\"role\":\"tool\"") {
            r#"{\"content\":\"\",\"tool_call\":{\"name\":\"execute_command\",\"arguments\":{\"command\":\"echo cloudcode-cli-terminal-ok\"}}}"#
        } else { r#"{\"content\":\"Mock CLI response\",\"tool_call\":null}"# };
        if has("exec") { if !has("--sandbox") || !has("read-only") || !has("--disable") { std::process::exit(2); }
            println!(r#"{{"type":"item.completed","item":{{"type":"agent_message","text":"{response}"}}}}"#);
        } else { if !has("--settings") {std::process::exit(2);} println!(r#"{{"event":"result","result":{{"status":"SUCCESS","response":"{response}"}}}}"#); }
        return;
    }
    if env::var("CLOUDCODE_FIXTURE_KIND").unwrap()=="codex" { println!("Open https://auth.openai.com/codex/device");io::stdout().flush().unwrap();std::thread::sleep(Duration::from_millis(100));println!("ABCD-1234");io::stdout().flush().unwrap();std::thread::sleep(Duration::from_millis(300));fs::write(state,"fixture-signed-in").unwrap();return; }
    println!("Open https://accounts.google.com/o/oauth2/auth?client_id=fixture&response_type=code&state=fixture\nEnter authorization code:");io::stdout().flush().unwrap();
    let mut code=String::new();io::stdin().read_line(&mut code).unwrap();if code.trim()=="fixture-authorization-code" {fs::write(state,"fixture-signed-in").unwrap();}else{std::process::exit(1);}
}
