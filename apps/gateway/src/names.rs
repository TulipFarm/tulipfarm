//! Hostname, app-name, preview-key, and static file path helpers
//! (port of `@tulipfarm/apps` `names.ts` + `src/preview.ts` `previewFilePath`).

#![forbid(unsafe_code)]

use percent_encoding::percent_decode_str;

const SHARED_PREVIEW_PREFIX: &str = "pv-";

const RESERVED_APP_NAMES: &[&str] = &[
    "www",
    "app",
    "api",
    "admin",
    "auth",
    "login",
    "logout",
    "signup",
    "docs",
    "blog",
    "status",
    "mail",
    "smtp",
    "imap",
    "pop",
    "ftp",
    "ssh",
    "cdn",
    "static",
    "assets",
    "media",
    "files",
    "preview",
    "previews",
    "staging",
    "prod",
    "production",
    "dev",
    "test",
    "local",
    "localhost",
    "tulipfarm",
    "support",
    "help",
    "billing",
    "account",
    "accounts",
    "dashboard",
    "console",
    "gateway",
    "proxy",
    "edge",
    "internal",
    "system",
    "root",
    "null",
    "undefined",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewHosts {
    pub domain: String,
    pub prefix: String,
}

fn normalize_domain(raw: &str) -> String {
    raw.trim()
        .to_ascii_lowercase()
        .trim_matches('.')
        .to_string()
}

pub fn preview_hosts(preview_domain: &str, sites_domain: Option<&str>) -> PreviewHosts {
    let domain = normalize_domain(preview_domain);
    let shared = sites_domain.is_some_and(|s| normalize_domain(s) == domain);
    PreviewHosts {
        domain,
        prefix: if shared {
            SHARED_PREVIEW_PREFIX.to_string()
        } else {
            String::new()
        },
    }
}

fn strip_host_port_and_dot(host: &str) -> String {
    let lower = host.to_ascii_lowercase();
    let without_port = match lower.rfind(':') {
        Some(idx)
            if lower[idx + 1..].bytes().all(|b| b.is_ascii_digit()) && idx + 1 < lower.len() =>
        {
            &lower[..idx]
        }
        _ => lower.as_str(),
    };
    without_port.trim_end_matches('.').to_string()
}

pub fn is_preview_key(key: &str) -> bool {
    key.len() == 26
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b))
}

/// Returns:
/// - `None`: host is NOT owned by the preview gateway
/// - `Some(None)`: host IS under the preview domain/prefix, but the key is invalid
/// - `Some(Some(key))`: valid 26-char base32 preview key
pub fn preview_key_of(host: Option<&str>, hosts: &PreviewHosts) -> Option<Option<String>> {
    let host = host?;
    let name = strip_host_port_and_dot(host);
    let suffix = format!(".{}", hosts.domain);
    let label = name.strip_suffix(&suffix)?;
    let key = label.strip_prefix(&hosts.prefix)?;
    if is_preview_key(key) {
        Some(Some(key.to_string()))
    } else {
        Some(None)
    }
}

pub fn is_valid_app_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.len() < 3 || bytes.len() > 63 {
        return false;
    }
    let first = bytes[0];
    let last = bytes[bytes.len() - 1];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    if !(last.is_ascii_lowercase() || last.is_ascii_digit()) {
        return false;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return false;
    }
    if name.contains("--") {
        return false;
    }
    if RESERVED_APP_NAMES.contains(&name) {
        return false;
    }
    if let Some(rest) = name.strip_prefix(SHARED_PREVIEW_PREFIX)
        && is_preview_key(rest)
    {
        return false;
    }
    true
}

/// Returns:
/// - `None`: host is NOT under `.<domain>`
/// - `Some(None)`: host is under `.<domain>` but app name is invalid
/// - `Some(Some(name))`: valid public app name
pub fn app_name_of(host: Option<&str>, domain: &str) -> Option<Option<String>> {
    let host = host?;
    let name = strip_host_port_and_dot(host);
    let suffix = format!(".{domain}");
    let label = name.strip_suffix(&suffix)?;
    if is_valid_app_name(label) {
        Some(Some(label.to_string()))
    } else {
        Some(None)
    }
}

/// Maps a request pathname to a safe relative file path (port of `previewFilePath`).
pub fn preview_file_path(pathname: &str) -> Option<String> {
    let decoded = percent_decode_str(pathname).decode_utf8().ok()?;
    if !decoded.starts_with('/') || decoded.contains('\0') {
        return None;
    }
    let mut path = decoded.into_owned();
    if path.ends_with('/') {
        path.push_str("index.html");
    }
    let segments: Vec<&str> = path[1..].split('/').collect();
    if segments
        .iter()
        .any(|s| s.is_empty() || *s == "." || *s == "..")
    {
        return None;
    }
    Some(segments.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_preview_hosts_and_keys() {
        let dedicated = preview_hosts("preview.tulipfarm.test", Some("apps.tulipfarm.test"));
        assert_eq!(dedicated.prefix, "");
        let valid_key = "abcdefghijklmnopqrstuvwxyz";
        assert_eq!(
            preview_key_of(
                Some(&format!("{valid_key}.preview.tulipfarm.test:443")),
                &dedicated
            ),
            Some(Some(valid_key.to_string()))
        );
        assert_eq!(
            preview_key_of(Some("short.preview.tulipfarm.test"), &dedicated),
            Some(None)
        );
        assert_eq!(preview_key_of(Some("other.example.com"), &dedicated), None);

        let shared = preview_hosts("apps.tulipfarm.test", Some("apps.tulipfarm.test"));
        assert_eq!(shared.prefix, "pv-");
        assert_eq!(
            preview_key_of(
                Some(&format!("pv-{valid_key}.apps.tulipfarm.test")),
                &shared
            ),
            Some(Some(valid_key.to_string()))
        );
        assert_eq!(
            preview_key_of(Some("acme-app.apps.tulipfarm.test"), &shared),
            None
        );
    }

    #[test]
    fn parses_public_app_names() {
        assert_eq!(
            app_name_of(
                Some("acme-api.apps.tulipfarm.test:8080"),
                "apps.tulipfarm.test"
            ),
            Some(Some("acme-api".to_string()))
        );
        assert_eq!(
            app_name_of(Some("xn--bad.apps.tulipfarm.test"), "apps.tulipfarm.test"),
            Some(None)
        );
        assert_eq!(
            app_name_of(Some("other.example.com"), "apps.tulipfarm.test"),
            None
        );
    }

    #[test]
    fn maps_preview_file_paths_safely() {
        assert_eq!(preview_file_path("/"), Some("index.html".to_string()));
        assert_eq!(
            preview_file_path("/docs/"),
            Some("docs/index.html".to_string())
        );
        assert_eq!(
            preview_file_path("/assets/app%201.js"),
            Some("assets/app 1.js".to_string())
        );
        assert_eq!(preview_file_path("/../secret"), None);
        assert_eq!(preview_file_path("/a//b"), None);
    }
}
