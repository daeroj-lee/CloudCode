use cloudcode_core::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
type Result<T> = std::result::Result<T, String>;
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Connection {
    pub id: Uuid,
    pub provider: String,
    pub host: String,
    pub name: String,
    pub account: Option<String>,
}
impl Connection {
    pub fn validate(&self) -> Result<()> {
        if !["github", "gitlab"].contains(&self.provider.as_str())
            || self.name.trim().is_empty()
            || self.name.len() > 64
            || self.name.chars().any(char::is_control)
        {
            return Err("Choose a provider and a profile name of 1–64 bytes.".into());
        }
        if !regex::Regex::new(r"^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$")
            .unwrap()
            .is_match(&self.host)
            || self.host.contains("..")
        {
            return Err("Enter an HTTPS hostname without a URL path or port.".into());
        }
        Ok(())
    }
    pub fn api(&self) -> String {
        match (self.provider.as_str(), self.host.as_str()) {
            ("github", "github.com") => "https://api.github.com".into(),
            ("github", _) => format!("https://{}/api/v3", self.host),
            _ => format!("https://{}/api/v4", self.host),
        }
    }
    pub fn new_issue_url(&self, repository: &str) -> Result<String> {
        if self.provider != "github" {
            return Err("The GitHub issue form requires a GitHub connection.".into());
        }
        self.validate()?;
        read_route(self, "repository", repository, 0, 1)?;
        Ok(format!(
            "https://{}/{repository}/issues/new/choose",
            self.host
        ))
    }
}
pub struct Forge {
    clones: Mutex<
        std::collections::HashMap<Uuid, (String, std::sync::Arc<std::sync::atomic::AtomicBool>)>,
    >,
    path: PathBuf,
    namespace: String,
    connections: Mutex<Vec<Connection>>,
    auth: Mutex<std::collections::HashMap<Uuid, std::sync::Arc<Login>>>,
}
pub struct OperationGuard {
    forge: std::sync::Arc<Forge>,
    id: Uuid,
}
impl Drop for OperationGuard {
    fn drop(&mut self) {
        self.forge.clone_finish(self.id);
    }
}
impl Forge {
    pub fn operation(
        self: &std::sync::Arc<Self>,
        id: Uuid,
        owner: String,
    ) -> Result<(
        std::sync::Arc<std::sync::atomic::AtomicBool>,
        OperationGuard,
    )> {
        let cancel = self.clone_begin(id, owner)?;
        Ok((
            cancel,
            OperationGuard {
                forge: self.clone(),
                id,
            },
        ))
    }

    pub fn open(root: &Path) -> Result<Self> {
        let path = root.join("forge-connections.json");
        let connections: Vec<Connection> = match fs::read(&path) {
            Ok(bytes) => {
                if bytes.len() > 256 * 1024 {
                    return Err("Git connection metadata exceeds its limit.".into());
                }
                serde_json::from_slice(&bytes)
                    .map_err(|_| "Git connection metadata is invalid; existing data preserved.")?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(e) => return Err(e.to_string()),
        };
        for c in &connections {
            c.validate()?;
        }
        let mut ids = std::collections::HashSet::new();
        if connections.len() > 32 || connections.iter().any(|c| !ids.insert(c.id)) {
            return Err("Invalid Git connection identities.".into());
        }
        Ok(Self {
            path,
            clones: Mutex::new(std::collections::HashMap::new()),
            namespace: format!(
                "CloudCode.RustPreview.Forge.{:x}",
                Sha256::digest(root.to_string_lossy().as_bytes())
            ),
            connections: Mutex::new(connections),
            auth: Mutex::new(std::collections::HashMap::new()),
        })
    }
    pub fn list(&self) -> Result<Vec<Connection>> {
        Ok(self.connections.lock().map_err(|e| e.to_string())?.clone())
    }
    pub fn connection(&self, id: Uuid) -> Result<Connection> {
        self.list()?.into_iter().find(|c| c.id == id).ok_or(
            "Choose this exact Git connection; another profile will not be substituted.".into(),
        )
    }
    pub(crate) fn credential(&self, id: Uuid) -> Result<keyring::Entry> {
        keyring::Entry::new(&self.namespace, &id.to_string())
            .map_err(|_| "Windows credential storage is unavailable.".into())
    }
    fn persist(&self, next: &[Connection]) -> Result<()> {
        let temp = self.path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        fs::write(&temp, serde_json::to_vec(next).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        fs::rename(&temp, &self.path).map_err(|e| {
            let _ = fs::remove_file(temp);
            e.to_string()
        })
    }
    pub async fn save(&self, connection: Connection, token: String) -> Result<Connection> {
        self.save_cancellable(connection, token, None).await
    }
    async fn save_cancellable(
        &self,
        mut connection: Connection,
        token: String,
        cancel: Option<&std::sync::atomic::AtomicBool>,
    ) -> Result<Connection> {
        connection.host = connection.host.trim().to_lowercase();
        connection.name = connection.name.trim().into();
        connection.validate()?;
        if token.is_empty() || token.len() > 16384 || token.chars().any(char::is_control) {
            return Err("Enter a valid access token for this connection.".into());
        }
        let account = check_account(&connection, &token).await?;
        connection.account = Some(account);
        let mut saved = self.connections.lock().map_err(|e| e.to_string())?;
        if saved.len() >= 32 && !saved.iter().any(|c| c.id == connection.id) {
            return Err("Git connection limit reached.".into());
        }
        if saved.iter().any(|c| {
            c.id == connection.id
                && (c.provider != connection.provider
                    || c.host != connection.host
                    || c.name != connection.name)
        }) {
            return Err(
                "Create a separate connection instead of changing another profile's identity."
                    .into(),
            );
        }
        if saved.iter().any(|c| {
            c.id != connection.id
                && c.provider == connection.provider
                && c.host == connection.host
                && c.name.eq_ignore_ascii_case(&connection.name)
        }) {
            return Err("This named Git profile already exists.".into());
        }
        if cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::SeqCst)) {
            return Err("Sign-in cancelled before saving.".into());
        }
        let entry = self.credential(connection.id)?;
        let old = match entry.get_password() {
            Ok(value) => Some(value),
            Err(keyring::Error::NoEntry) => None,
            Err(_) => {
                return Err("Could not read the existing credential; it was not replaced.".into())
            }
        };
        entry
            .set_password(&token)
            .map_err(|_| "Could not securely save this Git credential.")?;
        let mut next = saved.clone();
        next.retain(|c| c.id != connection.id);
        next.push(connection.clone());
        if let Err(error) = self.persist(&next) {
            match old {
                Some(old) => {
                    let _ = entry.set_password(&old);
                }
                None => {
                    let _ = entry.delete_credential();
                }
            }
            return Err(error);
        }
        *saved = next;
        Ok(connection)
    }
    pub async fn status(&self, id: Uuid) -> Result<Connection> {
        let mut c = self.connection(id)?;
        let token = self
            .credential(id)?
            .get_password()
            .map_err(|_| "This Git profile needs sign-in. No other account was used.")?;
        c.account = Some(check_account(&c, &token).await?);
        Ok(c)
    }
    pub async fn read(
        &self,
        id: Uuid,
        kind: &str,
        repository: &str,
        number: u64,
        page: u32,
    ) -> Result<Value> {
        let connection = self.connection(id)?;
        let token = self
            .credential(id)?
            .get_password()
            .map_err(|_| "This exact profile needs sign-in; no other account was used.")?;
        let route = read_route(&connection, kind, repository, number, page)?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|_| "Cannot create Git API client.")?;
        let mut response = client
            .get(format!("{}{route}", connection.api()))
            .bearer_auth(token)
            .header("User-Agent", "CloudCode-Rust")
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| "Git provider could not be reached.")?;
        if !response.status().is_success() {
            return Err(match response.status().as_u16(){401=>"This profile's credential expired. Sign in again.",403=>"This profile lacks permission, needs company SSO authorization, or is rate limited.",404=>"Repository or item was not found or is inaccessible to this profile.",429=>"Git provider rate limit reached. Retry later.",_=>"Git provider request failed."}.into());
        }
        let mut data = vec![];
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Git response was interrupted.")?
        {
            if data.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err("Git response exceeds 2 MiB. Narrow the request.".into());
            }
            data.extend_from_slice(&chunk);
        }
        let value: Value =
            serde_json::from_slice(&data).map_err(|_| "Git provider returned invalid JSON.")?;
        let list = [
            "repositories",
            "issues",
            "closed_issues",
            "merged_pulls",
            "pulls",
            "comments",
            "pull_comments",
        ]
        .contains(&kind);
        if (list && !value.is_array()) || (!list && !value.is_object()) {
            return Err("Git provider returned an unexpected response shape.".into());
        }
        Ok(public_result(&connection, kind, &value, page))
    }
    pub fn disconnect(&self, id: Uuid) -> Result<()> {
        let mut saved = self.connections.lock().map_err(|e| e.to_string())?;
        if !saved.iter().any(|c| c.id == id) {
            return Err("Git profile not found.".into());
        }
        match self.credential(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => return Err("Could not remove this credential.".into()),
        }
        let mut next = saved.clone();
        for c in &mut next {
            if c.id == id {
                c.account = None;
            }
        }
        self.persist(&next)?;
        *saved = next;
        Ok(())
    }
}
async fn check_account(connection: &Connection, token: &str) -> Result<String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|_| "Could not create Git API client.")?;
    let response = client
        .get(format!("{}/user", connection.api()))
        .bearer_auth(token)
        .header("User-Agent", "CloudCode-Rust")
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|_| "Git provider could not be reached.")?;
    if !response.status().is_success() {
        return Err(match response.status().as_u16(){401=>"This profile's token is invalid or expired.",403=>"This account lacks access, may require company SSO authorization, or is rate limited.",_=>"Git provider rejected the account check."}.into());
    }
    let mut response = response;
    let mut bytes = vec![];
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read Git account response.")?
    {
        if bytes.len() + chunk.len() > 256 * 1024 {
            return Err("Git account response exceeds its limit.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Git provider returned invalid account JSON.")?;
    let account = value[if connection.provider == "github" {
        "login"
    } else {
        "username"
    }]
    .as_str()
    .filter(|s| !s.is_empty() && s.len() <= 128)
    .ok_or("Git provider returned no account identity.")?;
    Ok(account.into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profiles_reject_urls_and_keep_host_bound_api_roots() {
        let mut c = Connection {
            id: Uuid::new_v4(),
            provider: "github".into(),
            host: "github.com".into(),
            name: "Personal".into(),
            account: None,
        };
        assert!(c.validate().is_ok());
        assert_eq!(c.api(), "https://api.github.com");
        c.host = "github.com/evil".into();
        assert!(c.validate().is_err());
        c.host = "company.example".into();
        assert_eq!(c.api(), "https://company.example/api/v3");
        c.provider = "gitlab".into();
        assert_eq!(c.api(), "https://company.example/api/v4");
    }
    #[test]
    fn missing_named_profile_never_falls_back() {
        let root = tempfile::tempdir().unwrap();
        let forge = Forge::open(root.path()).unwrap();
        assert!(forge.connection(Uuid::new_v4()).is_err());
        assert!(forge.list().unwrap().is_empty());
    }
}

#[cfg(test)]
mod live_import {
    use super::*;
    #[tokio::test]
    #[ignore = "Reads approved migration credentials from a private stdin pipe; validates accounts over HTTPS"]
    async fn restore_archived_named_git_profiles() {
        use std::io::Read;
        #[derive(Deserialize)]
        struct Import {
            connection: Connection,
            token: String,
        }
        let mut input = String::new();
        std::io::stdin().read_to_string(&mut input).unwrap();
        let records: Vec<Import> =
            serde_json::from_str(&input).expect("Expected a private credential migration pipe");
        let store = cloudcode_core::Store::open(
            PathBuf::from(std::env::var_os("APPDATA").unwrap())
                .join("org.cloudcode.rust.preview/profile-v1"),
        )
        .unwrap();
        let forge = Forge::open(store.root()).unwrap();
        let mut failures = 0;
        for record in records {
            let name = record.connection.name.clone();
            match forge.save(record.connection, record.token).await {
                Ok(_) => eprintln!(
                    "Restored Git profile {name}: account verified; credential stored securely"
                ),
                Err(error) => {
                    failures += 1;
                    eprintln!("Git profile {name}: {error}");
                }
            }
        }
        assert_eq!(
            failures, 0,
            "Some profiles require renewed credentials; no other account was substituted"
        );
    }
}

pub(crate) fn read_route(
    c: &Connection,
    kind: &str,
    repository: &str,
    number: u64,
    page: u32,
) -> Result<String> {
    if !(1..=10000).contains(&page) {
        return Err("Invalid result page.".into());
    }
    let query = format!("per_page=50&page={page}");
    if kind == "repositories" {
        return Ok(if c.provider == "github" {
            format!("/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&{query}")
        } else {
            format!("/projects?membership=true&order_by=last_activity_at&{query}")
        });
    }
    if !regex::Regex::new(r"^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+$")
        .unwrap()
        .is_match(repository)
        || repository.len() > 300
        || repository.split('/').any(|p| p == "." || p == "..")
    {
        return Err("Invalid repository identity.".into());
    }
    if c.provider == "github" && repository.split('/').count() != 2 {
        return Err("GitHub repositories require owner/name.".into());
    }
    let base = if c.provider == "github" {
        format!("/repos/{repository}")
    } else {
        format!("/projects/{}", repository.replace('/', "%2F"))
    };
    if kind == "comments" || kind == "pull_comments" {
        if number == 0 || number > 1_000_000_000 {
            return Err("Invalid issue or request number.".into());
        }
        return Ok(if c.provider == "github" {
            format!("{base}/issues/{number}/comments?{query}")
        } else {
            format!(
                "{base}/{}/{number}/notes?{query}",
                if kind == "comments" {
                    "issues"
                } else {
                    "merge_requests"
                }
            )
        });
    }
    let item = match kind {
        "issues" | "closed_issues" => "issues",
        "pulls" | "merged_pulls" => {
            if c.provider == "github" {
                "pulls"
            } else {
                "merge_requests"
            }
        }
        "issue" => "issues",
        "pull" => {
            if c.provider == "github" {
                "pulls"
            } else {
                "merge_requests"
            }
        }
        "repository" => return Ok(base),
        _ => return Err("Unsupported read operation.".into()),
    };
    if ["issue", "pull"].contains(&kind) {
        if number == 0 || number > 1_000_000_000 {
            return Err("Invalid issue or request number.".into());
        }
        Ok(format!("{base}/{item}/{number}"))
    } else {
        Ok(format!(
            "{base}/{item}?state={}&{query}",
            match (kind, c.provider.as_str()) {
                ("closed_issues", _) | ("merged_pulls", "github") => "closed",
                ("merged_pulls", _) => "merged",
                (_, "gitlab") => "opened",
                _ => "open",
            }
        ))
    }
}
fn public_result(c: &Connection, kind: &str, value: &Value, page: u32) -> Value {
    let text = |v: &Value, k: &str, max: usize| {
        v[k].as_str()
            .unwrap_or("")
            .chars()
            .take(max)
            .collect::<String>()
    };
    if kind == "comments" || kind == "pull_comments" {
        let values = value.as_array().cloned().unwrap_or_default();
        return serde_json::json!({"items":values.iter().map(|v|serde_json::json!({"number":v["id"],"name":text(&v[if c.provider=="github"{"user"}else{"author"}],if c.provider=="github"{"login"}else{"username"},200),"body":text(v,"body",16000)})).collect::<Vec<_>>(),"page":page,"hasMore":values.len()==50});
    }
    let item = |v: &Value| serde_json::json!({"name":if kind=="repositories"||kind=="repository" {text(v,if c.provider=="github"{"full_name"}else{"path_with_namespace"},300)}else{text(v,"title",500)},"number":v[if c.provider=="github"{"number"}else{"iid"}],"body":text(v,if c.provider=="github"{"body"}else{"description"},48000),"state":if v["merged_at"].is_string() {"merged".to_owned()}else{text(v,"state",40)},"draft":v["draft"].as_bool().unwrap_or(false),"defaultBranch":text(v,"default_branch",200),"private":v["private"].as_bool().unwrap_or(v["visibility"]!="public"),"url":v[if c.provider=="github"{"html_url"}else{"web_url"}].as_str().and_then(|s|reqwest::Url::parse(s).ok()).filter(|url|url.scheme()=="https"&&url.host_str()==Some(c.host.as_str())&&url.username().is_empty()&&url.password().is_none()).map(|u|u.to_string())});
    if let Some(values) = value.as_array() {
        let filtered: Vec<_> = values
            .iter()
            .filter(|v| {
                (!matches!(kind, "issues" | "closed_issues")
                    || c.provider != "github"
                    || v.get("pull_request").is_none())
                    && (kind != "merged_pulls"
                        || c.provider != "github"
                        || v["merged_at"].is_string())
            })
            .map(item)
            .collect();
        serde_json::json!({"items":filtered,"page":page,"hasMore":values.len()==50})
    } else {
        item(value)
    }
}
#[cfg(test)]
mod read_tests {
    use super::*;
    #[test]
    fn routes_are_provider_and_repository_scoped() {
        let mut c = Connection {
            id: Uuid::new_v4(),
            provider: "github".into(),
            host: "github.com".into(),
            name: "Work".into(),
            account: None,
        };
        assert!(read_route(&c, "repositories", "", 0, 1)
            .unwrap()
            .contains("organization_member"));
        assert_eq!(
            read_route(&c, "pull", "example-org/example-services", 7, 1).unwrap(),
            "/repos/example-org/example-services/pulls/7"
        );
        assert!(read_route(&c, "issues", "../evil", 0, 1).is_err());
        assert!(read_route(&c, "issues", "owner/repo?x", 0, 1).is_err());
        assert!(read_route(&c, "issue", "owner/repo", 0, 1).is_err());
        assert_eq!(
            c.new_issue_url("example-org/example-services").unwrap(),
            "https://github.com/example-org/example-services/issues/new/choose"
        );
        assert!(c.new_issue_url("owner/repo?redirect=elsewhere").is_err());
        assert!(c.new_issue_url("../evil").is_err());
        c.provider = "gitlab".into();
        assert!(c.new_issue_url("owner/repo").is_err());
        assert!(read_route(&c, "pulls", "group/sub/repo", 0, 2)
            .unwrap()
            .contains("group%2Fsub%2Frepo/merge_requests"));
    }
    #[test]
    fn issue_results_omit_pull_requests_and_do_not_pass_through_tokens() {
        let c = Connection {
            id: Uuid::new_v4(),
            provider: "github".into(),
            host: "github.com".into(),
            name: "Personal".into(),
            account: None,
        };
        let result = public_result(
            &c,
            "issues",
            &serde_json::json!([{"title":"Issue","number":1,"secret":"hidden"},{"title":"PR","pull_request":{}}]),
            1,
        );
        assert_eq!(result["items"].as_array().unwrap().len(), 1);
        assert!(!result.to_string().contains("hidden"));
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthView {
    pub session_id: Uuid,
    pub profile_id: Uuid,
    pub name: String,
    pub state: String,
    pub code: String,
    pub url: String,
    pub message: String,
}
struct Login {
    view: Mutex<AuthView>,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}
impl Forge {
    pub fn auth_start(
        self: &std::sync::Arc<Self>,
        connection: Connection,
        emit: crate::execution::Events,
    ) -> Result<AuthView> {
        connection.validate()?;
        if connection.provider != "github" {
            return Err("GitLab browser OAuth is not available in this native stage. Use its separate token connection.".into());
        }
        let mut sessions = self.auth.lock().map_err(|e| e.to_string())?;
        if sessions.values().any(|s| {
            s.view.lock().is_ok_and(|v| {
                v.profile_id == connection.id
                    && ["starting", "waiting", "saving"].contains(&v.state.as_str())
            })
        }) {
            return Err("Finish or cancel this profile's active sign-in first.".into());
        }
        sessions.retain(|_, s| {
            s.view
                .lock()
                .is_ok_and(|v| ["starting", "waiting", "saving"].contains(&v.state.as_str()))
        });
        if sessions.len() >= 8 {
            return Err("Too many active sign-ins.".into());
        }
        let view = AuthView {
            session_id: Uuid::new_v4(),
            profile_id: connection.id,
            name: connection.name.clone(),
            state: "starting".into(),
            code: String::new(),
            url: String::new(),
            message: "Starting official GitHub CLI browser sign-in…".into(),
        };
        let login = std::sync::Arc::new(Login {
            view: Mutex::new(view.clone()),
            cancel: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        });
        sessions.insert(view.session_id, login.clone());
        let forge = self.clone();
        std::thread::spawn(move || {
            let result = forge.auth_worker(&connection, &login, emit.clone());
            let cancelled =
                result.is_err() && login.cancel.load(std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut view) = login.view.lock() {
                view.state = if cancelled {
                    "cancelled"
                } else if result.is_ok() {
                    "success"
                } else {
                    "error"
                }
                .into();
                view.message = if cancelled {
                    "Sign-in cancelled. Previous credentials preserved.".into()
                } else {
                    result.err().unwrap_or("Signed in to this profile.".into())
                };
                view.code.clear();
                view.url.clear();
                emit(serde_json::json!({"kind":"forge-auth","auth":*view}));
            }
        });
        Ok(view)
    }
    fn auth_worker(
        &self,
        c: &Connection,
        login: &std::sync::Arc<Login>,
        emit: crate::execution::Events,
    ) -> Result<()> {
        let exe = std::path::PathBuf::from(
            std::env::var_os("APPDATA").ok_or("Windows AppData is unavailable.")?,
        )
        .join("cloudcode-local-companion/runtime/git-tools/github/2.103.3/bin/gh.exe");
        if format!(
            "{:x}",
            Sha256::digest(fs::read(&exe).map_err(|_| {
                "Install the verified GitHub CLI from the existing CloudCode app first."
            })?)
        ) != "c387d066328aadb51a8c385f7d361995589904c4fcec1b412957b033e97b3dad"
        {
            return Err("GitHub CLI verification failed; no executable was launched.".into());
        }
        let id = login.view.lock().map_err(|e| e.to_string())?.session_id;
        let config = self
            .path
            .parent()
            .ok_or("Invalid Git profile root.")?
            .join("git-auth")
            .join(id.to_string());
        fs::create_dir_all(&config).map_err(|e| e.to_string())?;
        let outcome = (|| {
            let make = || {
                let mut p = std::process::Command::new(&exe);
                p.env("GH_CONFIG_DIR", &config)
                    .env(
                        "GH_BROWSER",
                        format!(
                            "\"{}\" --suppress-auth-browser",
                            std::env::current_exe().unwrap().display()
                        ),
                    )
                    .env("GH_NO_UPDATE_NOTIFIER", "1");
                for name in [
                    "GH_TOKEN",
                    "GITHUB_TOKEN",
                    "GH_ENTERPRISE_TOKEN",
                    "GITHUB_ENTERPRISE_TOKEN",
                    "GH_DEBUG",
                    "DEBUG",
                ] {
                    p.env_remove(name);
                }
                p
            };
            let mut command = make();
            command.args([
                "auth",
                "login",
                "--web",
                "--hostname",
                &c.host,
                "--git-protocol",
                "https",
                "--skip-ssh-key",
            ]);
            let output = std::sync::Arc::new(Mutex::new(String::new()));
            let captured = output.clone();
            let session = login.clone();
            let host = c.host.clone();
            let callback = emit.clone();
            let result = crate::execution::run_limited(
                command,
                Some(b"\n".to_vec()),
                login.cancel.clone(),
                std::sync::Arc::new(move |event| {
                    if let Some(text) = event["text"].as_str() {
                        if let Ok(mut data) = captured.lock() {
                            if data.len() + text.len() < 16000 {
                                data.push_str(text);
                            }
                            let (code, url) = browser_info(&host, &data);
                            if !code.is_empty() && !url.is_empty() {
                                if let Ok(mut view) = session.view.lock() {
                                    if view.code != code || view.url != url {
                                        view.state = "waiting".into();
                                        view.code = code;
                                        view.url = url;
                                        view.message="Open the verification page and approve the account for this named profile.".into();
                                        callback(
                                            serde_json::json!({"kind":"forge-auth","auth":*view}),
                                        );
                                    }
                                }
                            }
                        }
                    }
                }),
                std::time::Duration::from_secs(900),
            )?;
            if result["exitCode"] != 0 {
                return Err(
                    "GitHub browser sign-in failed. Retry or check company SSO access.".into(),
                );
            }
            let mut status = make();
            status.args(["auth", "status", "--hostname", &c.host]);
            let report = crate::execution::run_limited(
                status,
                None,
                login.cancel.clone(),
                std::sync::Arc::new(|_| {}),
                std::time::Duration::from_secs(20),
            )?;
            let text = report["output"].as_str().unwrap_or("").to_lowercase();
            if report["exitCode"] != 0 || !text.contains("keyring") || text.contains("plaintext") {
                return Err("Secure GitHub credential storage was not confirmed; this profile was not saved.".into());
            }
            let value = crate::cli::collect(
                &crate::cli::Context {
                    executable: exe.clone(),
                    prefix: vec![],
                    directory: config.clone(),
                    env: vec![
                        (
                            "GH_CONFIG_DIR".into(),
                            config.to_string_lossy().into_owned(),
                        ),
                        ("GH_TOKEN".into(), String::new()),
                        ("GITHUB_TOKEN".into(), String::new()),
                        ("GH_ENTERPRISE_TOKEN".into(), String::new()),
                        ("GITHUB_ENTERPRISE_TOKEN".into(), String::new()),
                    ],
                },
                &[
                    "auth".into(),
                    "token".into(),
                    "--hostname".into(),
                    c.host.clone(),
                ],
                None,
                login.cancel.clone(),
                20,
            )?;
            tauri::async_runtime::block_on(self.save_cancellable(
                c.clone(),
                value.trim().into(),
                Some(&login.cancel),
            ))?;
            Ok(())
        })();
        let _ = fs::remove_dir_all(config);
        outcome
    }
    pub fn auth_view(&self, id: Uuid) -> Result<AuthView> {
        self.auth
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)
            .ok_or("Sign-in session expired.")?
            .view
            .lock()
            .map(|v| v.clone())
            .map_err(|e| e.to_string())
    }
    pub fn auth_cancel(&self, id: Uuid) -> Result<()> {
        let sessions = self.auth.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&id)
            .ok_or("Sign-in session expired.")?
            .cancel
            .store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
    pub fn auth_url(&self, id: Uuid) -> Result<String> {
        let view = self.auth_view(id)?;
        if view.state != "waiting" {
            return Err("This sign-in link is no longer active.".into());
        }
        Ok(view.url)
    }
    pub fn shutdown(&self) {
        if let Ok(clones) = self.clones.lock() {
            for (_, cancel) in clones.values() {
                cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        if let Ok(sessions) = self.auth.lock() {
            for login in sessions.values() {
                login
                    .cancel
                    .store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }
}
fn browser_info(host: &str, raw: &str) -> (String, String) {
    let clean = crate::cli::clean(raw);
    let code = regex::Regex::new(r"\b[A-Z0-9]{4}-[A-Z0-9]{4}\b")
        .unwrap()
        .find(&clean)
        .map(|m| m.as_str().to_owned())
        .unwrap_or_default();
    let url = regex::Regex::new(r#"https://[^\s<>\x00-\x1f"']+"#)
        .unwrap()
        .find_iter(&clean)
        .map(|m| m.as_str().trim_end_matches(['.', ')']).to_string())
        .find(|s| {
            reqwest::Url::parse(s).is_ok_and(|u| {
                u.scheme() == "https"
                    && u.host_str() == Some(host)
                    && u.path() == "/login/device"
                    && u.query().is_none()
                    && u.fragment().is_none()
                    && u.username().is_empty()
                    && u.password().is_none()
                    && u.port().is_none()
            })
        })
        .unwrap_or_default();
    (code, url)
}
#[cfg(test)]
mod auth_tests {
    use super::*;
    #[test]
    fn links_are_host_bound_and_codes_are_public_device_codes() {
        let (code, url) = browser_info(
            "github.com",
            "Code ABCD-1234 https://github.com/login/device\n",
        );
        assert_eq!(code, "ABCD-1234");
        assert_eq!(url, "https://github.com/login/device");
        assert!(
            browser_info("github.com", "ABCD-1234 https://evil.example/login/device")
                .1
                .is_empty()
        );
        assert!(browser_info(
            "github.com",
            "ABCD-1234 https://github.com/login/device?token=bad"
        )
        .1
        .is_empty());
    }
}

#[cfg(test)]
mod live_checks {
    use super::*;
    #[tokio::test]
    #[ignore = "Uses the saved Personal profile for read-only Work GitHub checks"]
    async fn personal_profile_reads_work_repository() {
        let root = PathBuf::from(std::env::var_os("APPDATA").unwrap())
            .join("org.cloudcode.rust.preview/profile-v1");
        let store = cloudcode_core::Store::open(root).unwrap();
        let forge = Forge::open(store.root()).unwrap();
        let name = "Personal";
        {
            let connection = forge
                .list()
                .unwrap()
                .into_iter()
                .find(|c| c.name == name)
                .expect("Required named profile");
            forge
                .status(connection.id)
                .await
                .expect("Named profile authentication");
            let repos = forge
                .read(connection.id, "repositories", "", 0, 1)
                .await
                .expect("Repository listing");
            let values = repos["items"].as_array().unwrap();
            assert!(
                !values.is_empty(),
                "Named profile has no visible repositories"
            );
            let repository = std::env::var("CLOUDCODE_TEST_GITHUB_REPOSITORY")
                .expect("Set CLOUDCODE_TEST_GITHUB_REPOSITORY");
            let repository = repository.as_str();
            forge
                .read(connection.id, "repository", repository, 0, 1)
                .await
                .expect("Repository access");
            for (kind, detail) in [("closed_issues", "issue"), ("merged_pulls", "pull")] {
                let result = forge
                    .read(connection.id, kind, repository, 0, 1)
                    .await
                    .expect("Issue/request listing");
                let items = result["items"].as_array().unwrap();
                if let Some(item) = items.first() {
                    forge
                        .read(
                            connection.id,
                            detail,
                            repository,
                            item["number"].as_u64().unwrap(),
                            1,
                        )
                        .await
                        .expect("Issue/request details");
                }
                eprintln!(
                    "{name}: {kind} read passed ({} matching items on page 1)",
                    items.len()
                );
            }
            eprintln!("{name}: account and repository access independently verified");
        }
    }
    #[test]
    #[ignore = "Starts verified GitHub CLI in a temporary empty configuration, captures only device link then cancels"]
    fn real_github_login_yields_link_and_cancels() {
        let root = tempfile::tempdir().unwrap();
        let forge = std::sync::Arc::new(Forge::open(root.path()).unwrap());
        let c = Connection {
            id: Uuid::new_v4(),
            name: "Login test".into(),
            provider: "github".into(),
            host: "github.com".into(),
            account: None,
        };
        let view = forge.auth_start(c, std::sync::Arc::new(|_| {})).unwrap();
        let end = std::time::Instant::now() + std::time::Duration::from_secs(45);
        let mut found = false;
        while std::time::Instant::now() < end {
            let v = forge.auth_view(view.session_id).unwrap();
            if v.state == "waiting" {
                assert_eq!(v.url, "https://github.com/login/device");
                assert_eq!(v.code.len(), 9);
                found = true;
                break;
            }
            if v.state == "error" {
                panic!("{}", v.message);
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        forge.auth_cancel(view.session_id).unwrap();
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while std::time::Instant::now() < end {
            if forge.auth_view(view.session_id).unwrap().state == "cancelled" {
                assert!(forge.list().unwrap().is_empty());
                assert!(found, "No browser verification link arrived");
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("Sign-in did not settle after cancellation");
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewIssue {
    pub repository: String,
    pub title: String,
    pub body: String,
}

pub fn validate_draft_text(title: &str, body: &str) -> Result<()> {
    if title.trim().is_empty()
        || title.len() > 500
        || title.chars().any(char::is_control)
        || body.len() > 48000
        || body.contains('\0')
    {
        return Err("Enter a title up to 500 bytes and description up to 48 KiB.".into());
    }
    Ok(())
}

impl NewIssue {
    pub fn validate(&self, c: &Connection) -> Result<()> {
        read_route(c, "repository", &self.repository, 0, 1)?;
        validate_draft_text(&self.title, &self.body)
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewRequest {
    pub repository: String,
    pub title: String,
    pub body: String,
    pub source: String,
    pub target: String,
    pub draft: bool,
}
impl NewRequest {
    pub fn validate(&self, c: &Connection) -> Result<()> {
        read_route(c, "repository", &self.repository, 0, 1)?;
        validate_draft_text(&self.title, &self.body)?;
        let branch = regex::Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$").unwrap();
        for value in [&self.source, &self.target] {
            if !branch.is_match(value)
                || value.contains("..")
                || value.contains("//")
                || value.ends_with('/')
                || value.ends_with('.')
                || value.ends_with(".lock")
            {
                return Err("Enter valid source and target branch names.".into());
            }
        }
        if self.source == self.target {
            return Err("Source and target branches must differ.".into());
        }
        Ok(())
    }
    fn payload(&self, c: &Connection) -> Value {
        if c.provider == "github" {
            serde_json::json!({"title":self.title,"body":self.body,"head":self.source,"base":self.target,"draft":self.draft})
        } else {
            serde_json::json!({"title":if self.draft {format!("Draft: {}",self.title)}else{self.title.clone()},"description":self.body,"source_branch":self.source,"target_branch":self.target})
        }
    }
}
impl Forge {
    pub async fn create_request(
        &self,
        id: Uuid,
        expected: Connection,
        input: NewRequest,
    ) -> Result<Value> {
        input.validate(&expected)?;
        let collection = if expected.provider == "github" {
            "pulls"
        } else {
            "merge_requests"
        };
        let payload = input.payload(&expected);
        self.create_item(id, expected, &input.repository, collection, "pull", payload)
            .await
    }

    pub async fn create_issue(
        &self,
        id: Uuid,
        expected: Connection,
        input: NewIssue,
    ) -> Result<Value> {
        input.validate(&expected)?;
        let payload = if expected.provider == "github" {
            serde_json::json!({"title":input.title,"body":input.body})
        } else {
            serde_json::json!({"title":input.title,"description":input.body})
        };
        self.create_item(id, expected, &input.repository, "issues", "issue", payload)
            .await
    }

    async fn create_item(
        &self,
        id: Uuid,
        expected: Connection,
        repository: &str,
        collection: &str,
        kind: &str,
        payload: Value,
    ) -> Result<Value> {
        let c = self.connection(id)?;
        if c.host != expected.host
            || c.provider != expected.provider
            || c.account != expected.account
            || c.name != expected.name
        {
            return Err("Connection changed; review and approve again.".into());
        }
        let token = self
            .credential(id)?
            .get_password()
            .map_err(|_| "This profile needs sign-in; no other account was used.")?;
        let base = read_route(&c, "repository", repository, 0, 1)?;
        let route = format!("{}{base}/{collection}", c.api());
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|_| "Cannot create Git provider client.")?;
        let mut response=client.post(route).bearer_auth(token).header("User-Agent","CloudCode-Rust").json(&payload).send().await.map_err(|_|"Request outcome is uncertain. Refresh requests before retrying to avoid duplicates.")?;
        if !response.status().is_success() {
            return Err(match response.status().as_u16() {
                401 => "This profile needs sign-in.",
                403 => "This profile lacks permission or requires company SSO authorization.",
                404 if kind == "issue" => "Repository issues are unavailable to this profile.",
                404 => "Repository or source branch is inaccessible to this profile.",
                409 | 422 if kind == "issue" => "The provider rejected this issue. Check its title and repository issue settings.",
                409 | 422 => {
                    "Check branch names and existing requests; the provider rejected this request."
                }
                429 => "Provider rate limit reached. Retry later.",
                _ => "Provider failed to create the request. Refresh before retrying.",
            }
            .into());
        }
        let mut bytes = vec![];
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Request may have been created. Refresh the list before retrying.")?
        {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err("Request may have been created; refresh the list to confirm.".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "Request may have been created; refresh the list to confirm.")?;
        Ok(public_result(&c, kind, &value, 1))
    }
}
#[cfg(test)]
mod request_tests {
    use super::*;
    #[test]
    fn structured_request_rejects_invalid_branches_and_maps_drafts() {
        let mut c = Connection {
            id: Uuid::new_v4(),
            provider: "github".into(),
            host: "github.com".into(),
            name: "Work".into(),
            account: Some("fixture".into()),
        };
        let mut r = NewRequest {
            repository: "company/project".into(),
            title: "Fix issue".into(),
            body: "Tests passed".into(),
            source: "cloudcode/issue-1".into(),
            target: "main".into(),
            draft: true,
        };
        assert!(r.validate(&c).is_ok());
        assert_eq!(r.payload(&c)["draft"], true);
        r.source = "main".into();
        assert!(r.validate(&c).is_err());
        r.source = "bad..branch".into();
        assert!(r.validate(&c).is_err());
        r.source = "fix/one".into();
        c.provider = "gitlab".into();
        assert_eq!(r.payload(&c)["title"], "Draft: Fix issue");
    }
}

impl Forge {
    pub fn clone_begin(
        &self,
        id: Uuid,
        owner: String,
    ) -> Result<std::sync::Arc<std::sync::atomic::AtomicBool>> {
        let mut clones = self.clones.lock().map_err(|_| "Clone state unavailable.")?;
        if clones.contains_key(&id) || clones.len() >= 4 {
            return Err(
                "Clone operation is already active or the concurrency limit was reached.".into(),
            );
        }
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        clones.insert(id, (owner, cancel.clone()));
        Ok(cancel)
    }
    pub fn clone_cancel(&self, id: Uuid, owner: &str) -> Result<()> {
        let clones = self.clones.lock().map_err(|_| "Clone state unavailable.")?;
        let (window, cancel) = clones.get(&id).ok_or("Clone is no longer active.")?;
        if window != owner {
            return Err("Clone belongs to another window.".into());
        }
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
    pub fn clone_finish(&self, id: Uuid) {
        if let Ok(mut clones) = self.clones.lock() {
            clones.remove(&id);
        }
    }
}

#[cfg(test)]
mod clone_lifecycle_tests {
    use super::*;
    #[test]
    fn operation_ownership_duplicates_and_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let forge = Forge::open(dir.path()).unwrap();
        let id = Uuid::new_v4();
        let flag = forge.clone_begin(id, "main".into()).unwrap();
        assert!(forge.clone_begin(id, "main".into()).is_err());
        assert!(forge.clone_cancel(id, "other").is_err());
        assert!(!flag.load(std::sync::atomic::Ordering::SeqCst));
        forge.clone_cancel(id, "main").unwrap();
        assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
        forge.clone_finish(id);
        assert!(forge.clone_cancel(id, "main").is_err());
        let other = forge.clone_begin(Uuid::new_v4(), "main".into()).unwrap();
        forge.shutdown();
        assert!(other.load(std::sync::atomic::Ordering::SeqCst));
    }
}
