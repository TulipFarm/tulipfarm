use std::collections::{HashMap, HashSet};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::LazyLock;
use uuid::Uuid;

use crate::error::TableError;

static DECIMAL_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^-?(0|[1-9]\d*)(\.\d+)?$").ok());
static DATE_RE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").ok());
static TIMESTAMP_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$").ok());

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDefinition {
    pub format_version: u8,
    pub id: Uuid,
    pub owning_team_id: Uuid,
    pub label: String,
    pub fields: Vec<TableField>,
    pub unique_keys: Vec<UniqueKey>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniqueKey {
    pub id: Uuid,
    pub field_ids: Vec<Uuid>,
    pub nulls: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectOption {
    pub id: Uuid,
    pub label: String,
    #[serde(default)]
    pub retired: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReverseRelationship {
    pub field_id: Uuid,
    pub label: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum TableField {
    Text {
        id: Uuid,
        label: String,
        required: bool,
        #[serde(rename = "maxLength")]
        max_length: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        markdown: Option<bool>,
    },
    Numeric {
        id: Uuid,
        label: String,
        required: bool,
        precision: usize,
        scale: usize,
    },
    Boolean {
        id: Uuid,
        label: String,
        required: bool,
    },
    Date {
        id: Uuid,
        label: String,
        required: bool,
    },
    Timestamp {
        id: Uuid,
        label: String,
        required: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timezone: Option<String>,
    },
    SingleSelect {
        id: Uuid,
        label: String,
        required: bool,
        options: Vec<SelectOption>,
    },
    MultiSelect {
        id: Uuid,
        label: String,
        required: bool,
        options: Vec<SelectOption>,
    },
    Relationship {
        id: Uuid,
        label: String,
        required: bool,
        #[serde(rename = "targetTableId")]
        target_table_id: Uuid,
        cardinality: String,
        #[serde(rename = "inverseCardinality")]
        inverse_cardinality: String,
        reverse: Option<ReverseRelationship>,
        #[serde(rename = "onDelete")]
        on_delete: String,
    },
    File {
        id: Uuid,
        label: String,
        required: bool,
        cardinality: String,
        access: String,
    },
    Actor {
        id: Uuid,
        label: String,
        required: bool,
        assignee: bool,
    },
}

impl TableField {
    pub fn id(&self) -> Uuid {
        match self {
            Self::Text { id, .. }
            | Self::Numeric { id, .. }
            | Self::Boolean { id, .. }
            | Self::Date { id, .. }
            | Self::Timestamp { id, .. }
            | Self::SingleSelect { id, .. }
            | Self::MultiSelect { id, .. }
            | Self::Relationship { id, .. }
            | Self::File { id, .. }
            | Self::Actor { id, .. } => *id,
        }
    }

    pub fn required(&self) -> bool {
        match self {
            Self::Text { required, .. }
            | Self::Numeric { required, .. }
            | Self::Boolean { required, .. }
            | Self::Date { required, .. }
            | Self::Timestamp { required, .. }
            | Self::SingleSelect { required, .. }
            | Self::MultiSelect { required, .. }
            | Self::Relationship { required, .. }
            | Self::File { required, .. }
            | Self::Actor { required, .. } => *required,
        }
    }

    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::Text { .. } => "text",
            Self::Numeric { .. } => "numeric",
            Self::Boolean { .. } => "boolean",
            Self::Date { .. } => "date",
            Self::Timestamp { .. } => "timestamp",
            Self::SingleSelect { .. } => "single-select",
            Self::MultiSelect { .. } => "multi-select",
            Self::Relationship { .. } => "relationship",
            Self::File { .. } => "file",
            Self::Actor { .. } => "actor",
        }
    }
}

pub type TableValues = Map<String, Value>;

pub fn is_valid_decimal(s: &str) -> bool {
    DECIMAL_RE.as_ref().is_some_and(|re| re.is_match(s))
}

pub fn is_valid_date(s: &str) -> bool {
    if !DATE_RE.as_ref().is_some_and(|re| re.is_match(s)) {
        return false;
    }
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

pub fn is_valid_timestamp(s: &str) -> bool {
    if !TIMESTAMP_RE.as_ref().is_some_and(|re| re.is_match(s)) {
        return false;
    }
    chrono::DateTime::parse_from_rfc3339(s).is_ok()
}

pub fn validate_value(field: &TableField, input: &Value) -> Result<Value, TableError> {
    if input.is_null() {
        if field.required() {
            return Err(TableError::Invalid(format!(
                "required field {} cannot be null",
                field.id()
            )));
        }
        return Ok(Value::Null);
    }

    let obj = input
        .as_object()
        .ok_or_else(|| TableError::Invalid("table value must be object or null".to_owned()))?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| TableError::Invalid("missing value kind".to_owned()))?;
    if kind != field.kind_str() {
        return Err(TableError::Invalid(
            "value kind does not match field kind".to_owned(),
        ));
    }

    match field {
        TableField::Text { max_length, .. } => {
            let s = obj
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| TableError::Invalid("text value must be string".to_owned()))?;
            if s.encode_utf16().count() > *max_length {
                return Err(TableError::Invalid("text exceeds field length".to_owned()));
            }
            Ok(input.clone())
        }
        TableField::Numeric {
            precision, scale, ..
        } => {
            let s = obj
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| TableError::Invalid("numeric value must be string".to_owned()))?;
            if !is_valid_decimal(s) {
                return Err(TableError::Invalid("invalid decimal".to_owned()));
            }
            let unsigned = s.strip_prefix('-').unwrap_or(s);
            let mut parts = unsigned.split('.');
            let integer = parts.next().unwrap_or("");
            let fraction = parts.next().unwrap_or("");
            let integer_digits = if integer == "0" { 0 } else { integer.len() };
            let extra_nonzero =
                fraction.len() > *scale && fraction[*scale..].chars().any(|c| c != '0');
            if integer_digits > precision.saturating_sub(*scale) || extra_nonzero {
                return Err(TableError::Invalid(
                    "decimal exceeds field precision or scale".to_owned(),
                ));
            }
            if fraction.len() > *scale {
                let whole = s.split('.').next().unwrap_or("");
                let trimmed = if *scale > 0 {
                    format!("{whole}.{}", &fraction[..*scale])
                } else {
                    whole.to_owned()
                };
                return Ok(serde_json::json!({ "kind": "numeric", "value": trimmed }));
            }
            Ok(input.clone())
        }
        TableField::Boolean { .. } => {
            if obj.get("value").and_then(Value::as_bool).is_none() {
                return Err(TableError::Invalid("boolean value must be bool".to_owned()));
            }
            Ok(input.clone())
        }
        TableField::Date { .. } => {
            let s = obj
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| TableError::Invalid("date value must be string".to_owned()))?;
            if !is_valid_date(s) {
                return Err(TableError::Invalid("invalid date".to_owned()));
            }
            Ok(input.clone())
        }
        TableField::Timestamp { .. } => {
            let s = obj
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| TableError::Invalid("timestamp value must be string".to_owned()))?;
            if !is_valid_timestamp(s) {
                return Err(TableError::Invalid("invalid timestamp".to_owned()));
            }
            Ok(input.clone())
        }
        TableField::SingleSelect { options, .. } => {
            let opt_id = obj
                .get("optionId")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| TableError::Invalid("invalid optionId".to_owned()))?;
            if !options.iter().any(|o| o.id == opt_id && !o.retired) {
                return Err(TableError::Invalid("unknown or retired option".to_owned()));
            }
            Ok(input.clone())
        }
        TableField::MultiSelect {
            options, required, ..
        } => {
            let arr = obj
                .get("optionIds")
                .and_then(Value::as_array)
                .ok_or_else(|| TableError::Invalid("optionIds must be array".to_owned()))?;
            if arr.len() > 256 {
                return Err(TableError::Invalid("too many optionIds".to_owned()));
            }
            let mut seen = HashSet::new();
            for item in arr {
                let opt_id = item
                    .as_str()
                    .and_then(|s| Uuid::parse_str(s).ok())
                    .ok_or_else(|| TableError::Invalid("invalid optionId".to_owned()))?;
                if !seen.insert(opt_id) {
                    return Err(TableError::Invalid("duplicate optionId".to_owned()));
                }
                if !options.iter().any(|o| o.id == opt_id && !o.retired) {
                    return Err(TableError::Invalid("unknown or retired option".to_owned()));
                }
            }
            if *required && arr.is_empty() {
                return Err(TableError::Invalid(
                    "required selection cannot be empty".to_owned(),
                ));
            }
            Ok(input.clone())
        }
        TableField::Relationship {
            target_table_id,
            cardinality,
            required,
            ..
        } => {
            let tid = obj
                .get("tableId")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| TableError::Invalid("invalid relationship tableId".to_owned()))?;
            if tid != *target_table_id {
                return Err(TableError::Invalid(
                    "relationship target mismatch".to_owned(),
                ));
            }
            let arr = obj
                .get("recordIds")
                .and_then(Value::as_array)
                .ok_or_else(|| TableError::Invalid("recordIds must be array".to_owned()))?;
            validate_id_list(arr, cardinality, *required)?;
            Ok(input.clone())
        }
        TableField::File {
            cardinality,
            required,
            ..
        } => {
            let arr = obj
                .get("fileIds")
                .and_then(Value::as_array)
                .ok_or_else(|| TableError::Invalid("fileIds must be array".to_owned()))?;
            validate_id_list(arr, cardinality, *required)?;
            Ok(input.clone())
        }
        TableField::Actor { .. } => {
            let actor = obj
                .get("actor")
                .and_then(Value::as_object)
                .ok_or_else(|| TableError::Invalid("actor must be object".to_owned()))?;
            let ty = actor.get("type").and_then(Value::as_str).unwrap_or("");
            if ty != "member" && ty != "agent" {
                return Err(TableError::Invalid("invalid actor type".to_owned()));
            }
            actor
                .get("id")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| TableError::Invalid("invalid actor id".to_owned()))?;
            Ok(input.clone())
        }
    }
}

fn validate_id_list(arr: &[Value], cardinality: &str, required: bool) -> Result<(), TableError> {
    if arr.len() > 256 {
        return Err(TableError::Invalid("too many ids".to_owned()));
    }
    let mut seen = HashSet::new();
    for item in arr {
        let id = item
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or_else(|| TableError::Invalid("invalid uuid in list".to_owned()))?;
        if !seen.insert(id) {
            return Err(TableError::Invalid("duplicate uuid in list".to_owned()));
        }
    }
    if cardinality == "one" && arr.len() != 1 {
        return Err(TableError::Invalid(
            "single reference requires exactly one identity or null".to_owned(),
        ));
    }
    if required && arr.is_empty() {
        return Err(TableError::Invalid(
            "required reference cannot be empty".to_owned(),
        ));
    }
    Ok(())
}

pub fn validate_record(
    definition: &TableDefinition,
    input: &TableValues,
) -> Result<TableValues, TableError> {
    if input.len() > 64 {
        return Err(TableError::Invalid("at most 64 input fields".to_owned()));
    }
    let fields: HashMap<String, &TableField> = definition
        .fields
        .iter()
        .map(|f| (f.id().hyphenated().to_string(), f))
        .collect();
    let mut result = TableValues::new();
    for (id, value) in input {
        let normalized = id.to_ascii_lowercase();
        let field = fields
            .get(&normalized)
            .ok_or_else(|| TableError::Invalid(format!("unknown field identity {id}")))?;
        result.insert(normalized, validate_value(field, value)?);
    }
    for field in &definition.fields {
        let key = field.id().hyphenated().to_string();
        if !result.contains_key(&key) {
            result.insert(key, validate_value(field, &Value::Null)?);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn table_definition_round_trips_all_field_kinds_losslessly() {
        let raw = json!({
            "formatVersion": 2,
            "id": "11111111-1111-4111-8111-111111111111",
            "owningTeamId": "22222222-2222-4222-8222-222222222222",
            "label": "All Field Kinds",
            "fields": [
                {
                    "id": "00000000-0000-4000-8000-000000000001",
                    "kind": "text",
                    "label": "Plain Text",
                    "required": true,
                    "maxLength": 200
                },
                {
                    "id": "00000000-0000-4000-8000-000000000002",
                    "kind": "text",
                    "label": "Markdown Text",
                    "required": false,
                    "maxLength": 5000,
                    "markdown": true
                },
                {
                    "id": "00000000-0000-4000-8000-000000000003",
                    "kind": "text",
                    "label": "Explicit Non-Markdown",
                    "required": false,
                    "maxLength": 100,
                    "markdown": false
                },
                {
                    "id": "00000000-0000-4000-8000-000000000004",
                    "kind": "numeric",
                    "label": "Amount",
                    "required": false,
                    "precision": 12,
                    "scale": 2
                },
                {
                    "id": "00000000-0000-4000-8000-000000000005",
                    "kind": "boolean",
                    "label": "Active",
                    "required": true
                },
                {
                    "id": "00000000-0000-4000-8000-000000000006",
                    "kind": "date",
                    "label": "Start Date",
                    "required": false
                },
                {
                    "id": "00000000-0000-4000-8000-000000000007",
                    "kind": "timestamp",
                    "label": "Created At",
                    "required": true,
                    "timezone": "UTC"
                },
                {
                    "id": "00000000-0000-4000-8000-000000000008",
                    "kind": "single-select",
                    "label": "Status",
                    "required": true,
                    "options": [
                        { "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", "label": "Open", "retired": false },
                        { "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", "label": "Archived", "retired": true }
                    ]
                },
                {
                    "id": "00000000-0000-4000-8000-000000000009",
                    "kind": "multi-select",
                    "label": "Tags",
                    "required": false,
                    "options": [
                        { "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", "label": "Urgent", "retired": false }
                    ]
                },
                {
                    "id": "00000000-0000-4000-8000-000000000010",
                    "kind": "relationship",
                    "label": "Owner Org",
                    "required": false,
                    "targetTableId": "33333333-3333-4333-8333-333333333333",
                    "cardinality": "one",
                    "inverseCardinality": "many",
                    "reverse": {
                        "fieldId": "44444444-4444-4444-8444-444444444444",
                        "label": "Records"
                    },
                    "onDelete": "restrict"
                },
                {
                    "id": "00000000-0000-4000-8000-000000000011",
                    "kind": "relationship",
                    "label": "Related Items",
                    "required": false,
                    "targetTableId": "55555555-5555-4555-8555-555555555555",
                    "cardinality": "many",
                    "inverseCardinality": "many",
                    "reverse": null,
                    "onDelete": "clear"
                },
                {
                    "id": "00000000-0000-4000-8000-000000000012",
                    "kind": "file",
                    "label": "Attachments",
                    "required": false,
                    "cardinality": "many",
                    "access": "private"
                },
                {
                    "id": "00000000-0000-4000-8000-000000000013",
                    "kind": "actor",
                    "label": "Assignee",
                    "required": false,
                    "assignee": true
                }
            ],
            "uniqueKeys": [
                {
                    "id": "66666666-6666-4666-8666-666666666666",
                    "fieldIds": ["00000000-0000-4000-8000-000000000001"],
                    "nulls": "distinct"
                }
            ]
        });

        let parsed: TableDefinition =
            serde_json::from_value(raw.clone()).expect("deserialize TableDefinition");
        let reserialized = serde_json::to_value(&parsed).expect("serialize TableDefinition");
        assert_eq!(reserialized, raw);
    }

    #[test]
    fn legacy_timestamp_without_timezone_still_deserializes() {
        let raw = json!({
            "formatVersion": 2,
            "id": "11111111-1111-4111-8111-111111111111",
            "owningTeamId": "22222222-2222-4222-8222-222222222222",
            "label": "Legacy",
            "fields": [
                {
                    "id": "00000000-0000-4000-8000-000000000007",
                    "kind": "timestamp",
                    "label": "Created At",
                    "required": false
                }
            ],
            "uniqueKeys": []
        });

        let parsed: TableDefinition =
            serde_json::from_value(raw.clone()).expect("deserialize legacy TableDefinition");
        let reserialized = serde_json::to_value(&parsed).expect("serialize legacy TableDefinition");
        assert_eq!(reserialized, raw);
    }
}
