use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::TableError;

pub fn canonical_json(value: &Value) -> Result<String, TableError> {
    match value {
        Value::Null => Ok("null".to_owned()),
        Value::Bool(b) => Ok(if *b { "true" } else { "false" }.to_owned()),
        Value::Number(n) => Ok(n.to_string()),
        Value::String(s) => Ok(serde_json::to_string(s)?),
        Value::Array(items) => {
            let mut out = String::from("[");
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item)?);
            }
            out.push(']');
            Ok(out)
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| cmp_utf16(a, b));
            let mut out = String::from("{");
            for (idx, (key, entry)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key)?);
                out.push(':');
                out.push_str(&canonical_json(entry)?);
            }
            out.push('}');
            Ok(out)
        }
    }
}

fn cmp_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub fn table_proposal_digest(value: &Value) -> Result<String, TableError> {
    let encoded = canonical_json(value)?;
    Ok(hex::encode(Sha256::digest(encoded.as_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_sorts_keys_recursively() -> Result<(), Box<dyn std::error::Error>> {
        let v = json!({ "b": 1, "a": { "z": true, "m": [3, { "d": null, "c": "x" }] } });
        assert_eq!(
            canonical_json(&v)?,
            r#"{"a":{"m":[3,{"c":"x","d":null}],"z":true},"b":1}"#
        );
        Ok(())
    }

    #[test]
    fn canonical_and_digest_match_typescript_vectors() -> Result<(), Box<dyn std::error::Error>> {
        let sample = json!({
            "z": 1,
            "a": [true, null, { "b": "hi", "a": 0 }],
            "\u{1F600}": "emoji",
            "\u{E000}": "pua",
        });
        assert_eq!(
            canonical_json(&sample)?,
            "{\"a\":[true,null,{\"a\":0,\"b\":\"hi\"}],\"z\":1,\"\u{1F600}\":\"emoji\",\"\u{E000}\":\"pua\"}"
        );
        let manifest = json!({
            "id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            "workspaceId": "11111111-2222-4333-8444-555555555555",
            "plans": [],
        });
        assert_eq!(
            table_proposal_digest(&manifest)?,
            "a7c24896d5f7feec08a680ebd7595ba64ba4e4e47ef5f2326b6ae9dd95a6f974"
        );
        Ok(())
    }
}
