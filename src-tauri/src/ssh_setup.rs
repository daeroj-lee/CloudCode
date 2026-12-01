use crate::execution::Result;
use std::{collections::BTreeMap, fs::File, io::Read, path::PathBuf};

const MAX_CONFIG_BYTES: u64 = 256 * 1024;

pub fn config_hosts() -> Result<Vec<String>> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .ok_or("The OpenSSH home directory is unavailable.")?;
    config_hosts_in(PathBuf::from(home).join(".ssh"))
}

fn config_hosts_in(ssh: PathBuf) -> Result<Vec<String>> {
    let config = read_config(ssh.join("config"))?;
    let managed = if config.lines().any(|line| {
        directive(line).is_some_and(|(key, value)| {
            key.eq_ignore_ascii_case("Include")
                && value.split_whitespace().any(|path| {
                    matches!(
                        path.trim_matches('"'),
                        "config.d/*.conf" | "config.d/cloudcode.conf"
                    )
                })
        })
    }) {
        read_config(ssh.join("config.d/cloudcode.conf"))?
    } else {
        String::new()
    };
    Ok(literal_hosts(config.lines().chain(managed.lines())))
}

fn read_config(path: PathBuf) -> Result<String> {
    match path.metadata() {
        Ok(metadata) if metadata.is_file() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        _ => return Err("Could not read the local OpenSSH config.".into()),
    }
    let file = File::open(path).map_err(|_| "Could not read the local OpenSSH config.")?;
    let mut config = Vec::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut config)
        .map_err(|_| "Could not read the local OpenSSH config.")?;
    if config.len() as u64 > MAX_CONFIG_BYTES {
        return Err(
            "The OpenSSH config is too large to list aliases. Enter the alias manually.".into(),
        );
    }
    Ok(String::from_utf8_lossy(&config).into_owned())
}

fn directive(line: &str) -> Option<(&str, &str)> {
    let line = line
        .trim_start_matches('\u{feff}')
        .split('#')
        .next()?
        .trim();
    let (keyword, value) = line.split_once(|c: char| c == '=' || c.is_whitespace())?;
    Some((keyword, value.trim_start().trim_start_matches('=').trim()))
}

fn literal_hosts<'a>(lines: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut hosts = BTreeMap::new();
    for line in lines {
        let Some((keyword, value)) = directive(line) else {
            continue;
        };
        if !keyword.eq_ignore_ascii_case("Host") {
            continue;
        }
        for token in value
            .trim_start()
            .trim_start_matches('=')
            .split_whitespace()
        {
            let alias = token
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(token);
            if !alias.is_empty()
                && alias.len() <= 128
                && !alias.starts_with('-')
                && alias
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            {
                hosts
                    .entry(alias.to_ascii_lowercase())
                    .or_insert_with(|| alias.to_owned());
            }
        }
    }
    hosts.into_values().take(256).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_only_literal_aliases_without_evaluating_config() {
        let config = "\u{feff}  Host build Dev # ignored\n   HostName private.example\n\
                      Include other-config\nMatch exec \"echo ignored\"\n\
                      host = \"lab\" dev *.example !excluded -option\nHost build-2\n";
        assert_eq!(
            literal_hosts(config.lines()),
            ["build", "build-2", "Dev", "lab"]
        );
    }
    #[test]
    fn existing_cloudcode_aliases_are_listed_without_changing_either_config() {
        let ssh = tempfile::tempdir().unwrap();
        let config = ssh.path().join("config");
        let managed = ssh.path().join("config.d/cloudcode.conf");
        std::fs::create_dir(managed.parent().unwrap()).unwrap();
        let previous = "Include config.d/*.conf\nHost personal\n";
        let profiles = "Host work\n  HostName work.example\n";
        std::fs::write(&config, previous).unwrap();
        std::fs::write(&managed, profiles).unwrap();
        assert_eq!(
            config_hosts_in(ssh.path().to_path_buf()).unwrap(),
            ["personal", "work"]
        );
        assert_eq!(std::fs::read_to_string(&config).unwrap(), previous);
        assert_eq!(std::fs::read_to_string(&managed).unwrap(), profiles);
    }
}
