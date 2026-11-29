//! Versioned AES-256-GCM envelope encryption keyring with key rotation and AAD binding.
//!
//! Byte-for-byte compatible with `@tulipfarm/keyring` and `packages/workspaces/src/credentials.ts`.

#![forbid(unsafe_code)]

use aes_gcm::{
    Aes256Gcm, Key, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use thiserror::Error;

pub const ENVELOPE_VERSION: u8 = 1;
const KEY_BYTES: usize = 32;
const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

#[derive(Debug, Error)]
pub enum KeyringError {
    #[error("key id must be non-empty")]
    EmptyKeyId,
    #[error("key '{0}' must be 64 hex characters (32 bytes)")]
    InvalidKeyHex(String),
    #[error("previous keys JSON is invalid: {0}")]
    InvalidPreviousKeysJson(String),
    #[error("duplicate key id '{0}'")]
    DuplicateKeyId(String),
    #[error("invalid credential envelope JSON: {0}")]
    InvalidEnvelope(String),
    #[error("unsupported credential envelope version {0}")]
    UnsupportedVersion(u8),
    #[error("unknown keyring key id '{0}'")]
    UnknownKeyId(String),
    #[error("invalid base64 or field length in envelope")]
    InvalidEnvelopeBytes,
    #[error("AES-256-GCM decryption failed")]
    DecryptionFailed,
    #[error("AES-256-GCM encryption failed")]
    EncryptionFailed,
    #[error("decrypted payload is not valid UTF-8")]
    InvalidUtf8,
}

#[derive(Debug, Clone)]
pub struct Keyring {
    current_id: String,
    keys: HashMap<String, [u8; KEY_BYTES]>,
}

impl Keyring {
    pub fn current_id(&self) -> &str {
        &self.current_id
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedEnvelope {
    pub version: u8,
    pub key_id: String,
    pub nonce: String,
    pub ciphertext: String,
    pub tag: String,
}

/// Compact AES-256-GCM envelope stored by integration credentials and workspace secrets.
/// Property order matches `@tulipfarm/keyring`'s `compactEnvelopeSchema`: `keyId, nonce, tag, ciphertext`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactEnvelope {
    pub key_id: String,
    pub nonce: String,
    pub tag: String,
    pub ciphertext: String,
}

/// Loads `<PREFIX>_KEY_ID`, `<PREFIX>_KEY`, and optional `<PREFIX>_PREVIOUS_KEYS` from environment.
pub fn parse_keyring_from_env(prefix: &str) -> Result<Keyring, KeyringError> {
    let key_id = std::env::var(format!("{prefix}_KEY_ID")).unwrap_or_default();
    let key = std::env::var(format!("{prefix}_KEY")).unwrap_or_default();
    let previous = std::env::var(format!("{prefix}_PREVIOUS_KEYS")).ok();
    parse_keyring(&key_id, &key, previous.as_deref())
}

/// Encrypts `plaintext` into a `CompactEnvelope` using `aad`.
pub fn encrypt_compact(
    keyring: &Keyring,
    plaintext: &str,
    aad: &[u8],
) -> Result<CompactEnvelope, KeyringError> {
    let env = encrypt_with_aad(keyring, plaintext, |_| aad.to_vec())?;
    Ok(CompactEnvelope {
        key_id: env.key_id,
        nonce: env.nonce,
        tag: env.tag,
        ciphertext: env.ciphertext,
    })
}

/// Decrypts a `CompactEnvelope` using `aad`.
pub fn decrypt_compact(
    keyring: &Keyring,
    envelope: &CompactEnvelope,
    aad: &[u8],
) -> Result<String, KeyringError> {
    let env = EncryptedEnvelope {
        version: ENVELOPE_VERSION,
        key_id: envelope.key_id.clone(),
        nonce: envelope.nonce.clone(),
        ciphertext: envelope.ciphertext.clone(),
        tag: envelope.tag.clone(),
    };
    decrypt_with_aad(keyring, &env, |_| aad.to_vec())
}

fn decode_hex_key(id: &str, hex_str: &str) -> Result<[u8; KEY_BYTES], KeyringError> {
    let trimmed = hex_str.trim();
    if trimmed.len() != KEY_BYTES * 2 {
        return Err(KeyringError::InvalidKeyHex(id.to_string()));
    }
    let bytes = hex::decode(trimmed).map_err(|_| KeyringError::InvalidKeyHex(id.to_string()))?;
    let mut out = [0u8; KEY_BYTES];
    out.copy_from_slice(&bytes);
    Ok(out)
}

pub fn parse_keyring(
    current_id: &str,
    current_key_hex: &str,
    previous_keys_json: Option<&str>,
) -> Result<Keyring, KeyringError> {
    let cid = current_id.trim();
    if cid.is_empty() {
        return Err(KeyringError::EmptyKeyId);
    }
    let mut keys = HashMap::new();
    keys.insert(cid.to_string(), decode_hex_key(cid, current_key_hex)?);

    if let Some(raw) = previous_keys_json.map(str::trim).filter(|s| !s.is_empty()) {
        let parsed: HashMap<String, String> = serde_json::from_str(raw)
            .map_err(|e| KeyringError::InvalidPreviousKeysJson(e.to_string()))?;
        for (id, hex_val) in parsed {
            let trimmed_id = id.trim();
            if trimmed_id.is_empty() {
                return Err(KeyringError::EmptyKeyId);
            }
            if keys.contains_key(trimmed_id) {
                return Err(KeyringError::DuplicateKeyId(trimmed_id.to_string()));
            }
            keys.insert(
                trimmed_id.to_string(),
                decode_hex_key(trimmed_id, &hex_val)?,
            );
        }
    }

    Ok(Keyring {
        current_id: cid.to_string(),
        keys,
    })
}

/// Exact AAD format: `JSON.stringify([1, workspaceId, capability, generation, keyId])`.
pub fn credential_aad(
    workspace_id: &str,
    capability: &str,
    generation: i32,
    key_id: &str,
) -> Vec<u8> {
    serde_json::json!([
        ENVELOPE_VERSION,
        workspace_id,
        capability,
        generation,
        key_id
    ])
    .to_string()
    .into_bytes()
}

pub fn decrypt_credential(
    keyring: &Keyring,
    envelope_json: &str,
    workspace_id: &str,
    capability: &str,
    generation: i32,
) -> Result<String, KeyringError> {
    let envelope: EncryptedEnvelope = serde_json::from_str(envelope_json)
        .map_err(|e| KeyringError::InvalidEnvelope(e.to_string()))?;

    if envelope.version != ENVELOPE_VERSION {
        return Err(KeyringError::UnsupportedVersion(envelope.version));
    }

    let key_bytes = keyring
        .keys
        .get(&envelope.key_id)
        .ok_or_else(|| KeyringError::UnknownKeyId(envelope.key_id.clone()))?;

    let nonce_bytes = B64
        .decode(envelope.nonce.as_bytes())
        .map_err(|_| KeyringError::InvalidEnvelopeBytes)?;
    let ciphertext = B64
        .decode(envelope.ciphertext.as_bytes())
        .map_err(|_| KeyringError::InvalidEnvelopeBytes)?;
    let tag = B64
        .decode(envelope.tag.as_bytes())
        .map_err(|_| KeyringError::InvalidEnvelopeBytes)?;

    if nonce_bytes.len() != NONCE_BYTES || tag.len() != TAG_BYTES {
        return Err(KeyringError::InvalidEnvelopeBytes);
    }

    let mut combined = Vec::with_capacity(ciphertext.len() + tag.len());
    combined.extend_from_slice(&ciphertext);
    combined.extend_from_slice(&tag);

    let aad = credential_aad(workspace_id, capability, generation, &envelope.key_id);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key_bytes));
    let nonce = Nonce::from_slice(&nonce_bytes);

    let plaintext = cipher
        .decrypt(
            nonce,
            Payload {
                msg: &combined,
                aad: &aad,
            },
        )
        .map_err(|_| KeyringError::DecryptionFailed)?;

    String::from_utf8(plaintext).map_err(|_| KeyringError::InvalidUtf8)
}

/// Encrypts `plaintext` with the keyring's current key, binding `aad_for_key(key_id)`.
pub fn encrypt_with_aad(
    keyring: &Keyring,
    plaintext: &str,
    aad_for_key: impl FnOnce(&str) -> Vec<u8>,
) -> Result<EncryptedEnvelope, KeyringError> {
    let key_bytes = keyring
        .keys
        .get(&keyring.current_id)
        .ok_or_else(|| KeyringError::UnknownKeyId(keyring.current_id.clone()))?;

    let mut nonce_bytes = [0u8; NONCE_BYTES];
    rand::rng().fill_bytes(&mut nonce_bytes);

    let aad = aad_for_key(&keyring.current_id);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key_bytes));
    let nonce = Nonce::from_slice(&nonce_bytes);

    let mut combined = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext.as_bytes(),
                aad: &aad,
            },
        )
        .map_err(|_| KeyringError::EncryptionFailed)?;

    let split_at = combined.len().saturating_sub(TAG_BYTES);
    let tag = combined.split_off(split_at);

    Ok(EncryptedEnvelope {
        version: ENVELOPE_VERSION,
        key_id: keyring.current_id.clone(),
        nonce: B64.encode(nonce_bytes),
        ciphertext: B64.encode(combined),
        tag: B64.encode(tag),
    })
}

/// Decrypts an `EncryptedEnvelope` using `keyring`, binding `aad_for_key(envelope.key_id)`.
pub fn decrypt_with_aad(
    keyring: &Keyring,
    envelope: &EncryptedEnvelope,
    aad_for_key: impl FnOnce(&str) -> Vec<u8>,
) -> Result<String, KeyringError> {
    if envelope.version != ENVELOPE_VERSION {
        return Err(KeyringError::UnsupportedVersion(envelope.version));
    }

    let key_bytes = keyring
        .keys
        .get(&envelope.key_id)
        .ok_or_else(|| KeyringError::UnknownKeyId(envelope.key_id.clone()))?;

    let nonce_bytes = B64
        .decode(envelope.nonce.as_bytes())
        .map_err(|_| KeyringError::InvalidEnvelopeBytes)?;
    let ciphertext = B64
        .decode(envelope.ciphertext.as_bytes())
        .map_err(|_| KeyringError::InvalidEnvelopeBytes)?;
    let tag = B64
        .decode(envelope.tag.as_bytes())
        .map_err(|_| KeyringError::InvalidEnvelopeBytes)?;

    if nonce_bytes.len() != NONCE_BYTES || tag.len() != TAG_BYTES {
        return Err(KeyringError::InvalidEnvelopeBytes);
    }

    let mut combined = Vec::with_capacity(ciphertext.len() + tag.len());
    combined.extend_from_slice(&ciphertext);
    combined.extend_from_slice(&tag);

    let aad = aad_for_key(&envelope.key_id);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key_bytes));
    let nonce = Nonce::from_slice(&nonce_bytes);

    let plaintext = cipher
        .decrypt(
            nonce,
            Payload {
                msg: &combined,
                aad: &aad,
            },
        )
        .map_err(|_| KeyringError::DecryptionFailed)?;

    String::from_utf8(plaintext).map_err(|_| KeyringError::InvalidUtf8)
}

pub fn encrypt_credential(
    keyring: &Keyring,
    plaintext: &str,
    workspace_id: &str,
    capability: &str,
    generation: i32,
) -> Result<String, KeyringError> {
    let key_bytes = keyring
        .keys
        .get(&keyring.current_id)
        .ok_or_else(|| KeyringError::UnknownKeyId(keyring.current_id.clone()))?;

    let mut nonce_bytes = [0u8; NONCE_BYTES];
    rand::rng().fill_bytes(&mut nonce_bytes);

    let aad = credential_aad(workspace_id, capability, generation, &keyring.current_id);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key_bytes));
    let nonce = Nonce::from_slice(&nonce_bytes);

    let mut combined = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext.as_bytes(),
                aad: &aad,
            },
        )
        .map_err(|_| KeyringError::EncryptionFailed)?;

    let split_at = combined.len().saturating_sub(TAG_BYTES);
    let tag = combined.split_off(split_at);

    let envelope = EncryptedEnvelope {
        version: ENVELOPE_VERSION,
        key_id: keyring.current_id.clone(),
        nonce: B64.encode(nonce_bytes),
        ciphertext: B64.encode(combined),
        tag: B64.encode(tag),
    };
    serde_json::to_string(&envelope).map_err(|e| KeyringError::InvalidEnvelope(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const PREV_KEY: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    #[test]
    fn roundtrip_and_aad_binding() {
        let keyring = parse_keyring("v2", TEST_KEY, Some(&format!(r#"{{"v1":"{PREV_KEY}"}}"#)))
            .expect("keyring parses");
        let ws = "11111111-2222-3333-4444-555555555555";
        let secret =
            "postgres://ws_11111111222233334444555555555555_migration:pw@127.0.0.1:5432/tf";
        let env = encrypt_credential(&keyring, secret, ws, "migration", 1).expect("encrypt");
        let dec = decrypt_credential(&keyring, &env, ws, "migration", 1).expect("decrypt");
        assert_eq!(dec, secret);

        assert!(
            decrypt_credential(
                &keyring,
                &env,
                "00000000-0000-0000-0000-000000000000",
                "migration",
                1
            )
            .is_err()
        );
        assert!(decrypt_credential(&keyring, &env, ws, "runtime", 1).is_err());
        assert!(decrypt_credential(&keyring, &env, ws, "migration", 2).is_err());
    }

    #[test]
    fn previous_key_decryption_works() {
        let old_kr = parse_keyring("v1", PREV_KEY, None).expect("old keyring");
        let new_kr = parse_keyring("v2", TEST_KEY, Some(&format!(r#"{{"v1":"{PREV_KEY}"}}"#)))
            .expect("new keyring");
        let ws = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let env = encrypt_credential(&old_kr, "postgres://u:p@h/db", ws, "migration", 3)
            .expect("encrypt with v1");
        let dec =
            decrypt_credential(&new_kr, &env, ws, "migration", 3).expect("decrypt with v2+v1");
        assert_eq!(dec, "postgres://u:p@h/db");
    }
}
