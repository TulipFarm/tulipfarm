use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::definition::{TableDefinition, TableValues, trim_decimal, validate_record};
use crate::error::{Result, TableError};

/// Structural safety bounds matching `packages/tables/src/transforms.ts`.
pub const MAX_TRANSFORM_DEPTH: usize = 16;
pub const MAX_TRANSFORM_EXPRESSIONS: usize = 256;
pub const MAX_TRANSFORM_OUTPUTS: usize = 64;
pub const MAX_TRANSFORM_CASES: usize = 256;
pub const MAX_TRANSFORM_ROWS: usize = 1000;

/// Target type for the `convert` transform op.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConvertTarget {
    Text,
    Numeric,
    Boolean,
    Date,
    Timestamp,
}

/// Case entry for the `map` transform op.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MapCase {
    pub when: Value,
    pub then: TransformExpr,
}

/// All 9 transform expression ops supported in `packages/tables/src/transforms.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum TransformExpr {
    Field {
        field: String,
    },
    Literal {
        value: Value,
    },
    Trim {
        input: Box<TransformExpr>,
    },
    Split {
        input: Box<TransformExpr>,
        delimiter: String,
    },
    Join {
        input: Box<TransformExpr>,
        delimiter: String,
    },
    Default {
        input: Box<TransformExpr>,
        fallback: Box<TransformExpr>,
    },
    Convert {
        input: Box<TransformExpr>,
        to: ConvertTarget,
    },
    Map {
        input: Box<TransformExpr>,
        cases: Vec<MapCase>,
        #[serde(default)]
        otherwise: Option<Box<TransformExpr>>,
    },
    Rows {
        input: Box<TransformExpr>,
        #[serde(default)]
        field: Option<String>,
    },
}

/// Mapping from target field IDs to transform expressions.
pub type TransformPlan = BTreeMap<String, TransformExpr>;

struct EvalState {
    expressions_seen: usize,
}

/// Validates structural limits on a transform plan before evaluation.
pub fn validate_transform_plan(plan: &TransformPlan) -> Result<()> {
    if plan.len() > MAX_TRANSFORM_OUTPUTS {
        return Err(TableError::Transform {
            code: "transform-limit".to_owned(),
            message: format!(
                "transform plan has {} outputs (max {MAX_TRANSFORM_OUTPUTS})",
                plan.len()
            ),
        });
    }
    let mut state = EvalState {
        expressions_seen: 0,
    };
    for expr in plan.values() {
        check_expr_bounds(expr, 1, &mut state)?;
    }
    Ok(())
}

fn check_expr_bounds(expr: &TransformExpr, depth: usize, state: &mut EvalState) -> Result<()> {
    if depth > MAX_TRANSFORM_DEPTH {
        return Err(TableError::Transform {
            code: "transform-depth".to_owned(),
            message: format!("transform depth exceeds max {MAX_TRANSFORM_DEPTH}"),
        });
    }
    state.expressions_seen += 1;
    if state.expressions_seen > MAX_TRANSFORM_EXPRESSIONS {
        return Err(TableError::Transform {
            code: "transform-limit".to_owned(),
            message: format!("transform expression count exceeds max {MAX_TRANSFORM_EXPRESSIONS}"),
        });
    }
    match expr {
        TransformExpr::Field { .. } | TransformExpr::Literal { .. } => Ok(()),
        TransformExpr::Trim { input }
        | TransformExpr::Split { input, .. }
        | TransformExpr::Join { input, .. }
        | TransformExpr::Convert { input, .. }
        | TransformExpr::Rows { input, .. } => check_expr_bounds(input, depth + 1, state),
        TransformExpr::Default { input, fallback } => {
            check_expr_bounds(input, depth + 1, state)?;
            check_expr_bounds(fallback, depth + 1, state)
        }
        TransformExpr::Map {
            input,
            cases,
            otherwise,
        } => {
            if cases.len() > MAX_TRANSFORM_CASES {
                return Err(TableError::Transform {
                    code: "transform-limit".to_owned(),
                    message: format!(
                        "map op has {} cases (max {MAX_TRANSFORM_CASES})",
                        cases.len()
                    ),
                });
            }
            check_expr_bounds(input, depth + 1, state)?;
            for case in cases {
                check_expr_bounds(&case.then, depth + 1, state)?;
            }
            if let Some(other) = otherwise {
                check_expr_bounds(other, depth + 1, state)?;
            }
            Ok(())
        }
    }
}

/// Evaluates a single transform expression against a source row snapshot.
pub fn evaluate_expr(expr: &TransformExpr, source: &TableValues) -> Result<Value> {
    match expr {
        TransformExpr::Field { field } => Ok(source.get(field).cloned().unwrap_or(Value::Null)),
        TransformExpr::Literal { value } => Ok(value.clone()),
        TransformExpr::Trim { input } => match evaluate_expr(input, source)? {
            Value::Null => Ok(Value::Null),
            Value::String(s) => Ok(Value::String(s.trim().to_owned())),
            other => Err(TableError::Transform {
                code: "transform-type".to_owned(),
                message: format!("trim expects string or null, got {other}"),
            }),
        },
        TransformExpr::Split { input, delimiter } => match evaluate_expr(input, source)? {
            Value::Null => Ok(Value::Null),
            Value::String(s) => {
                let parts: Vec<Value> = if s.is_empty() {
                    Vec::new()
                } else {
                    s.split(delimiter.as_str())
                        .map(|p| Value::String(p.to_owned()))
                        .collect()
                };
                Ok(Value::Array(parts))
            }
            other => Err(TableError::Transform {
                code: "transform-type".to_owned(),
                message: format!("split expects string or null, got {other}"),
            }),
        },
        TransformExpr::Join { input, delimiter } => match evaluate_expr(input, source)? {
            Value::Null => Ok(Value::Null),
            Value::Array(items) => {
                let mut parts = Vec::with_capacity(items.len());
                for item in items {
                    match item {
                        Value::String(s) => parts.push(s),
                        Value::Number(n) => parts.push(n.to_string()),
                        Value::Bool(b) => parts.push(b.to_string()),
                        Value::Null => {}
                        other => {
                            return Err(TableError::Transform {
                                code: "transform-type".to_owned(),
                                message: format!("join array item cannot be {other}"),
                            });
                        }
                    }
                }
                Ok(Value::String(parts.join(delimiter)))
            }
            other => Err(TableError::Transform {
                code: "transform-type".to_owned(),
                message: format!("join expects array or null, got {other}"),
            }),
        },
        TransformExpr::Default { input, fallback } => {
            let val = evaluate_expr(input, source)?;
            if val.is_null() {
                evaluate_expr(fallback, source)
            } else {
                Ok(val)
            }
        }
        TransformExpr::Convert { input, to } => {
            let val = evaluate_expr(input, source)?;
            if val.is_null() {
                return Ok(Value::Null);
            }
            convert_value(val, *to)
        }
        TransformExpr::Map {
            input,
            cases,
            otherwise,
        } => {
            let val = evaluate_expr(input, source)?;
            for case in cases {
                if case.when == val {
                    return evaluate_expr(&case.then, source);
                }
            }
            match otherwise {
                Some(other) => evaluate_expr(other, source),
                None => Ok(Value::Null),
            }
        }
        TransformExpr::Rows { input, field } => {
            let val = evaluate_expr(input, source)?;
            match val {
                Value::Null => Ok(Value::Array(Vec::new())),
                Value::Array(items) => {
                    if items.len() > MAX_TRANSFORM_ROWS {
                        return Err(TableError::Transform {
                            code: "transform-rows-limit".to_owned(),
                            message: format!(
                                "rows op produced {} items (max {MAX_TRANSFORM_ROWS})",
                                items.len()
                            ),
                        });
                    }
                    if let Some(f) = field {
                        let projected = items
                            .into_iter()
                            .map(|item| {
                                item.as_object()
                                    .and_then(|o| o.get(f))
                                    .cloned()
                                    .unwrap_or(Value::Null)
                            })
                            .collect();
                        Ok(Value::Array(projected))
                    } else {
                        Ok(Value::Array(items))
                    }
                }
                single => Ok(Value::Array(vec![single])),
            }
        }
    }
}

fn convert_value(val: Value, to: ConvertTarget) -> Result<Value> {
    match to {
        ConvertTarget::Text => match val {
            Value::String(s) => Ok(Value::String(s)),
            Value::Number(n) => Ok(Value::String(n.to_string())),
            Value::Bool(b) => Ok(Value::String(b.to_string())),
            other => Err(TableError::Transform {
                code: "transform-convert".to_owned(),
                message: format!("cannot convert {other} to text"),
            }),
        },
        ConvertTarget::Numeric => {
            let s = match val {
                Value::String(s) => s,
                Value::Number(n) => n.to_string(),
                other => {
                    return Err(TableError::Transform {
                        code: "transform-convert".to_owned(),
                        message: format!("cannot convert {other} to numeric"),
                    });
                }
            };
            let norm = trim_decimal(&s).map_err(|_| TableError::Transform {
                code: "transform-convert".to_owned(),
                message: format!("cannot convert '{s}' to numeric"),
            })?;
            Ok(Value::String(norm))
        }
        ConvertTarget::Boolean => match val {
            Value::Bool(b) => Ok(Value::Bool(b)),
            Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" => Ok(Value::Bool(true)),
                "false" | "0" | "no" => Ok(Value::Bool(false)),
                _ => Err(TableError::Transform {
                    code: "transform-convert".to_owned(),
                    message: format!("cannot convert '{s}' to boolean"),
                }),
            },
            Value::Number(n) if n.as_i64() == Some(1) => Ok(Value::Bool(true)),
            Value::Number(n) if n.as_i64() == Some(0) => Ok(Value::Bool(false)),
            other => Err(TableError::Transform {
                code: "transform-convert".to_owned(),
                message: format!("cannot convert {other} to boolean"),
            }),
        },
        ConvertTarget::Date => match val {
            Value::String(s) => {
                let candidate = s.trim();
                let date_part = candidate.get(0..10).unwrap_or(candidate);
                chrono::NaiveDate::parse_from_str(date_part, "%Y-%m-%d").map_err(|_| {
                    TableError::Transform {
                        code: "transform-convert".to_owned(),
                        message: format!("cannot convert '{s}' to date"),
                    }
                })?;
                Ok(Value::String(date_part.to_owned()))
            }
            other => Err(TableError::Transform {
                code: "transform-convert".to_owned(),
                message: format!("cannot convert {other} to date"),
            }),
        },
        ConvertTarget::Timestamp => match val {
            Value::String(s) => {
                let trimmed = s.trim();
                if chrono::DateTime::parse_from_rfc3339(trimmed).is_ok() {
                    Ok(Value::String(trimmed.to_owned()))
                } else if chrono::NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").is_ok() {
                    Ok(Value::String(format!("{trimmed}T00:00:00.000Z")))
                } else {
                    Err(TableError::Transform {
                        code: "transform-convert".to_owned(),
                        message: format!("cannot convert '{s}' to timestamp"),
                    })
                }
            }
            other => Err(TableError::Transform {
                code: "transform-convert".to_owned(),
                message: format!("cannot convert {other} to timestamp"),
            }),
        },
    }
}

/// Evaluates `plan` against an immutable `source` row snapshot and validates the output
/// against `target_definition`. Fields not present in `plan` are carried over from `source`
/// when they exist in `target_definition`.
pub fn evaluate_transforms(
    target_definition: &TableDefinition,
    plan: &TransformPlan,
    source: &TableValues,
) -> Result<TableValues> {
    validate_transform_plan(plan)?;

    let mut candidate = Map::new();
    for field in &target_definition.fields {
        let value = if let Some(expr) = plan.get(&field.id) {
            evaluate_expr(expr, source)?
        } else {
            source.get(&field.id).cloned().unwrap_or(Value::Null)
        };
        candidate.insert(field.id.clone(), value);
    }

    validate_record(target_definition, &Value::Object(candidate))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::definition::{FieldDefinition, FieldSpec, SelectOption};
    use serde_json::json;

    fn target_def() -> TableDefinition {
        TableDefinition {
            format_version: 2,
            id: "11111111-1111-4111-8111-111111111111".to_owned(),
            owning_team_id: None,
            label: "Contacts".to_owned(),
            fields: vec![
                FieldDefinition {
                    id: "name".to_owned(),
                    label: "Name".to_owned(),
                    required: true,
                    spec: FieldSpec::Text {
                        multiline: false,
                        max_length: None,
                    },
                },
                FieldDefinition {
                    id: "tags".to_owned(),
                    label: "Tags".to_owned(),
                    required: false,
                    spec: FieldSpec::MultiSelect {
                        options: vec![
                            SelectOption {
                                id: "vip".to_owned(),
                                label: "VIP".to_owned(),
                                retired: false,
                            },
                            SelectOption {
                                id: "lead".to_owned(),
                                label: "Lead".to_owned(),
                                retired: false,
                            },
                        ],
                    },
                },
                FieldDefinition {
                    id: "score".to_owned(),
                    label: "Score".to_owned(),
                    required: false,
                    spec: FieldSpec::Numeric {
                        precision: None,
                        scale: None,
                    },
                },
                FieldDefinition {
                    id: "active".to_owned(),
                    label: "Active".to_owned(),
                    required: false,
                    spec: FieldSpec::Boolean {},
                },
            ],
            unique_keys: vec![],
        }
    }

    #[test]
    fn evaluate_transforms_covers_all_ops_and_validates_output() {
        let mut source = TableValues::new();
        source.insert("raw_name".to_owned(), json!("  Alice  "));
        source.insert("raw_tags".to_owned(), json!("vip,lead"));
        source.insert("raw_score".to_owned(), json!("99.500"));
        source.insert("raw_status".to_owned(), json!("enabled"));

        let mut plan = TransformPlan::new();
        plan.insert(
            "name".to_owned(),
            TransformExpr::Default {
                input: Box::new(TransformExpr::Trim {
                    input: Box::new(TransformExpr::Field {
                        field: "raw_name".to_owned(),
                    }),
                }),
                fallback: Box::new(TransformExpr::Literal {
                    value: json!("Unknown"),
                }),
            },
        );
        plan.insert(
            "tags".to_owned(),
            TransformExpr::Split {
                input: Box::new(TransformExpr::Field {
                    field: "raw_tags".to_owned(),
                }),
                delimiter: ",".to_owned(),
            },
        );
        plan.insert(
            "score".to_owned(),
            TransformExpr::Convert {
                input: Box::new(TransformExpr::Field {
                    field: "raw_score".to_owned(),
                }),
                to: ConvertTarget::Numeric,
            },
        );
        plan.insert(
            "active".to_owned(),
            TransformExpr::Map {
                input: Box::new(TransformExpr::Field {
                    field: "raw_status".to_owned(),
                }),
                cases: vec![MapCase {
                    when: json!("enabled"),
                    then: TransformExpr::Literal { value: json!(true) },
                }],
                otherwise: Some(Box::new(TransformExpr::Literal {
                    value: json!(false),
                })),
            },
        );

        let result = evaluate_transforms(&target_def(), &plan, &source).expect("transform ok");
        assert_eq!(result.get("name"), Some(&json!("Alice")));
        assert_eq!(result.get("tags"), Some(&json!(["vip", "lead"])));
        assert_eq!(result.get("score"), Some(&json!("99.5")));
        assert_eq!(result.get("active"), Some(&json!(true)));
    }

    #[test]
    fn join_and_rows_ops_work() {
        let mut source = TableValues::new();
        source.insert("parts".to_owned(), json!(["a", "b", "c"]));
        source.insert("items".to_owned(), json!([{"k": 1}, {"k": 2}]));

        let joined = evaluate_expr(
            &TransformExpr::Join {
                input: Box::new(TransformExpr::Field {
                    field: "parts".to_owned(),
                }),
                delimiter: "-".to_owned(),
            },
            &source,
        )
        .unwrap();
        assert_eq!(joined, json!("a-b-c"));

        let rows = evaluate_expr(
            &TransformExpr::Rows {
                input: Box::new(TransformExpr::Field {
                    field: "items".to_owned(),
                }),
                field: Some("k".to_owned()),
            },
            &source,
        )
        .unwrap();
        assert_eq!(rows, json!([1, 2]));
    }
}
