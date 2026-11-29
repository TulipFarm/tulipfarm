use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

use chrono::{DateTime, NaiveDate};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::error::{Result, TableError};

pub const MAX_FIELDS: usize = 64;
pub const MAX_UNIQUE_KEYS: usize = 64;

/// Cardinality for relationship fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelationshipCardinality {
    One,
    Many,
}

/// Reverse relationship metadata stored on the target table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipReverse {
    pub field_id: String,
    pub label: String,
}

/// Option for `single-select` and `multi-select` fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub retired: bool,
}

/// All 10 supported TulipFarm table field kinds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum FieldSpec {
    Text {
        #[serde(default)]
        multiline: bool,
        #[serde(default, rename = "maxLength")]
        max_length: Option<usize>,
    },
    Numeric {
        #[serde(default)]
        precision: Option<u32>,
        #[serde(default)]
        scale: Option<u32>,
    },
    Boolean {},
    Date {},
    Timestamp {},
    SingleSelect {
        options: Vec<SelectOption>,
    },
    MultiSelect {
        options: Vec<SelectOption>,
    },
    Relationship {
        #[serde(rename = "targetTableId")]
        target_table_id: String,
        cardinality: RelationshipCardinality,
        #[serde(default, rename = "inverseCardinality")]
        inverse_cardinality: Option<RelationshipCardinality>,
        #[serde(default)]
        reverse: Option<RelationshipReverse>,
    },
    File {
        #[serde(default)]
        multiple: bool,
        #[serde(default)]
        cardinality: Option<RelationshipCardinality>,
    },
    Actor {
        #[serde(default)]
        multiple: bool,
    },
}

/// A single column/field in a `TableDefinition`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDefinition {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub required: bool,
    #[serde(flatten)]
    pub spec: FieldSpec,
}

/// Unique key constraint over one or more fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniqueKey {
    pub id: String,
    pub field_ids: Vec<String>,
}

/// Complete table schema definition (formatVersion 2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDefinition {
    pub format_version: u32,
    pub id: String,
    #[serde(default)]
    pub owning_team_id: Option<String>,
    pub label: String,
    pub fields: Vec<FieldDefinition>,
    #[serde(default)]
    pub unique_keys: Vec<UniqueKey>,
}

/// Normalized map of field ID -> JSON value representing a single table record.
pub type TableValues = BTreeMap<String, Value>;

fn field_id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z][a-z0-9_]{0,63}$").expect("valid field id regex"))
}

fn decimal_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^-?(?:0|[1-9]\d*)(?:\.\d+)?$").expect("valid decimal regex"))
}

/// Normalizes a decimal string by removing redundant trailing fractional zeros and `-0`.
pub fn trim_decimal(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if !decimal_regex().is_match(trimmed) {
        return Err(TableError::InvalidRecordValue {
            field: String::new(),
            message: format!("invalid decimal value '{raw}'"),
        });
    }
    let normalized = if let Some((int_part, frac_part)) = trimmed.split_once('.') {
        let stripped = frac_part.trim_end_matches('0');
        if stripped.is_empty() {
            int_part.to_owned()
        } else {
            format!("{int_part}.{stripped}")
        }
    } else {
        trimmed.to_owned()
    };
    if normalized == "-0" {
        Ok("0".to_owned())
    } else {
        Ok(normalized)
    }
}

/// Validates a `TableDefinition` against structural invariants.
pub fn validate_definition(def: &TableDefinition) -> Result<()> {
    if def.format_version != 2 {
        return Err(TableError::InvalidDefinition(format!(
            "unsupported formatVersion {}",
            def.format_version
        )));
    }
    if Uuid::parse_str(&def.id).is_err() {
        return Err(TableError::InvalidDefinition(format!(
            "invalid table id '{}'",
            def.id
        )));
    }
    if def.label.trim().is_empty() {
        return Err(TableError::InvalidDefinition(
            "table label must not be empty".to_owned(),
        ));
    }
    if def.fields.len() > MAX_FIELDS {
        return Err(TableError::InvalidDefinition(format!(
            "table has {} fields (max {MAX_FIELDS})",
            def.fields.len()
        )));
    }
    if def.unique_keys.len() > MAX_UNIQUE_KEYS {
        return Err(TableError::InvalidDefinition(format!(
            "table has {} unique keys (max {MAX_UNIQUE_KEYS})",
            def.unique_keys.len()
        )));
    }

    let mut seen_fields = HashSet::new();
    for field in &def.fields {
        if !field_id_regex().is_match(&field.id) {
            return Err(TableError::InvalidDefinition(format!(
                "invalid field id '{}'",
                field.id
            )));
        }
        if !seen_fields.insert(field.id.as_str()) {
            return Err(TableError::InvalidDefinition(format!(
                "duplicate field id '{}'",
                field.id
            )));
        }
        if field.label.trim().is_empty() {
            return Err(TableError::InvalidDefinition(format!(
                "field '{}' label must not be empty",
                field.id
            )));
        }
        match &field.spec {
            FieldSpec::SingleSelect { options } | FieldSpec::MultiSelect { options } => {
                let mut seen_opts = HashSet::new();
                for opt in options {
                    if opt.id.trim().is_empty() || !seen_opts.insert(opt.id.as_str()) {
                        return Err(TableError::InvalidDefinition(format!(
                            "invalid or duplicate option '{}' on field '{}'",
                            opt.id, field.id
                        )));
                    }
                }
            }
            FieldSpec::Relationship {
                target_table_id,
                reverse,
                ..
            } => {
                if Uuid::parse_str(target_table_id).is_err() {
                    return Err(TableError::InvalidDefinition(format!(
                        "invalid relationship targetTableId '{target_table_id}' on field '{}'",
                        field.id
                    )));
                }
                if let Some(rev) = reverse
                    && target_table_id == &def.id
                    && def.fields.iter().any(|f| f.id == rev.field_id)
                {
                    return Err(TableError::InvalidDefinition(format!(
                        "self-relationship reverse field '{}' collides with existing field",
                        rev.field_id
                    )));
                }
            }
            _ => {}
        }
    }

    let mut seen_keys = HashSet::new();
    for key in &def.unique_keys {
        if !seen_keys.insert(key.id.as_str()) {
            return Err(TableError::InvalidDefinition(format!(
                "duplicate unique key id '{}'",
                key.id
            )));
        }
        if key.field_ids.is_empty() {
            return Err(TableError::InvalidDefinition(format!(
                "unique key '{}' must reference at least one field",
                key.id
            )));
        }
        for fid in &key.field_ids {
            if !seen_fields.contains(fid.as_str()) {
                return Err(TableError::InvalidDefinition(format!(
                    "unique key '{}' references unknown field '{fid}'",
                    key.id
                )));
            }
        }
    }

    Ok(())
}

/// Validates and normalizes a single field value against `field`.
pub fn validate_value(field: &FieldDefinition, raw: &Value) -> Result<Value> {
    if raw.is_null() {
        if field.required {
            return Err(TableError::InvalidRecordValue {
                field: field.id.clone(),
                message: "required field cannot be null".to_owned(),
            });
        }
        return Ok(Value::Null);
    }

    match &field.spec {
        FieldSpec::Text { max_length, .. } => {
            let s = raw.as_str().ok_or_else(|| TableError::InvalidRecordValue {
                field: field.id.clone(),
                message: "expected string".to_owned(),
            })?;
            if let Some(max) = max_length
                && s.chars().count() > *max
            {
                return Err(TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: format!("text exceeds max length {max}"),
                });
            }
            Ok(Value::String(s.to_owned()))
        }
        FieldSpec::Numeric { .. } => {
            let as_str = match raw {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => {
                    return Err(TableError::InvalidRecordValue {
                        field: field.id.clone(),
                        message: "expected numeric string or number".to_owned(),
                    });
                }
            };
            let normalized = trim_decimal(&as_str).map_err(|_| TableError::InvalidRecordValue {
                field: field.id.clone(),
                message: format!("invalid decimal '{as_str}'"),
            })?;
            Ok(Value::String(normalized))
        }
        FieldSpec::Boolean {} => {
            let b = raw
                .as_bool()
                .ok_or_else(|| TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: "expected boolean".to_owned(),
                })?;
            Ok(Value::Bool(b))
        }
        FieldSpec::Date {} => {
            let s = raw.as_str().ok_or_else(|| TableError::InvalidRecordValue {
                field: field.id.clone(),
                message: "expected ISO date string (YYYY-MM-DD)".to_owned(),
            })?;
            if s.len() != 10 || NaiveDate::parse_from_str(s, "%Y-%m-%d").is_err() {
                return Err(TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: format!("invalid ISO date '{s}'"),
                });
            }
            Ok(Value::String(s.to_owned()))
        }
        FieldSpec::Timestamp {} => {
            let s = raw.as_str().ok_or_else(|| TableError::InvalidRecordValue {
                field: field.id.clone(),
                message: "expected RFC 3339 timestamp string".to_owned(),
            })?;
            DateTime::parse_from_rfc3339(s).map_err(|_| TableError::InvalidRecordValue {
                field: field.id.clone(),
                message: format!("invalid RFC 3339 timestamp '{s}'"),
            })?;
            Ok(Value::String(s.to_owned()))
        }
        FieldSpec::SingleSelect { options } => {
            let s = raw.as_str().ok_or_else(|| TableError::InvalidRecordValue {
                field: field.id.clone(),
                message: "expected option id string".to_owned(),
            })?;
            let opt = options.iter().find(|o| o.id == s).ok_or_else(|| {
                TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: format!("unknown select option '{s}'"),
                }
            })?;
            if opt.retired {
                return Err(TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: format!("select option '{s}' is retired"),
                });
            }
            Ok(Value::String(s.to_owned()))
        }
        FieldSpec::MultiSelect { options } => {
            let arr = raw
                .as_array()
                .ok_or_else(|| TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: "expected array of option ids".to_owned(),
                })?;
            let mut seen = HashSet::new();
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .ok_or_else(|| TableError::InvalidRecordValue {
                        field: field.id.clone(),
                        message: "multi-select entries must be strings".to_owned(),
                    })?;
                let opt = options.iter().find(|o| o.id == s).ok_or_else(|| {
                    TableError::InvalidRecordValue {
                        field: field.id.clone(),
                        message: format!("unknown multi-select option '{s}'"),
                    }
                })?;
                if opt.retired {
                    return Err(TableError::InvalidRecordValue {
                        field: field.id.clone(),
                        message: format!("multi-select option '{s}' is retired"),
                    });
                }
                if !seen.insert(s.to_owned()) {
                    return Err(TableError::InvalidRecordValue {
                        field: field.id.clone(),
                        message: format!("duplicate multi-select option '{s}'"),
                    });
                }
                out.push(Value::String(s.to_owned()));
            }
            Ok(Value::Array(out))
        }
        FieldSpec::Relationship { cardinality, .. } => match cardinality {
            RelationshipCardinality::One => {
                let s = raw.as_str().ok_or_else(|| TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: "expected UUID string for to-one relationship".to_owned(),
                })?;
                let parsed = Uuid::parse_str(s).map_err(|_| TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: format!("invalid relationship target UUID '{s}'"),
                })?;
                Ok(Value::String(parsed.hyphenated().to_string()))
            }
            RelationshipCardinality::Many => {
                let arr = raw
                    .as_array()
                    .ok_or_else(|| TableError::InvalidRecordValue {
                        field: field.id.clone(),
                        message: "expected array of UUID strings for to-many relationship"
                            .to_owned(),
                    })?;
                let mut seen = HashSet::new();
                let mut out = Vec::with_capacity(arr.len());
                for item in arr {
                    let s = item
                        .as_str()
                        .ok_or_else(|| TableError::InvalidRecordValue {
                            field: field.id.clone(),
                            message: "relationship target must be UUID string".to_owned(),
                        })?;
                    let parsed =
                        Uuid::parse_str(s).map_err(|_| TableError::InvalidRecordValue {
                            field: field.id.clone(),
                            message: format!("invalid relationship target UUID '{s}'"),
                        })?;
                    let norm = parsed.hyphenated().to_string();
                    if !seen.insert(norm.clone()) {
                        return Err(TableError::InvalidRecordValue {
                            field: field.id.clone(),
                            message: format!("duplicate relationship target '{norm}'"),
                        });
                    }
                    out.push(Value::String(norm));
                }
                Ok(Value::Array(out))
            }
        },
        FieldSpec::File { multiple, .. } | FieldSpec::Actor { multiple } => {
            if *multiple {
                let arr = raw
                    .as_array()
                    .ok_or_else(|| TableError::InvalidRecordValue {
                        field: field.id.clone(),
                        message: "expected array of UUID strings".to_owned(),
                    })?;
                let mut seen = HashSet::new();
                let mut out = Vec::with_capacity(arr.len());
                for item in arr {
                    let s = item
                        .as_str()
                        .ok_or_else(|| TableError::InvalidRecordValue {
                            field: field.id.clone(),
                            message: "entry must be UUID string".to_owned(),
                        })?;
                    let parsed =
                        Uuid::parse_str(s).map_err(|_| TableError::InvalidRecordValue {
                            field: field.id.clone(),
                            message: format!("invalid UUID '{s}'"),
                        })?;
                    let norm = parsed.hyphenated().to_string();
                    if !seen.insert(norm.clone()) {
                        return Err(TableError::InvalidRecordValue {
                            field: field.id.clone(),
                            message: format!("duplicate UUID '{norm}'"),
                        });
                    }
                    out.push(Value::String(norm));
                }
                Ok(Value::Array(out))
            } else {
                let s = raw.as_str().ok_or_else(|| TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: "expected UUID string".to_owned(),
                })?;
                let parsed = Uuid::parse_str(s).map_err(|_| TableError::InvalidRecordValue {
                    field: field.id.clone(),
                    message: format!("invalid UUID '{s}'"),
                })?;
                Ok(Value::String(parsed.hyphenated().to_string()))
            }
        }
    }
}

/// Validates and normalizes an entire record object against `definition`.
///
/// Rejects unknown fields and enforces all field types, required constraints, retired options,
/// and uniqueness inside multi-valued fields.
pub fn validate_record(definition: &TableDefinition, raw: &Value) -> Result<TableValues> {
    let obj = raw
        .as_object()
        .ok_or_else(|| TableError::InvalidRecordValue {
            field: String::new(),
            message: "record must be a JSON object".to_owned(),
        })?;

    let known: HashSet<&str> = definition.fields.iter().map(|f| f.id.as_str()).collect();
    for key in obj.keys() {
        if !known.contains(key.as_str()) {
            return Err(TableError::InvalidRecordValue {
                field: key.clone(),
                message: "unknown field".to_owned(),
            });
        }
    }

    let mut normalized = TableValues::new();
    for field in &definition.fields {
        let val = obj.get(&field.id).unwrap_or(&Value::Null);
        let validated = validate_value(field, val)?;
        normalized.insert(field.id.clone(), validated);
    }
    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_definition() -> TableDefinition {
        TableDefinition {
            format_version: 2,
            id: "11111111-1111-4111-8111-111111111111".to_owned(),
            owning_team_id: Some("22222222-2222-4222-8222-222222222222".to_owned()),
            label: "Deals".to_owned(),
            fields: vec![
                FieldDefinition {
                    id: "title".to_owned(),
                    label: "Title".to_owned(),
                    required: true,
                    spec: FieldSpec::Text {
                        multiline: false,
                        max_length: Some(120),
                    },
                },
                FieldDefinition {
                    id: "amount".to_owned(),
                    label: "Amount".to_owned(),
                    required: false,
                    spec: FieldSpec::Numeric {
                        precision: None,
                        scale: Some(2),
                    },
                },
                FieldDefinition {
                    id: "stage".to_owned(),
                    label: "Stage".to_owned(),
                    required: false,
                    spec: FieldSpec::SingleSelect {
                        options: vec![
                            SelectOption {
                                id: "open".to_owned(),
                                label: "Open".to_owned(),
                                retired: false,
                            },
                            SelectOption {
                                id: "legacy".to_owned(),
                                label: "Legacy".to_owned(),
                                retired: true,
                            },
                        ],
                    },
                },
                FieldDefinition {
                    id: "close_date".to_owned(),
                    label: "Close Date".to_owned(),
                    required: false,
                    spec: FieldSpec::Date {},
                },
                FieldDefinition {
                    id: "owners".to_owned(),
                    label: "Owners".to_owned(),
                    required: false,
                    spec: FieldSpec::Actor { multiple: true },
                },
            ],
            unique_keys: vec![],
        }
    }

    #[test]
    fn validate_record_normalizes_decimals_and_checks_constraints() {
        let def = sample_definition();
        assert!(validate_definition(&def).is_ok());

        let record = validate_record(
            &def,
            &json!({
                "title": "Acme Corp",
                "amount": "1250.500",
                "stage": "open",
                "close_date": "2026-06-30",
                "owners": ["33333333-3333-4333-8333-333333333333"]
            }),
        )
        .expect("valid record");
        assert_eq!(record.get("amount"), Some(&json!("1250.5")));

        // Retired option rejected
        assert!(validate_record(&def, &json!({ "title": "X", "stage": "legacy" })).is_err());
        // Unknown field rejected
        assert!(validate_record(&def, &json!({ "title": "X", "extra": 1 })).is_err());
        // Missing required field rejected
        assert!(validate_record(&def, &json!({ "amount": "10" })).is_err());
        // Duplicate actor UUID rejected
        assert!(
            validate_record(
                &def,
                &json!({
                    "title": "X",
                    "owners": [
                        "33333333-3333-4333-8333-333333333333",
                        "33333333-3333-4333-8333-333333333333"
                    ]
                })
            )
            .is_err()
        );
    }

    #[test]
    fn trim_decimal_handles_zero_and_trailing_zeros() {
        assert_eq!(trim_decimal("-0.000").unwrap(), "0");
        assert_eq!(trim_decimal("42.00").unwrap(), "42");
        assert_eq!(trim_decimal("42.10").unwrap(), "42.1");
        assert!(trim_decimal("NaN").is_err());
    }
}
