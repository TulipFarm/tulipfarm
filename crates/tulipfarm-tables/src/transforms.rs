use serde_json::{Value, json};

use crate::definition::{
    TableDefinition, TableValues, is_valid_date, is_valid_decimal, is_valid_timestamp,
    validate_record, validate_value,
};

#[derive(Clone, Debug)]
pub enum TransformOutcome {
    Ok(TableValues),
    Err {
        code: &'static str,
        field_id: Option<String>,
    },
}

pub fn evaluate_transforms(
    transforms: &Value,
    source_values: &TableValues,
    target: &TableDefinition,
    record_id: Option<&str>,
) -> TransformOutcome {
    let Some(outputs) = transforms.get("outputs").and_then(Value::as_array) else {
        return TransformOutcome::Err {
            code: "invalid-input",
            field_id: None,
        };
    };

    let mut values = TableValues::new();
    for field in &target.fields {
        let key = field.id().hyphenated().to_string();
        if let Some(v) = source_values.get(&key) {
            values.insert(key, v.clone());
        }
    }

    for output in outputs {
        let Some(field_id) = output.get("fieldId").and_then(Value::as_str) else {
            return TransformOutcome::Err {
                code: "invalid-input",
                field_id: None,
            };
        };
        let normalized = field_id.to_ascii_lowercase();
        if !target
            .fields
            .iter()
            .any(|f| f.id().hyphenated().to_string() == normalized)
        {
            return TransformOutcome::Err {
                code: "invalid-output",
                field_id: Some(normalized),
            };
        }
        let Some(expr) = output.get("expression") else {
            return TransformOutcome::Err {
                code: "invalid-input",
                field_id: Some(normalized),
            };
        };
        match eval_expr(expr, source_values, record_id, 0) {
            Ok(v) => {
                values.insert(normalized, v);
            }
            Err(code) => {
                return TransformOutcome::Err {
                    code,
                    field_id: Some(normalized),
                };
            }
        }
    }

    for field in &target.fields {
        let key = field.id().hyphenated().to_string();
        let candidate = values.get(&key).unwrap_or(&Value::Null);
        if validate_value(field, candidate).is_err() {
            return TransformOutcome::Err {
                code: "invalid-output",
                field_id: Some(key),
            };
        }
    }

    match validate_record(target, &values) {
        Ok(validated) => TransformOutcome::Ok(validated),
        Err(_) => TransformOutcome::Err {
            code: "invalid-output",
            field_id: None,
        },
    }
}

fn eval_expr(
    expr: &Value,
    row: &TableValues,
    record_id: Option<&str>,
    depth: usize,
) -> Result<Value, &'static str> {
    if depth > 16 {
        return Err("invalid-input");
    }
    let op = expr
        .get("op")
        .and_then(Value::as_str)
        .ok_or("invalid-input")?;

    match op {
        "field" => {
            let fid = expr
                .get("fieldId")
                .and_then(Value::as_str)
                .ok_or("invalid-input")?
                .to_ascii_lowercase();
            row.get(&fid).cloned().ok_or("missing-field")
        }
        "literal" => Ok(expr.get("value").cloned().unwrap_or(Value::Null)),
        "default" => {
            let input = eval_expr(
                expr.get("input").ok_or("invalid-input")?,
                row,
                record_id,
                depth + 1,
            )?;
            if input.is_null() {
                eval_expr(
                    expr.get("fallback").ok_or("invalid-input")?,
                    row,
                    record_id,
                    depth + 1,
                )
            } else {
                Ok(input)
            }
        }
        "trim" => {
            let input = eval_expr(
                expr.get("input").ok_or("invalid-input")?,
                row,
                record_id,
                depth + 1,
            )?;
            if input.is_null() {
                return Ok(Value::Null);
            }
            let text = expect_text(&input)?;
            Ok(json!({ "kind": "text", "value": text.trim() }))
        }
        "split" => {
            let input = eval_expr(
                expr.get("input").ok_or("invalid-input")?,
                row,
                record_id,
                depth + 1,
            )?;
            if input.is_null() {
                return Ok(Value::Null);
            }
            let text = expect_text(&input)?;
            let sep = expr
                .get("separator")
                .and_then(Value::as_str)
                .ok_or("invalid-input")?;
            let index = expr
                .get("index")
                .and_then(Value::as_u64)
                .ok_or("invalid-input")? as usize;
            let missing = expr
                .get("missing")
                .and_then(Value::as_str)
                .ok_or("invalid-input")?;
            if let Some(part) = text.splitn(index + 2, sep).nth(index) {
                Ok(json!({ "kind": "text", "value": part }))
            } else if missing == "null" {
                Ok(Value::Null)
            } else {
                Err("split-index")
            }
        }
        "join" => {
            let inputs = expr
                .get("inputs")
                .and_then(Value::as_array)
                .ok_or("invalid-input")?;
            let sep = expr
                .get("separator")
                .and_then(Value::as_str)
                .ok_or("invalid-input")?;
            let mut parts = Vec::with_capacity(inputs.len());
            let mut any_null = false;
            for item in inputs {
                let val = eval_expr(item, row, record_id, depth + 1)?;
                if val.is_null() {
                    any_null = true;
                } else {
                    parts.push(expect_text(&val)?.to_owned());
                }
            }
            if any_null {
                Ok(Value::Null)
            } else {
                Ok(json!({ "kind": "text", "value": parts.join(sep) }))
            }
        }
        "map" => {
            let input = eval_expr(
                expr.get("input").ok_or("invalid-input")?,
                row,
                record_id,
                depth + 1,
            )?;
            let key = value_key(&input);
            let cases = expr
                .get("cases")
                .and_then(Value::as_array)
                .ok_or("invalid-input")?;
            for entry in cases {
                if let Some(from) = entry.get("from")
                    && value_key(from) == key
                {
                    return Ok(entry.get("to").cloned().unwrap_or(Value::Null));
                }
            }
            match expr.get("unmatched").and_then(Value::as_str) {
                Some("null") => Ok(Value::Null),
                Some("preserve") => Ok(input),
                _ => Err("unmapped-value"),
            }
        }
        "rows" => {
            let cases = expr
                .get("cases")
                .and_then(Value::as_array)
                .ok_or("invalid-input")?;
            if let Some(rid) = record_id {
                for entry in cases {
                    if entry.get("recordId").and_then(Value::as_str) == Some(rid) {
                        return Ok(entry.get("to").cloned().unwrap_or(Value::Null));
                    }
                }
            }
            eval_expr(
                expr.get("input").ok_or("invalid-input")?,
                row,
                record_id,
                depth + 1,
            )
        }
        "convert" => {
            let input = eval_expr(
                expr.get("input").ok_or("invalid-input")?,
                row,
                record_id,
                depth + 1,
            )?;
            if input.is_null() {
                return Ok(Value::Null);
            }
            let to = expr
                .get("to")
                .and_then(Value::as_str)
                .ok_or("invalid-input")?;
            let on_error = expr
                .get("onError")
                .and_then(Value::as_str)
                .ok_or("invalid-input")?;
            match convert_value(&input, to) {
                Ok(v) => Ok(v),
                Err(_) if on_error == "null" => Ok(Value::Null),
                Err(code) => Err(code),
            }
        }
        _ => Err("invalid-input"),
    }
}

fn expect_text(value: &Value) -> Result<&str, &'static str> {
    if value.get("kind").and_then(Value::as_str) != Some("text") {
        return Err("type-mismatch");
    }
    value
        .get("value")
        .and_then(Value::as_str)
        .ok_or("type-mismatch")
}

pub fn decimal_key(value: &str) -> String {
    let trimmed = if value.contains('.') {
        value.trim_end_matches('0').trim_end_matches('.')
    } else {
        value
    };
    if trimmed == "-0" {
        "0".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn value_key(value: &Value) -> String {
    if value.is_null() {
        return "null".to_owned();
    }
    let Some(obj) = value.as_object() else {
        return String::new();
    };
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    match kind {
        "numeric" => format!(
            "numeric:{}",
            decimal_key(obj.get("value").and_then(Value::as_str).unwrap_or(""))
        ),
        "text" | "date" | "timestamp" => format!(
            "{kind}:{}",
            obj.get("value").and_then(Value::as_str).unwrap_or("")
        ),
        "boolean" => format!(
            "boolean:{}",
            obj.get("value").and_then(Value::as_bool).unwrap_or(false)
        ),
        "single-select" => format!(
            "single-select:{}",
            obj.get("optionId").and_then(Value::as_str).unwrap_or("")
        ),
        "multi-select" => {
            let mut ids: Vec<&str> = obj
                .get("optionIds")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            ids.sort_unstable();
            format!("multi-select:{}", ids.join(","))
        }
        "relationship" => {
            let tid = obj.get("tableId").and_then(Value::as_str).unwrap_or("");
            let mut ids: Vec<&str> = obj
                .get("recordIds")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            ids.sort_unstable();
            format!("relationship:{tid}:{}", ids.join(","))
        }
        "file" => {
            let mut ids: Vec<&str> = obj
                .get("fileIds")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            ids.sort_unstable();
            format!("file:{}", ids.join(","))
        }
        "actor" => {
            let actor = obj.get("actor").and_then(Value::as_object);
            let ty = actor
                .and_then(|a| a.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let id = actor
                .and_then(|a| a.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            format!("actor:{ty}:{id}")
        }
        _ => String::new(),
    }
}

fn convert_value(value: &Value, to: &str) -> Result<Value, &'static str> {
    let obj = value.as_object().ok_or("conversion-failed")?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or("conversion-failed")?;
    let inner = obj.get("value").ok_or("conversion-failed")?;

    match to {
        "text" => {
            let s = match inner {
                Value::String(s) => s.clone(),
                Value::Bool(b) => b.to_string(),
                _ => return Err("conversion-failed"),
            };
            Ok(json!({ "kind": "text", "value": s }))
        }
        "numeric" => {
            let dec = match kind {
                "text" | "numeric" => inner.as_str().ok_or("conversion-failed")?.to_owned(),
                "boolean" => {
                    if inner.as_bool().ok_or("conversion-failed")? {
                        "1".to_owned()
                    } else {
                        "0".to_owned()
                    }
                }
                _ => return Err("conversion-failed"),
            };
            if !is_valid_decimal(&dec) {
                return Err("conversion-failed");
            }
            Ok(json!({ "kind": "numeric", "value": dec }))
        }
        "boolean" => match kind {
            "boolean" => Ok(value.clone()),
            "text" => match inner.as_str() {
                Some("true") => Ok(json!({ "kind": "boolean", "value": true })),
                Some("false") => Ok(json!({ "kind": "boolean", "value": false })),
                _ => Err("conversion-failed"),
            },
            "numeric" => match decimal_key(inner.as_str().unwrap_or("")).as_str() {
                "1" => Ok(json!({ "kind": "boolean", "value": true })),
                "0" => Ok(json!({ "kind": "boolean", "value": false })),
                _ => Err("conversion-failed"),
            },
            _ => Err("conversion-failed"),
        },
        "date" => {
            if !matches!(kind, "text" | "date" | "timestamp") {
                return Err("conversion-failed");
            }
            let raw = inner.as_str().ok_or("conversion-failed")?;
            let date_str = if kind == "timestamp" && raw.len() >= 10 {
                &raw[..10]
            } else {
                raw
            };
            if !is_valid_date(date_str) {
                return Err("conversion-failed");
            }
            Ok(json!({ "kind": "date", "value": date_str }))
        }
        "timestamp" => {
            if !matches!(kind, "text" | "date" | "timestamp") {
                return Err("conversion-failed");
            }
            let raw = inner.as_str().ok_or("conversion-failed")?;
            let ts = if kind == "date" {
                format!("{raw}T00:00:00.000Z")
            } else {
                raw.to_owned()
            };
            if !is_valid_timestamp(&ts) {
                return Err("conversion-failed");
            }
            Ok(json!({ "kind": "timestamp", "value": ts }))
        }
        _ => Err("conversion-failed"),
    }
}
