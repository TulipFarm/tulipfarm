#![forbid(unsafe_code)]

use std::collections::HashMap;

use tulipfarm_apps::RequestHandleKey;
use tulipfarm_config::isolated_storage_enabled;
use tulipfarm_keyring::{VersionedEnvelope, decrypt_versioned, encrypt_versioned, parse_keyring};
use uuid::Uuid;

#[test]
fn verifies_node_js_request_handle_vector_and_rejects_tampering()
-> Result<(), Box<dyn std::error::Error>> {
    let mut env = HashMap::new();
    env.insert(
        "WORKSPACE_RUNTIME_KEY_ID".to_owned(),
        "gateway-test".to_owned(),
    );
    env.insert("WORKSPACE_RUNTIME_KEY".to_owned(), "11".repeat(32));
    let keyring = parse_keyring(&env, "WORKSPACE_RUNTIME")?;
    let key = RequestHandleKey::from_keyring(&keyring);

    let node_vector = "tfr_IiIiIiIiQiKCIiIiIiIiImtJ0gABAgMEBQYHCAkKCwxeSbGwLHkTDSuz37AZRBL8";
    let expected_app_id = Uuid::parse_str("22222222-2222-4222-8222-222222222222")?;

    let verified = key
        .verify(node_vector)
        .ok_or("Rust failed to verify Node.js v2 request handle vector")?;
    assert_eq!(verified.app_id, expected_app_id);
    assert_eq!(verified.minted_at, 1_800_000_000);
    assert_eq!(verified.handle, node_vector);

    for position in 4..node_vector.len() {
        let mut tampered = node_vector.as_bytes().to_vec();
        tampered[position] = if tampered[position] == b'A' {
            b'B'
        } else {
            b'A'
        };
        assert!(key.verify(std::str::from_utf8(&tampered)?).is_none());
    }

    let signed = key.sign(expected_app_id);
    assert_eq!(signed.len(), 68);
    assert!(signed.starts_with("tfr_"));
    let roundtrip = key
        .verify(&signed)
        .ok_or("Rust failed to verify its own signed handle")?;
    assert_eq!(roundtrip.app_id, expected_app_id);

    let mut other_env = HashMap::new();
    other_env.insert(
        "WORKSPACE_RUNTIME_KEY_ID".to_owned(),
        "gateway-test-2".to_owned(),
    );
    other_env.insert("WORKSPACE_RUNTIME_KEY".to_owned(), "22".repeat(32));
    let other_key =
        RequestHandleKey::from_keyring(&parse_keyring(&other_env, "WORKSPACE_RUNTIME")?);
    assert!(other_key.verify(node_vector).is_none());

    let mut rotated_env = other_env;
    rotated_env.insert(
        "WORKSPACE_RUNTIME_PREVIOUS_KEYS".to_owned(),
        format!(r#"{{"gateway-test":"{}"}}"#, "11".repeat(32)),
    );
    let rotated_key =
        RequestHandleKey::from_keyring(&parse_keyring(&rotated_env, "WORKSPACE_RUNTIME")?);
    assert!(rotated_key.verify(node_vector).is_some());

    Ok(())
}

#[test]
fn keyring_aes_gcm_roundtrip_and_node_workspace_credential_vector()
-> Result<(), Box<dyn std::error::Error>> {
    let mut env = HashMap::new();
    env.insert("WORKSPACE_RUNTIME_KEY_ID".to_owned(), "k1".to_owned());
    env.insert("WORKSPACE_RUNTIME_KEY".to_owned(), "aa".repeat(32));
    let keyring = parse_keyring(&env, "WORKSPACE_RUNTIME")?;

    let sealed = encrypt_versioned("postgres://secret", &keyring.current, b"workspace:123")?;
    let opened = decrypt_versioned(&sealed, &keyring, b"workspace:123")?;
    assert_eq!(opened, "postgres://secret");
    assert!(decrypt_versioned(&sealed, &keyring, b"workspace:999").is_err());

    let node_envelope: VersionedEnvelope = serde_json::from_str(
        r#"{"version":1,"keyId":"k1","nonce":"ABEiM0RVZneImaq7","ciphertext":"LT12mv7zClDEdM1rxdUQTUiR8UES12tdLYgGwZlygSWFjct0LFls+7IbofRIgXMGDv8=","tag":"AjT/msOC1/cxoaFqzqE9EQ=="}"#,
    )?;
    let aad = serde_json::to_vec(&serde_json::json!([
        1,
        "22222222-2222-4222-8222-222222222222",
        "runtime",
        7,
        "k1"
    ]))?;
    let decrypted = decrypt_versioned(&node_envelope, &keyring, &aad)?;
    assert_eq!(
        decrypted,
        "postgres://ws_user:secret@db.internal:5432/ws_2222"
    );
    assert!(decrypt_versioned(&node_envelope, &keyring, b"wrong-aad").is_err());

    Ok(())
}

#[test]
fn isolated_storage_capability_matches_typescript() -> Result<(), Box<dyn std::error::Error>> {
    let empty = HashMap::new();
    assert!(!isolated_storage_enabled(&empty)?);

    let mut disabled = HashMap::new();
    disabled.insert(
        "WORKSPACE_STORAGE_CAPABILITY".to_owned(),
        "disabled".to_owned(),
    );
    assert!(!isolated_storage_enabled(&disabled)?);

    let mut enabled = HashMap::new();
    enabled.insert(
        "WORKSPACE_STORAGE_CAPABILITY".to_owned(),
        "isolated-v1".to_owned(),
    );
    assert!(isolated_storage_enabled(&enabled)?);

    let mut invalid = HashMap::new();
    invalid.insert(
        "WORKSPACE_STORAGE_CAPABILITY".to_owned(),
        "future-v2".to_owned(),
    );
    assert!(isolated_storage_enabled(&invalid).is_err());
    Ok(())
}
