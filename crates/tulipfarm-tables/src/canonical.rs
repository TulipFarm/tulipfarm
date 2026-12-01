use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::{Result, TableError};

pub fn canonical_json(value: &Value) -> Result<String> {
    let mut out = String::new();
    write_canonical(value, &mut out)?;
    Ok(out)
}

pub fn digest_json(value: &Value) -> Result<String> {
    let canonical = canonical_json(value)?;
    let mut hasher = Sha256::new();
    hasher.update(canonical.as_bytes());
    Ok(hex::encode(hasher.finalize()))
}

fn write_canonical(value: &Value, out: &mut String) -> Result<()> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(f) = n.as_f64()
                && !f.is_finite()
            {
                return Err(TableError::InvalidCanonicalJson(
                    "non-finite number".to_owned(),
                ));
            }
            out.push_str(&n.to_string());
        }
        Value::String(s) => {
            out.push_str(&serde_json::to_string(s)?);
        }
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            for (idx, (k, v)) in entries.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k)?);
                out.push(':');
                write_canonical(v, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_json_sorts_nested_keys_deterministically() {
        let a = json!({
            "z": 1,
            "a": { "d": true, "b": [3, { "y": null, "x": "hi" }] }
        });
        let b = json!({
            "a": { "b": [3, { "x": "hi", "y": null }], "d": true },
            "z": 1
        });
        let ca = canonical_json(&a).unwrap();
        let cb = canonical_json(&b).unwrap();
        assert_eq!(ca, cb);
        assert_eq!(ca, r#"{"a":{"b":[3,{"x":"hi","y":null}],"d":true},"z":1}"#);
        assert_eq!(digest_json(&a).unwrap(), digest_json(&b).unwrap());
    }
}
