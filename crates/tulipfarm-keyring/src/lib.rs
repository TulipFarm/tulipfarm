#![forbid(unsafe_code)]

use std::collections::HashMap;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum KeyringError {
    #[error("{0} encryption key configuration is invalid")]
    ConfigurationInvalid(String),
    #[error("{0} previous encryption keys are invalid")]
    PreviousKeysInvalid(String),
    #[error("{0} previous encryption keys repeat the current key ID")]
    DuplicateKeyId(String),
    #[error("Encryption key version unavailable")]
    KeyUnavailable,
    #[error("Encrypted envelope is invalid")]
    EnvelopeInvalid,
}

#[derive(Clone)]
pub struct EncryptionKey {
    pub key_id: String,
    pub key: [u8; 32],
}

#[derive(Clone)]
pub struct Keyring {
    pub current: EncryptionKey,
    pub previous: HashMap<String, [u8; 32]>,
}

impl Keyring {
    pub fn key_material(&self, key_id: &str) -> Option<&[u8; 32]> {
        if key_id == self.current.key_id {
            Some(&self.current.key)
        } else {
            self.previous.get(key_id)
        }
    }

    pub fn all_keys(&self) -> Vec<&[u8; 32]> {
        let mut keys = Vec::with_capacity(1 + self.previous.len());
        keys.push(&self.current.key);
        for key in self.previous.values() {
            keys.push(key);
        }
        keys
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VersionedEnvelope {
    pub version: u8,
    pub key_id: String,
    pub nonce: String,
    pub ciphertext: String,
    pub tag: String,
}

fn parse_hex_key(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let bytes = hex::decode(raw).ok()?;
    bytes.try_into().ok()
}

pub fn parse_current_key(
    env: &HashMap<String, String>,
    prefix: &str,
) -> Result<EncryptionKey, KeyringError> {
    let key_id_var = format!("{prefix}_KEY_ID");
    let key_var = format!("{prefix}_KEY");
    let key_id = env
        .get(&key_id_var)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| KeyringError::ConfigurationInvalid(prefix.to_owned()))?;
    let key_hex = env
        .get(&key_var)
        .ok_or_else(|| KeyringError::ConfigurationInvalid(prefix.to_owned()))?;
    let key = parse_hex_key(key_hex)
        .ok_or_else(|| KeyringError::ConfigurationInvalid(prefix.to_owned()))?;
    Ok(EncryptionKey {
        key_id: key_id.clone(),
        key,
    })
}

pub fn parse_keyring(env: &HashMap<String, String>, prefix: &str) -> Result<Keyring, KeyringError> {
    let current = parse_current_key(env, prefix)?;
    let prev_var = format!("{prefix}_PREVIOUS_KEYS");
    let mut previous = HashMap::new();
    if let Some(raw) = env.get(&prev_var)
        && !raw.is_empty()
    {
        let parsed: HashMap<String, String> = serde_json::from_str(raw)
            .map_err(|_| KeyringError::PreviousKeysInvalid(prefix.to_owned()))?;
        for (key_id, value) in parsed {
            if key_id.is_empty() {
                return Err(KeyringError::PreviousKeysInvalid(prefix.to_owned()));
            }
            if key_id == current.key_id {
                return Err(KeyringError::DuplicateKeyId(prefix.to_owned()));
            }
            let key = parse_hex_key(&value)
                .ok_or_else(|| KeyringError::PreviousKeysInvalid(prefix.to_owned()))?;
            previous.insert(key_id, key);
        }
    }
    Ok(Keyring { current, previous })
}

pub fn encrypt_versioned(
    plaintext: &str,
    key: &EncryptionKey,
    aad: &[u8],
) -> Result<VersionedEnvelope, KeyringError> {
    let cipher = Aes256Gcm::new_from_slice(&key.key).map_err(|_| KeyringError::EnvelopeInvalid)?;
    let mut nonce_bytes = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let combined = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext.as_bytes(),
                aad,
            },
        )
        .map_err(|_| KeyringError::EnvelopeInvalid)?;
    if combined.len() < 16 {
        return Err(KeyringError::EnvelopeInvalid);
    }
    let split = combined.len() - 16;
    Ok(VersionedEnvelope {
        version: 1,
        key_id: key.key_id.clone(),
        nonce: STANDARD.encode(nonce_bytes),
        ciphertext: STANDARD.encode(&combined[..split]),
        tag: STANDARD.encode(&combined[split..]),
    })
}

pub fn decrypt_versioned(
    envelope: &VersionedEnvelope,
    keyring: &Keyring,
    aad: &[u8],
) -> Result<String, KeyringError> {
    if envelope.version != 1 || envelope.key_id.is_empty() {
        return Err(KeyringError::EnvelopeInvalid);
    }
    let material = keyring
        .key_material(&envelope.key_id)
        .ok_or(KeyringError::KeyUnavailable)?;
    let nonce_bytes = STANDARD
        .decode(&envelope.nonce)
        .map_err(|_| KeyringError::EnvelopeInvalid)?;
    let tag_bytes = STANDARD
        .decode(&envelope.tag)
        .map_err(|_| KeyringError::EnvelopeInvalid)?;
    let ciphertext_bytes = STANDARD
        .decode(&envelope.ciphertext)
        .map_err(|_| KeyringError::EnvelopeInvalid)?;
    if nonce_bytes.len() != 12 || tag_bytes.len() != 16 {
        return Err(KeyringError::EnvelopeInvalid);
    }
    let mut combined = Vec::with_capacity(ciphertext_bytes.len() + 16);
    combined.extend_from_slice(&ciphertext_bytes);
    combined.extend_from_slice(&tag_bytes);
    let cipher = Aes256Gcm::new_from_slice(material).map_err(|_| KeyringError::EnvelopeInvalid)?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &combined,
                aad,
            },
        )
        .map_err(|_| KeyringError::EnvelopeInvalid)?;
    String::from_utf8(plaintext).map_err(|_| KeyringError::EnvelopeInvalid)
}

pub fn workspace_credential_aad(
    workspace_id: &str,
    capability: &str,
    generation: i64,
    key_id: &str,
) -> Result<Vec<u8>, KeyringError> {
    serde_json::to_vec(&(1u8, workspace_id, capability, generation, key_id))
        .map_err(|_| KeyringError::EnvelopeInvalid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_encrypt_decrypt_with_aad() -> Result<(), Box<dyn std::error::Error>> {
        let mut env = HashMap::new();
        env.insert("WORKSPACE_RUNTIME_KEY_ID".to_owned(), "k1".to_owned());
        env.insert(
            "WORKSPACE_RUNTIME_KEY".to_owned(),
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
        );
        let keyring = parse_keyring(&env, "WORKSPACE_RUNTIME")?;
        let aad =
            workspace_credential_aad("00000000-0000-4000-8000-000000000001", "runtime", 1, "k1")?;
        let envelope =
            encrypt_versioned("postgresql://u:p@127.0.0.1:5432/db", &keyring.current, &aad)?;
        let decrypted = decrypt_versioned(&envelope, &keyring, &aad)?;
        assert_eq!(decrypted, "postgresql://u:p@127.0.0.1:5432/db");
        Ok(())
    }
}
