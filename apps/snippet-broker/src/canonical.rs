//! Deterministic canonical JSON serialization matching `packages/workflow-snippets/src/canonical.ts`.

#![forbid(unsafe_code)]

use serde_json::Value;

/// Serializes any JSON value with object keys sorted lexicographically (UTF-16 / code-unit order
/// matches JS `Array.prototype.sort()` for BMP/ASCII keys, preserving array order and JSON scalars).
pub fn canonical(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (idx, key) in keys.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(
                    &serde_json::to_string(key).expect("string serialization cannot fail"),
                );
                out.push(':');
                write_canonical(&map[*key], out);
            }
            out.push('}');
        }
        other => {
            out.push_str(&serde_json::to_string(other).expect("scalar serialization cannot fail"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn command_identity_sorts_nested_object_keys_and_preserves_arrays_and_scalars() {
        let a = json!({ "z": [3, { "b": false, "a": null }], "a": "é\n" });
        let b = json!({ "a": "é\n", "z": [3, { "a": null, "b": false }] });
        let expected = r#"{"a":"é\n","z":[3,{"a":null,"b":false}]}"#;
        assert_eq!(canonical(&a), expected);
        assert_eq!(canonical(&b), expected);
        assert_eq!(canonical(&json!([2, 1])), "[2,1]");
    }
}
