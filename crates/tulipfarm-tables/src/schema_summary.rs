//! Plain-language schema diff descriptions, matching `packages/tables/src/schema-summary.ts`.

use std::collections::{HashMap, HashSet};

use crate::definition::{
    FieldDefinition, FieldSpec, RelationshipCardinality, SelectOption, TableDefinition,
};

fn kind_name(spec: &FieldSpec) -> &'static str {
    match spec {
        FieldSpec::Text { .. } => "text",
        FieldSpec::Numeric { .. } => "number",
        FieldSpec::Boolean {} => "yes/no",
        FieldSpec::Date {} => "date",
        FieldSpec::Timestamp {} => "timestamp",
        FieldSpec::SingleSelect { .. } => "single select",
        FieldSpec::MultiSelect { .. } => "multi select",
        FieldSpec::Relationship { .. } => "link",
        FieldSpec::File { .. } => "file",
        FieldSpec::Actor { .. } => "person or agent",
    }
}

fn kind_tag(spec: &FieldSpec) -> u8 {
    match spec {
        FieldSpec::Text { .. } => 0,
        FieldSpec::Numeric { .. } => 1,
        FieldSpec::Boolean {} => 2,
        FieldSpec::Date {} => 3,
        FieldSpec::Timestamp {} => 4,
        FieldSpec::SingleSelect { .. } => 5,
        FieldSpec::MultiSelect { .. } => 6,
        FieldSpec::Relationship { .. } => 7,
        FieldSpec::File { .. } => 8,
        FieldSpec::Actor { .. } => 9,
    }
}

fn options(spec: &FieldSpec) -> &[SelectOption] {
    match spec {
        FieldSpec::SingleSelect { options } | FieldSpec::MultiSelect { options } => options,
        _ => &[],
    }
}

fn cardinality_str(c: RelationshipCardinality) -> &'static str {
    match c {
        RelationshipCardinality::One => "one",
        RelationshipCardinality::Many => "many",
    }
}

fn file_is_one(multiple: bool, cardinality: Option<RelationshipCardinality>) -> bool {
    match cardinality {
        Some(RelationshipCardinality::One) => true,
        Some(RelationshipCardinality::Many) => false,
        None => !multiple,
    }
}

fn field_changes(before: &FieldDefinition, after: &FieldDefinition) -> Vec<String> {
    let mut lines = Vec::new();
    let name = &after.label;
    if before.label != after.label {
        lines.push(format!("Renamed {} to {}", before.label, after.label));
    }
    if kind_tag(&before.spec) != kind_tag(&after.spec) {
        lines.push(format!(
            "{name}: {} to {}",
            kind_name(&before.spec),
            kind_name(&after.spec)
        ));
    }
    if before.required != after.required {
        lines.push(format!(
            "{name}: {}",
            if before.required {
                "required to optional"
            } else {
                "optional to required"
            }
        ));
    }
    if let (
        FieldSpec::Text {
            max_length: b_max, ..
        },
        FieldSpec::Text {
            max_length: a_max, ..
        },
    ) = (&before.spec, &after.spec)
        && b_max != a_max
    {
        let b_str = b_max
            .map(|v| v.to_string())
            .unwrap_or_else(|| "undefined".to_string());
        let a_str = a_max
            .map(|v| v.to_string())
            .unwrap_or_else(|| "undefined".to_string());
        lines.push(format!("{name}: maximum length {b_str} to {a_str}"));
    }
    if let (
        FieldSpec::Numeric {
            precision: b_prec,
            scale: b_scale,
        },
        FieldSpec::Numeric {
            precision: a_prec,
            scale: a_scale,
        },
    ) = (&before.spec, &after.spec)
        && (b_prec != a_prec || b_scale != a_scale)
    {
        let fmt_opt = |v: Option<u32>| {
            v.map(|n| n.to_string())
                .unwrap_or_else(|| "undefined".to_string())
        };
        lines.push(format!(
            "{name}: {} digits with {} decimals to {} digits with {} decimals",
            fmt_opt(*b_prec),
            fmt_opt(*b_scale),
            fmt_opt(*a_prec),
            fmt_opt(*a_scale),
        ));
    }

    let previous: HashMap<&str, &SelectOption> = options(&before.spec)
        .iter()
        .map(|o| (o.id.as_str(), o))
        .collect();
    let next_opts = options(&after.spec);
    let next: HashMap<&str, &SelectOption> = next_opts.iter().map(|o| (o.id.as_str(), o)).collect();
    for option in next_opts {
        match previous.get(option.id.as_str()) {
            None => lines.push(format!("{name}: added option {}", option.label)),
            Some(old) => {
                if old.label != option.label {
                    lines.push(format!(
                        "{name}: renamed option {} to {}",
                        old.label, option.label
                    ));
                }
                if old.retired != option.retired {
                    lines.push(format!(
                        "{name}: {} option {}",
                        if option.retired {
                            "retired"
                        } else {
                            "restored"
                        },
                        option.label
                    ));
                }
            }
        }
    }
    for option in options(&before.spec) {
        if !next.contains_key(option.id.as_str()) {
            lines.push(format!("{name}: removed option {}", option.label));
        }
    }

    if let (
        FieldSpec::Relationship {
            target_table_id: b_target,
            cardinality: b_card,
            inverse_cardinality: b_inv,
            reverse: b_rev,
        },
        FieldSpec::Relationship {
            target_table_id: a_target,
            cardinality: a_card,
            inverse_cardinality: a_inv,
            reverse: a_rev,
        },
    ) = (&before.spec, &after.spec)
    {
        if b_target != a_target {
            lines.push(format!("{name}: links to a different table"));
        }
        if b_card != a_card || b_inv != a_inv {
            let b_inv_s = b_inv.map(cardinality_str).unwrap_or("many");
            let a_inv_s = a_inv.map(cardinality_str).unwrap_or("many");
            lines.push(format!(
                "{name}: {}-to-{b_inv_s} to {}-to-{a_inv_s} link",
                cardinality_str(*b_card),
                cardinality_str(*a_card),
            ));
        }
        match (b_rev, a_rev) {
            (None, Some(a)) => lines.push(format!("{name}: added reverse field {}", a.label)),
            (Some(b), None) => lines.push(format!("{name}: removed reverse field {}", b.label)),
            (Some(b), Some(a)) => {
                if b.field_id != a.field_id {
                    lines.push(format!(
                        "{name}: replaced reverse field {} with {}",
                        b.label, a.label
                    ));
                } else if b.label != a.label {
                    lines.push(format!(
                        "{name}: renamed reverse field {} to {}",
                        b.label, a.label
                    ));
                }
            }
            (None, None) => {}
        }
    }

    if let (
        FieldSpec::File {
            multiple: b_mult,
            cardinality: b_card,
        },
        FieldSpec::File {
            multiple: a_mult,
            cardinality: a_card,
        },
    ) = (&before.spec, &after.spec)
    {
        let b_one = file_is_one(*b_mult, *b_card);
        let a_one = file_is_one(*a_mult, *a_card);
        if b_one != a_one {
            lines.push(format!(
                "{name}: {}",
                if b_one {
                    "one file to many files"
                } else {
                    "many files to one file"
                }
            ));
        }
    }

    lines
}

fn key_label(definition: &TableDefinition, field_ids: &[String]) -> String {
    let labels: HashMap<&str, &str> = definition
        .fields
        .iter()
        .map(|f| (f.id.as_str(), f.label.as_str()))
        .collect();
    field_ids
        .iter()
        .map(|id| {
            labels
                .get(id.as_str())
                .copied()
                .unwrap_or("a removed field")
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Describes a schema change in plain language, one line per difference.
pub fn summarize_schema_change(
    before: Option<&TableDefinition>,
    after: &TableDefinition,
    recomputed_field_ids: &[String],
) -> Vec<String> {
    let mut lines = Vec::new();
    let previous: HashMap<&str, &FieldDefinition> = before
        .map(|b| b.fields.iter().map(|f| (f.id.as_str(), f)).collect())
        .unwrap_or_default();

    match before {
        None => lines.push(format!("Created table {}", after.label)),
        Some(b) if b.label != after.label => {
            lines.push(format!("Renamed table {} to {}", b.label, after.label))
        }
        Some(_) => {}
    }

    for field in &after.fields {
        match previous.get(field.id.as_str()) {
            None => lines.push(format!(
                "Added {} ({})",
                field.label,
                kind_name(&field.spec)
            )),
            Some(old) => lines.extend(field_changes(old, field)),
        }
    }

    let next_ids: HashSet<&str> = after.fields.iter().map(|f| f.id.as_str()).collect();
    if let Some(b) = before {
        for field in &b.fields {
            if !next_ids.contains(field.id.as_str()) {
                lines.push(format!("Removed {}", field.label));
            }
        }
    }

    let prev_keys: HashSet<&str> = before
        .map(|b| b.unique_keys.iter().map(|k| k.id.as_str()).collect())
        .unwrap_or_default();
    let next_keys: HashSet<&str> = after.unique_keys.iter().map(|k| k.id.as_str()).collect();

    for key in &after.unique_keys {
        if !prev_keys.contains(key.id.as_str()) {
            lines.push(format!(
                "Added unique key on {}",
                key_label(after, &key.field_ids)
            ));
        }
    }
    if let Some(b) = before {
        for key in &b.unique_keys {
            if !next_keys.contains(key.id.as_str()) {
                lines.push(format!(
                    "Removed unique key on {}",
                    key_label(b, &key.field_ids)
                ));
            }
        }
    }

    let labels: HashMap<&str, &str> = after
        .fields
        .iter()
        .map(|f| (f.id.as_str(), f.label.as_str()))
        .collect();
    for id in recomputed_field_ids {
        if let Some(label) = labels.get(id.as_str()) {
            lines.push(format!("Recomputed values of {label}"));
        }
    }

    if lines.is_empty() {
        vec!["No field changes".to_string()]
    } else {
        lines
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::definition::UniqueKey;

    fn sample_def(label: &str, fields: Vec<FieldDefinition>) -> TableDefinition {
        TableDefinition {
            format_version: 2,
            id: "00000000-0000-4000-8000-000000000001".into(),
            owning_team_id: None,
            label: label.into(),
            fields,
            unique_keys: Vec::new(),
        }
    }

    #[test]
    fn summarizes_table_creation_and_field_additions() {
        let after = sample_def(
            "Orders",
            vec![FieldDefinition {
                id: "f1".into(),
                label: "Amount".into(),
                required: true,
                spec: FieldSpec::Numeric {
                    precision: Some(12),
                    scale: Some(2),
                },
            }],
        );
        let lines = summarize_schema_change(None, &after, &[]);
        assert_eq!(lines, vec!["Created table Orders", "Added Amount (number)"]);
    }

    #[test]
    fn summarizes_renames_options_keys_and_recomputes() {
        let before = TableDefinition {
            unique_keys: vec![UniqueKey {
                id: "k1".into(),
                field_ids: vec!["f1".into()],
            }],
            ..sample_def(
                "Deals",
                vec![
                    FieldDefinition {
                        id: "f1".into(),
                        label: "Status".into(),
                        required: false,
                        spec: FieldSpec::SingleSelect {
                            options: vec![
                                SelectOption {
                                    id: "o1".into(),
                                    label: "Open".into(),
                                    retired: false,
                                },
                                SelectOption {
                                    id: "o2".into(),
                                    label: "Lost".into(),
                                    retired: false,
                                },
                            ],
                        },
                    },
                    FieldDefinition {
                        id: "f2".into(),
                        label: "Legacy".into(),
                        required: false,
                        spec: FieldSpec::Boolean {},
                    },
                ],
            )
        };
        let after = sample_def(
            "Pipeline",
            vec![FieldDefinition {
                id: "f1".into(),
                label: "Stage".into(),
                required: true,
                spec: FieldSpec::SingleSelect {
                    options: vec![
                        SelectOption {
                            id: "o1".into(),
                            label: "Active".into(),
                            retired: true,
                        },
                        SelectOption {
                            id: "o3".into(),
                            label: "Won".into(),
                            retired: false,
                        },
                    ],
                },
            }],
        );
        let lines = summarize_schema_change(Some(&before), &after, &["f1".to_string()]);
        assert_eq!(
            lines,
            vec![
                "Renamed table Deals to Pipeline",
                "Renamed Status to Stage",
                "Stage: optional to required",
                "Stage: renamed option Open to Active",
                "Stage: retired option Active",
                "Stage: added option Won",
                "Stage: removed option Lost",
                "Removed Legacy",
                "Removed unique key on Status",
                "Recomputed values of Stage",
            ]
        );
    }

    #[test]
    fn returns_no_field_changes_when_identical() {
        let def = sample_def("Notes", vec![]);
        assert_eq!(
            summarize_schema_change(Some(&def), &def, &[]),
            vec!["No field changes"]
        );
    }
}
