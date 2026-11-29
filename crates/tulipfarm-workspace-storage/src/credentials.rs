use std::env;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tulipfarm_keyring::{Keyring, parse_keyring};

use crate::error::{Result, StorageError};

/// Workspace database credential capability.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Capability {
    Runtime,
    Migration,
    Confirmation,
}

impl Capability {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Runtime => "runtime",
            Self::Migration => "migration",
            Self::Confirmation => "confirmation",
        }
    }

    pub const fn env_prefix(self) -> &'static str {
        match self {
            Self::Runtime => "WORKSPACE_RUNTIME",
            Self::Migration => "WORKSPACE_MIGRATION",
            Self::Confirmation => "WORKSPACE_CONFIRMATION",
        }
    }
}

/// Metadata cryptographically bound as AAD to an encrypted workspace DB credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialBinding {
    pub workspace_id: String,
    pub capability: Capability,
    pub generation: i32,
}

/// Keyrings for all three workspace credential capabilities.
#[derive(Debug, Clone)]
pub struct KeyringSet {
    pub runtime: Keyring,
    pub migration: Keyring,
    pub confirmation: Keyring,
}

impl KeyringSet {
    pub fn for_capability(&self, capability: Capability) -> &Keyring {
        match capability {
            Capability::Runtime => &self.runtime,
            Capability::Migration => &self.migration,
            Capability::Confirmation => &self.confirmation,
        }
    }

    /// Loads all three capability keyrings from standard environment variables:
    /// `{PREFIX}_KEY_ID`, `{PREFIX}_KEY`, and optional `{PREFIX}_PREVIOUS_KEYS`.
    pub fn from_env() -> Result<Self> {
        Ok(Self {
            runtime: load_keyring_from_env(Capability::Runtime)?,
            migration: load_keyring_from_env(Capability::Migration)?,
            confirmation: load_keyring_from_env(Capability::Confirmation)?,
        })
    }
}

pub fn load_keyring_from_env(capability: Capability) -> Result<Keyring> {
    let prefix = capability.env_prefix();
    let key_id_var = format!("{prefix}_KEY_ID");
    let key_var = format!("{prefix}_KEY");
    let prev_var = format!("{prefix}_PREVIOUS_KEYS");
    let current_id = env::var(&key_id_var).map_err(|_| {
        StorageError::InvalidInput(format!(
            "missing required environment variable {key_id_var}"
        ))
    })?;
    let current_key = env::var(&key_var).map_err(|_| {
        StorageError::InvalidInput(format!("missing required environment variable {key_var}"))
    })?;
    let previous_keys = env::var(&prev_var).ok();
    Ok(parse_keyring(
        &current_id,
        &current_key,
        previous_keys.as_deref(),
    )?)
}

/// Generates a 32-byte cryptographically random password encoded as base64url without padding.
pub fn generate_password() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Encrypts a workspace database password with AAD `[1, workspaceId, capability, generation, keyId]`.
pub fn encrypt_credential(
    keyring: &Keyring,
    binding: &CredentialBinding,
    password: &str,
) -> Result<String> {
    Ok(tulipfarm_keyring::encrypt_credential(
        keyring,
        password,
        &binding.workspace_id,
        binding.capability.as_str(),
        binding.generation,
    )?)
}

/// Decrypts a workspace database password, verifying the exact AAD binding.
pub fn decrypt_credential(
    keyring: &Keyring,
    binding: &CredentialBinding,
    sealed: &str,
) -> Result<String> {
    Ok(tulipfarm_keyring::decrypt_credential(
        keyring,
        sealed,
        &binding.workspace_id,
        binding.capability.as_str(),
        binding.generation,
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_keyring() -> Keyring {
        let key = hex::encode([7u8; 32]);
        parse_keyring("k1", &key, None).expect("valid keyring")
    }

    #[test]
    fn credential_round_trip_and_aad_rejection() {
        let kr = test_keyring();
        let binding = CredentialBinding {
            workspace_id: "d66cde96-892c-42e8-9307-14801bcce8cd".to_owned(),
            capability: Capability::Runtime,
            generation: 1,
        };
        let password = generate_password();
        assert_eq!(password.len(), 43);

        let sealed = encrypt_credential(&kr, &binding, &password).expect("encrypt");
        let opened = decrypt_credential(&kr, &binding, &sealed).expect("decrypt");
        assert_eq!(opened, password);

        // Wrong workspace_id rejected
        let wrong_ws = CredentialBinding {
            workspace_id: "00000000-0000-4000-8000-000000000000".to_owned(),
            ..binding.clone()
        };
        assert!(decrypt_credential(&kr, &wrong_ws, &sealed).is_err());

        // Wrong capability rejected
        let wrong_cap = CredentialBinding {
            capability: Capability::Migration,
            ..binding.clone()
        };
        assert!(decrypt_credential(&kr, &wrong_cap, &sealed).is_err());

        // Wrong generation rejected
        let wrong_gen = CredentialBinding {
            generation: 2,
            ..binding
        };
        assert!(decrypt_credential(&kr, &wrong_gen, &sealed).is_err());
    }

    #[test]
    fn capability_env_prefixes_match_ts() {
        assert_eq!(Capability::Runtime.env_prefix(), "WORKSPACE_RUNTIME");
        assert_eq!(Capability::Migration.env_prefix(), "WORKSPACE_MIGRATION");
        assert_eq!(
            Capability::Confirmation.env_prefix(),
            "WORKSPACE_CONFIRMATION"
        );
    }
}
