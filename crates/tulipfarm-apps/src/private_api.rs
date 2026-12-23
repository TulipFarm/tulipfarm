use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use serde::Serialize;
use sha2::Sha256;
use uuid::Uuid;

pub const PRIVATE_APP_API_PREFIX: &str = "/_tulipfarm/v1";
pub const PRIVATE_APP_VIEWER_HEADER: &str = "tulipfarm-private-app-viewer";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PrivateAppMode {
    Draft,
    Live,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateAppViewerClaim {
    pub workspace_id: Uuid,
    pub app_id: Uuid,
    pub membership_id: Uuid,
    pub mode: PrivateAppMode,
    pub minted_at: u64,
}

pub fn is_private_app_api_path(path: &str) -> bool {
    path.strip_prefix(PRIVATE_APP_API_PREFIX)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn has_valid_escapes(path: &str) -> bool {
    path.split('%').skip(1).all(|part| {
        part.as_bytes()
            .get(..2)
            .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    })
}

pub fn allowed_private_app_api_subpath<'a>(method: &str, path: &'a str) -> Option<&'a str> {
    let raw = path.strip_prefix(PRIVATE_APP_API_PREFIX)?;
    if !has_valid_escapes(raw) {
        return None;
    }
    let decoded = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .ok()?;
    if decoded.contains(['\0', '\\']) {
        return None;
    }
    let segments: Vec<&str> = decoded.strip_prefix('/')?.split('/').collect();
    if segments.iter().any(|part| matches!(*part, "" | "." | "..")) {
        return None;
    }
    let allowed = match segments.as_slice() {
        ["me"] => method == "GET",
        ["tables" | "files", ..] => {
            matches!(method, "GET" | "POST" | "PUT" | "PATCH" | "DELETE")
        }
        ["workflows" | "agents", ..] => matches!(method, "GET" | "POST"),
        _ => false,
    };
    allowed.then_some(raw)
}

pub fn sign_private_app_viewer(secret: &[u8], claim: &PrivateAppViewerClaim) -> Option<String> {
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claim).ok()?);
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).ok()?;
    mac.update(payload.as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Some(format!("{payload}.{signature}"))
}
