use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use tulipfarm_keyring::Keyring;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

const HKDF_INFO: &[u8] = b"tulipfarm app request handle v2";
const APP_BYTES: usize = 16;
const MINTED_BYTES: usize = 4;
const RANDOM_BYTES: usize = 12;
const MAC_BYTES: usize = 16;
const SIGNED_BYTES: usize = APP_BYTES + MINTED_BYTES + RANDOM_BYTES;
const TOTAL_BYTES: usize = SIGNED_BYTES + MAC_BYTES;

#[derive(Clone)]
pub struct RequestHandleKey {
    current: [u8; 32],
    accepted: Vec<[u8; 32]>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedRequestHandle {
    pub handle: String,
    pub app_id: Uuid,
    pub minted_at: u32,
}

fn derive_key(raw: &[u8; 32]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(&[]), raw);
    let mut out = [0u8; 32];
    let _ = hk.expand(HKDF_INFO, &mut out);
    out
}

fn compute_mac(key: &[u8; 32], body: &[u8]) -> [u8; MAC_BYTES] {
    let Ok(mut mac) = HmacSha256::new_from_slice(key) else {
        return [0u8; MAC_BYTES];
    };
    mac.update(body);
    let result = mac.finalize().into_bytes();
    let mut out = [0u8; MAC_BYTES];
    out.copy_from_slice(&result[..MAC_BYTES]);
    out
}

impl RequestHandleKey {
    pub fn from_keyring(keyring: &Keyring) -> Self {
        let current = derive_key(&keyring.current.key);
        let mut accepted = Vec::with_capacity(1 + keyring.previous.len());
        accepted.push(current);
        for prev in keyring.previous.values() {
            accepted.push(derive_key(prev));
        }
        Self { current, accepted }
    }

    pub fn sign(&self, app_id: Uuid) -> String {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as u32)
            .unwrap_or(0);
        self.sign_at(app_id, now)
    }

    pub fn sign_at(&self, app_id: Uuid, minted_at: u32) -> String {
        let mut body = [0u8; SIGNED_BYTES];
        body[..APP_BYTES].copy_from_slice(app_id.as_bytes());
        body[APP_BYTES..APP_BYTES + MINTED_BYTES].copy_from_slice(&minted_at.to_be_bytes());
        rand::rngs::OsRng.fill_bytes(&mut body[APP_BYTES + MINTED_BYTES..SIGNED_BYTES]);
        let tag = compute_mac(&self.current, &body);
        let mut raw = [0u8; TOTAL_BYTES];
        raw[..SIGNED_BYTES].copy_from_slice(&body);
        raw[SIGNED_BYTES..TOTAL_BYTES].copy_from_slice(&tag);
        format!("tfr_{}", URL_SAFE_NO_PAD.encode(raw))
    }

    pub fn verify(&self, input: &str) -> Option<SignedRequestHandle> {
        let encoded = input.strip_prefix("tfr_")?;
        if encoded.len() != 64 {
            return None;
        }
        let decoded = URL_SAFE_NO_PAD.decode(encoded).ok()?;
        if decoded.len() != TOTAL_BYTES {
            return None;
        }
        let body = &decoded[..SIGNED_BYTES];
        let tag = &decoded[SIGNED_BYTES..TOTAL_BYTES];
        let valid = self
            .accepted
            .iter()
            .any(|k| bool::from(compute_mac(k, body).ct_eq(tag)));
        if !valid {
            return None;
        }
        let app_bytes: [u8; 16] = body[..APP_BYTES].try_into().ok()?;
        let minted_bytes: [u8; 4] = body[APP_BYTES..APP_BYTES + MINTED_BYTES].try_into().ok()?;
        Some(SignedRequestHandle {
            handle: input.to_owned(),
            app_id: Uuid::from_bytes(app_bytes),
            minted_at: u32::from_be_bytes(minted_bytes),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tulipfarm_keyring::parse_keyring;

    #[test]
    fn signs_and_verifies_request_handle() -> Result<(), Box<dyn std::error::Error>> {
        let mut env = HashMap::new();
        env.insert("WORKSPACE_RUNTIME_KEY_ID".to_owned(), "k1".to_owned());
        env.insert(
            "WORKSPACE_RUNTIME_KEY".to_owned(),
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
        );
        let keyring = parse_keyring(&env, "WORKSPACE_RUNTIME")?;
        let key = RequestHandleKey::from_keyring(&keyring);
        let app_id = Uuid::parse_str("11111111-2222-4333-8444-555555555555")?;
        let handle = key.sign_at(app_id, 1_700_000_000);
        assert!(handle.starts_with("tfr_"));
        assert_eq!(handle.len(), 68);
        let verified = key.verify(&handle);
        assert_eq!(
            verified,
            Some(SignedRequestHandle {
                handle,
                app_id,
                minted_at: 1_700_000_000,
            })
        );
        Ok(())
    }
}
