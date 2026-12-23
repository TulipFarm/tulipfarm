use percent_encoding::percent_decode_str;
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub const SHARED_PREVIEW_PREFIX: &str = "pv-";

const PREVIEW_KEY_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";

pub fn live_preview_key_of(preview_key: &str) -> String {
    Sha256::digest(format!("live:{preview_key}"))
        .iter()
        .take(26)
        .map(|byte| char::from(PREVIEW_KEY_ALPHABET[usize::from(byte % 32)]))
        .collect()
}

pub const RESERVED_APP_NAMES: &[&str] = &[
    "www",
    "app",
    "api",
    "admin",
    "auth",
    "login",
    "mail",
    "status",
    "docs",
    "help",
    "support",
    "blog",
    "cdn",
    "static",
    "assets",
    "preview",
    "gateway",
    "stg",
    "stage",
    "staging",
    "dev",
    "test",
    "tulipfarm",
    "ha",
    "jellyfin",
    "pi",
    "packs",
];

pub fn is_preview_key(value: &str) -> bool {
    value.len() == 26
        && value
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_valid_app_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.len() < 3 || bytes.len() > 63 {
        return false;
    }
    let first = bytes[0];
    let last = bytes[bytes.len() - 1];
    if !is_lower_alnum(first) || !is_lower_alnum(last) {
        return false;
    }
    if !bytes.iter().all(|&b| is_lower_alnum(b) || b == b'-') {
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

fn is_lower_alnum(b: u8) -> bool {
    matches!(b, b'a'..=b'z' | b'0'..=b'9')
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewHosts {
    pub domain: String,
    pub prefix: String,
}

pub fn preview_hosts(preview_domain: &str, sites_domain: Option<&str>) -> PreviewHosts {
    let domain = preview_domain.trim().to_ascii_lowercase();
    let domain = domain.trim_matches('.').to_owned();
    let shared =
        sites_domain.is_some_and(|s| s.trim().to_ascii_lowercase().trim_matches('.') == domain);
    PreviewHosts {
        domain,
        prefix: if shared {
            SHARED_PREVIEW_PREFIX.to_owned()
        } else {
            String::new()
        },
    }
}

fn normalize_host(host: &str) -> &str {
    let lower_end = host.trim_end_matches('.');
    if let Some((base, port)) = lower_end.rsplit_once(':')
        && !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
    {
        return base.trim_end_matches('.');
    }
    lower_end
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostMatch {
    NotForDomain,
    InvalidLabel,
    Matched(String),
}

pub fn preview_key_of(host: Option<&str>, domain: &str, prefix: &str) -> HostMatch {
    let Some(host) = host else {
        return HostMatch::NotForDomain;
    };
    let lower = host.to_ascii_lowercase();
    let name = normalize_host(&lower);
    let suffix = format!(".{domain}");
    let Some(label) = name.strip_suffix(&suffix) else {
        return HostMatch::NotForDomain;
    };
    let Some(key) = label.strip_prefix(prefix) else {
        return HostMatch::NotForDomain;
    };
    if is_preview_key(key) {
        HostMatch::Matched(key.to_owned())
    } else {
        HostMatch::InvalidLabel
    }
}

pub fn app_name_of(host: Option<&str>, domain: &str) -> HostMatch {
    let Some(host) = host else {
        return HostMatch::NotForDomain;
    };
    let lower = host.to_ascii_lowercase();
    let name = normalize_host(&lower);
    let suffix = format!(".{domain}");
    let Some(label) = name.strip_suffix(&suffix) else {
        return HostMatch::NotForDomain;
    };
    if is_valid_app_name(label) {
        HostMatch::Matched(label.to_owned())
    } else {
        HostMatch::InvalidLabel
    }
}

pub fn release_file_key(release_id: Uuid, path: &str) -> Option<String> {
    let decoded = percent_decode_str(path).decode_utf8().ok()?;
    if !decoded.starts_with('/') {
        return None;
    }
    let file = if decoded.ends_with('/') {
        format!("{}index.html", &decoded[1..])
    } else {
        decoded[1..].to_owned()
    };
    if !safe_segments(&file) {
        return None;
    }
    Some(format!("releases/{release_id}/{file}"))
}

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

fn safe_segments(path: &str) -> bool {
    path.split('/').all(|seg| {
        !seg.is_empty() && seg != "." && seg != ".." && !seg.contains('\\') && !seg.contains('\0')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_app_names() {
        assert!(is_valid_app_name("my-app-1"));
        assert!(!is_valid_app_name("ab"));
        assert!(!is_valid_app_name("my--app"));
        assert!(!is_valid_app_name("preview"));
        assert!(!is_valid_app_name("pv-abcdefghijklmnopqrstuvwxyz"));
    }

    #[test]
    fn matches_preview_and_app_hosts() {
        let key = "abcdefghijklmnopqrstuvwxyz";
        assert_eq!(
            preview_key_of(
                Some(&format!("pv-{key}.tulipfarm.site:443")),
                "tulipfarm.site",
                "pv-"
            ),
            HostMatch::Matched(key.to_owned())
        );
        assert_eq!(
            app_name_of(Some("my-app.tulipfarm.site"), "tulipfarm.site"),
            HostMatch::Matched("my-app".to_owned())
        );
        assert_eq!(
            app_name_of(Some("other.example.com"), "tulipfarm.site"),
            HostMatch::NotForDomain
        );
    }

    #[test]
    fn resolves_release_and_preview_paths() {
        let id = Uuid::nil();
        assert_eq!(
            release_file_key(id, "/"),
            Some(format!("releases/{id}/index.html"))
        );
        assert_eq!(release_file_key(id, "/../secret"), None);
        assert_eq!(
            preview_file_path("/assets/app.js"),
            Some("assets/app.js".to_owned())
        );
        assert_eq!(preview_file_path("/"), Some("index.html".to_owned()));
        assert_eq!(preview_file_path("/%2e%2e/etc"), None);
    }
}
