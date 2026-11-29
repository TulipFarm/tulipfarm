//! Structured table query contract, RSQL parser/emitter, capabilities, and SQL predicate compiler.
//!
//! Mirrors `packages/tables/src/query.ts`, `query-limits.ts`, `row-filters.ts`, and `query-execution.ts`.

use std::collections::{BTreeMap, HashMap};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::definition::{FieldDefinition, FieldSpec, RelationshipCardinality, TableDefinition};

pub const RSQL_CHARACTERS_LIMIT: usize = 8192;
pub const DEPTH_LIMIT: usize = 5;
pub const COMPARISONS_LIMIT: usize = 32;
pub const NODES_LIMIT: usize = 96;
pub const VALUES_LIMIT: usize = 50;
pub const LITERAL_CHARACTERS_LIMIT: usize = 1000;
pub const SEARCH_CHARACTERS_LIMIT: usize = 255;
pub const PAGE_SIZE_LIMIT: usize = 100;
pub const SORT_KEYS_LIMIT: usize = 3;
pub const GROUP_BY_LIMIT: usize = 2;
pub const METRICS_LIMIT: usize = 5;
pub const GROUP_PAGE_LIMIT: usize = 100;
pub const PLAIN_TEXT_LIMIT: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QueryOp {
    Eq,
    Ne,
    Lt,
    Lte,
    Gt,
    Gte,
    In,
    Out,
    Contains,
    Empty,
    NotEmpty,
    IsMe,
    IsPerson,
    IsAgent,
}

impl QueryOp {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Eq => "eq",
            Self::Ne => "ne",
            Self::Lt => "lt",
            Self::Lte => "lte",
            Self::Gt => "gt",
            Self::Gte => "gte",
            Self::In => "in",
            Self::Out => "out",
            Self::Contains => "contains",
            Self::Empty => "empty",
            Self::NotEmpty => "not-empty",
            Self::IsMe => "is-me",
            Self::IsPerson => "is-person",
            Self::IsAgent => "is-agent",
        }
    }

    pub const fn rsql_operator(self) -> &'static str {
        match self {
            Self::Eq => "==",
            Self::Ne => "!=",
            Self::Lt => "<",
            Self::Lte => "<=",
            Self::Gt => ">",
            Self::Gte => ">=",
            Self::In => "=in=",
            Self::Out => "=out=",
            Self::Contains => "=contains=",
            Self::Empty => "=isnull=true",
            Self::NotEmpty => "=isnull=false",
            Self::IsMe => "=isme=true",
            Self::IsPerson => "=isperson=true",
            Self::IsAgent => "=isagent=true",
        }
    }

    pub const fn is_valueless(self) -> bool {
        matches!(
            self,
            Self::Empty | Self::NotEmpty | Self::IsMe | Self::IsPerson | Self::IsAgent
        )
    }

    pub const fn is_list(self) -> bool {
        matches!(self, Self::In | Self::Out)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDirection {
    Asc,
    Desc,
}

impl SortDirection {
    pub const fn sql(self) -> &'static str {
        match self {
            Self::Asc => "ASC",
            Self::Desc => "DESC",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MetricFunction {
    Count,
    Sum,
    Avg,
    Min,
    Max,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryRule {
    pub kind: String,
    pub field_id: String,
    pub op: QueryOp,
    #[serde(default)]
    pub values: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum QueryNode {
    Rule {
        kind: RuleTag,
        #[serde(rename = "fieldId")]
        field_id: String,
        op: QueryOp,
        #[serde(default)]
        values: Vec<String>,
    },
    Group {
        kind: GroupKind,
        nodes: Vec<QueryNode>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleTag {
    Rule,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GroupKind {
    All,
    Any,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuerySort {
    pub field_id: String,
    #[serde(default = "default_asc")]
    pub direction: SortDirection,
}

fn default_asc() -> SortDirection {
    SortDirection::Asc
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryMetric {
    pub r#fn: MetricFunction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryOrder {
    pub kind: String,
    pub index: usize,
    pub direction: SortDirection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRowsQuery {
    pub version: u32,
    pub mode: String,
    #[serde(default)]
    pub r#where: Option<QueryNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub select: Option<Vec<String>>,
    #[serde(default)]
    pub sort: Vec<QuerySort>,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSummaryQuery {
    pub version: u32,
    pub mode: String,
    #[serde(default)]
    pub r#where: Option<QueryNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    #[serde(default)]
    pub group_by: Vec<String>,
    #[serde(default = "default_metrics")]
    pub metrics: Vec<QueryMetric>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<SummaryOrder>,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

fn default_limit() -> usize {
    50
}

fn default_metrics() -> Vec<QueryMetric> {
    vec![QueryMetric {
        r#fn: MetricFunction::Count,
        field_id: None,
    }]
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TableQuery {
    Rows(TableRowsQuery),
    Summary(TableSummaryQuery),
}

impl TableQuery {
    pub fn r#where(&self) -> Option<&QueryNode> {
        match self {
            Self::Rows(q) => q.r#where.as_ref(),
            Self::Summary(q) => q.r#where.as_ref(),
        }
    }

    pub fn with_where(mut self, node: Option<QueryNode>) -> Self {
        match &mut self {
            Self::Rows(q) => q.r#where = node,
            Self::Summary(q) => q.r#where = node,
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryIssue {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionCapability {
    pub id: String,
    pub label: String,
    pub retired: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldCapability {
    pub field_id: String,
    pub selector: String,
    pub alias: Option<String>,
    pub label: String,
    pub kind: &'static str,
    pub ops: Vec<QueryOp>,
    pub sortable: bool,
    pub groupable: bool,
    pub metrics: Vec<MetricFunction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<OptionCapability>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_table_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cardinality: Option<RelationshipCardinality>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryCapabilities {
    pub fields: Vec<FieldCapability>,
    pub limits: Value,
    pub rsql_operators: BTreeMap<&'static str, &'static str>,
}

pub fn field_selector(id: &str) -> String {
    format!("f_{}", id.replace('-', ""))
}

pub fn field_column(id: &str) -> String {
    format!("\"f_{}\"", id.replace('-', ""))
}

pub fn is_scalar_kind(spec: &FieldSpec) -> bool {
    matches!(
        spec,
        FieldSpec::Text { .. }
            | FieldSpec::Numeric { .. }
            | FieldSpec::Boolean {}
            | FieldSpec::Date {}
            | FieldSpec::Timestamp {}
            | FieldSpec::SingleSelect { .. }
    )
}

pub fn is_collection_field(spec: &FieldSpec) -> bool {
    match spec {
        FieldSpec::MultiSelect { .. } => true,
        FieldSpec::Relationship { cardinality, .. } => {
            *cardinality == RelationshipCardinality::Many
        }
        FieldSpec::File {
            multiple,
            cardinality,
        } => match cardinality {
            Some(RelationshipCardinality::Many) => true,
            Some(RelationshipCardinality::One) => false,
            None => *multiple,
        },
        _ => false,
    }
}

pub fn kind_name(spec: &FieldSpec) -> &'static str {
    match spec {
        FieldSpec::Text { .. } => "text",
        FieldSpec::Numeric { .. } => "numeric",
        FieldSpec::Boolean {} => "boolean",
        FieldSpec::Date {} => "date",
        FieldSpec::Timestamp {} => "timestamp",
        FieldSpec::SingleSelect { .. } => "single-select",
        FieldSpec::MultiSelect { .. } => "multi-select",
        FieldSpec::Relationship { .. } => "relationship",
        FieldSpec::File { .. } => "file",
        FieldSpec::Actor { .. } => "actor",
    }
}

pub fn kind_query_ops(spec: &FieldSpec) -> Vec<QueryOp> {
    use QueryOp::*;
    match spec {
        FieldSpec::Text { .. } => vec![Eq, Ne, In, Out, Contains, Empty, NotEmpty],
        FieldSpec::Numeric { .. } | FieldSpec::Date {} | FieldSpec::Timestamp {} => {
            vec![Eq, Ne, Lt, Lte, Gt, Gte, In, Out, Empty, NotEmpty]
        }
        FieldSpec::Boolean {} => vec![Eq, Ne, Empty, NotEmpty],
        FieldSpec::SingleSelect { .. } => vec![Eq, Ne, In, Out, Empty, NotEmpty],
        FieldSpec::MultiSelect { .. } => vec![In, Out, Empty, NotEmpty],
        FieldSpec::Relationship { .. } => vec![In, Out, Empty, NotEmpty, IsMe],
        FieldSpec::File { .. } => vec![Empty, NotEmpty],
        FieldSpec::Actor { .. } => {
            vec![Eq, Ne, In, Out, Empty, NotEmpty, IsMe, IsPerson, IsAgent]
        }
    }
}

fn slug(label: &str) -> String {
    let mut out = String::new();
    let mut prev_underscore = true;
    for ch in label.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_underscore = false;
        } else if !prev_underscore {
            out.push('_');
            prev_underscore = true;
        }
    }
    while out.ends_with('_') {
        out.pop();
    }
    out
}

fn is_reserved_alias(s: &str) -> bool {
    matches!(s, "and" | "or" | "true" | "false" | "null")
}

fn looks_like_field_selector(s: &str) -> bool {
    s.len() == 34
        && s.starts_with("f_")
        && s[2..]
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Compute `QueryCapabilities` for a table definition, matching `packages/tables/src/query.ts`.
pub fn query_capabilities(
    definition: &TableDefinition,
    member_table_id: Option<&str>,
) -> QueryCapabilities {
    let slugs: Vec<String> = definition.fields.iter().map(|f| slug(&f.label)).collect();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for s in &slugs {
        *counts.entry(s.as_str()).or_insert(0) += 1;
    }

    let fields = definition
        .fields
        .iter()
        .enumerate()
        .map(|(i, field)| {
            let candidate = &slugs[i];
            let alias = if !candidate.is_empty()
                && !candidate.as_bytes()[0].is_ascii_digit()
                && !looks_like_field_selector(candidate)
                && !is_reserved_alias(candidate)
                && counts.get(candidate.as_str()) == Some(&1)
            {
                Some(candidate.clone())
            } else {
                None
            };
            let selector = alias.clone().unwrap_or_else(|| field_selector(&field.id));
            let scalar = is_scalar_kind(&field.spec);
            let ops = kind_query_ops(&field.spec)
                .into_iter()
                .filter(|op| {
                    *op != QueryOp::IsMe
                        || matches!(field.spec, FieldSpec::Actor { .. })
                        || matches!(
                            &field.spec,
                            FieldSpec::Relationship { target_table_id, .. }
                            if member_table_id == Some(target_table_id.as_str())
                        )
                })
                .collect();
            let metrics = match &field.spec {
                FieldSpec::Numeric { .. } => vec![
                    MetricFunction::Sum,
                    MetricFunction::Avg,
                    MetricFunction::Min,
                    MetricFunction::Max,
                ],
                FieldSpec::Date {} | FieldSpec::Timestamp {} => {
                    vec![MetricFunction::Min, MetricFunction::Max]
                }
                _ => Vec::new(),
            };
            let options = match &field.spec {
                FieldSpec::SingleSelect { options } | FieldSpec::MultiSelect { options } => Some(
                    options
                        .iter()
                        .map(|o| OptionCapability {
                            id: o.id.clone(),
                            label: o.label.clone(),
                            retired: o.retired,
                        })
                        .collect(),
                ),
                _ => None,
            };
            let (target_table_id, cardinality) = match &field.spec {
                FieldSpec::Relationship {
                    target_table_id,
                    cardinality,
                    ..
                } => (Some(target_table_id.clone()), Some(*cardinality)),
                _ => (None, None),
            };
            FieldCapability {
                field_id: field.id.clone(),
                selector,
                alias,
                label: field.label.clone(),
                kind: kind_name(&field.spec),
                ops,
                sortable: scalar,
                groupable: scalar,
                metrics,
                options,
                target_table_id,
                cardinality,
            }
        })
        .collect();

    let mut rsql_operators = BTreeMap::new();
    for op in [
        QueryOp::Eq,
        QueryOp::Ne,
        QueryOp::Lt,
        QueryOp::Lte,
        QueryOp::Gt,
        QueryOp::Gte,
        QueryOp::In,
        QueryOp::Out,
        QueryOp::Contains,
        QueryOp::Empty,
        QueryOp::NotEmpty,
        QueryOp::IsMe,
        QueryOp::IsPerson,
        QueryOp::IsAgent,
    ] {
        rsql_operators.insert(op.as_str(), op.rsql_operator());
    }

    QueryCapabilities {
        fields,
        limits: json!({
            "rsqlCharacters": RSQL_CHARACTERS_LIMIT,
            "depth": DEPTH_LIMIT,
            "comparisons": COMPARISONS_LIMIT,
            "nodes": NODES_LIMIT,
            "values": VALUES_LIMIT,
            "literalCharacters": LITERAL_CHARACTERS_LIMIT,
            "searchCharacters": SEARCH_CHARACTERS_LIMIT,
            "pageSize": PAGE_SIZE_LIMIT,
            "sortKeys": SORT_KEYS_LIMIT,
            "groupBy": GROUP_BY_LIMIT,
            "metrics": METRICS_LIMIT,
            "groupPage": GROUP_PAGE_LIMIT,
        }),
        rsql_operators,
    }
}

/// Emit canonical RSQL from a `QueryNode`.
pub fn emit_rsql(definition: &TableDefinition, node: Option<&QueryNode>) -> String {
    let Some(node) = node else {
        return String::new();
    };
    let caps = query_capabilities(definition, None);
    let selectors: HashMap<&str, &str> = caps
        .fields
        .iter()
        .map(|f| (f.field_id.as_str(), f.selector.as_str()))
        .collect();
    emit_node(&selectors, node, false)
}

fn quote_rsql_value(v: &str) -> String {
    let safe = !v.is_empty()
        && v.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'+' | b'/')
        });
    if safe {
        v.to_string()
    } else {
        let escaped = v.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{escaped}\"")
    }
}

fn emit_node(selectors: &HashMap<&str, &str>, node: &QueryNode, parenthesized: bool) -> String {
    match node {
        QueryNode::Rule {
            field_id,
            op,
            values,
            ..
        } => {
            let sel = selectors
                .get(field_id.as_str())
                .copied()
                .unwrap_or(field_id.as_str());
            if op.is_valueless() {
                format!("{sel}{}", op.rsql_operator())
            } else if op.is_list() {
                let items: Vec<String> = values.iter().map(|v| quote_rsql_value(v)).collect();
                format!("{sel}{}({})", op.rsql_operator(), items.join(","))
            } else {
                let val = values.first().map(String::as_str).unwrap_or("");
                format!("{sel}{}{}", op.rsql_operator(), quote_rsql_value(val))
            }
        }
        QueryNode::Group { kind, nodes } => {
            if nodes.is_empty() {
                return String::new();
            }
            let sep = match kind {
                GroupKind::All => ";",
                GroupKind::Any => ",",
            };
            let joined = nodes
                .iter()
                .map(|n| emit_node(selectors, n, true))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(sep);
            if parenthesized && nodes.len() > 1 {
                format!("({joined})")
            } else {
                joined
            }
        }
    }
}

/// Minimal deterministic RSQL parser supporting `;` (AND), `,` (OR), parentheses,
/// standard + custom `=op=` operators, single/double quoted strings, and `(v1,v2)` lists.
pub fn parse_rsql(
    definition: &TableDefinition,
    input: &str,
) -> Result<Option<QueryNode>, Vec<QueryIssue>> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > RSQL_CHARACTERS_LIMIT {
        return Err(vec![QueryIssue {
            code: "too-large".into(),
            message: format!("RSQL exceeds {RSQL_CHARACTERS_LIMIT} characters."),
            selector: None,
            value: None,
            position: None,
            field_id: None,
        }]);
    }
    let caps = query_capabilities(definition, None);
    let mut parser = RsqlParser::new(trimmed, definition, &caps);
    let node = parser.parse_or()?;
    parser.skip_ws();
    if parser.pos < parser.bytes.len() {
        return Err(vec![parser.syntax_error("Unexpected trailing characters")]);
    }
    Ok(Some(node))
}

struct RsqlParser<'a> {
    input: &'a str,
    bytes: &'a [u8],
    pos: usize,
    definition: &'a TableDefinition,
    caps: &'a QueryCapabilities,
}

impl<'a> RsqlParser<'a> {
    fn new(input: &'a str, definition: &'a TableDefinition, caps: &'a QueryCapabilities) -> Self {
        Self {
            input,
            bytes: input.as_bytes(),
            pos: 0,
            definition,
            caps,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn syntax_error(&self, msg: &str) -> QueryIssue {
        QueryIssue {
            code: "syntax".into(),
            message: msg.into(),
            selector: None,
            value: None,
            position: Some(self.pos),
            field_id: None,
        }
    }

    fn parse_or(&mut self) -> Result<QueryNode, Vec<QueryIssue>> {
        let mut nodes = vec![self.parse_and()?];
        loop {
            self.skip_ws();
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b',' {
                self.pos += 1;
                nodes.push(self.parse_and()?);
            } else if self.consume_keyword("or") {
                nodes.push(self.parse_and()?);
            } else {
                break;
            }
        }
        if nodes.len() == 1 {
            Ok(nodes.pop().unwrap())
        } else {
            Ok(QueryNode::Group {
                kind: GroupKind::Any,
                nodes,
            })
        }
    }

    fn parse_and(&mut self) -> Result<QueryNode, Vec<QueryIssue>> {
        let mut nodes = vec![self.parse_atom()?];
        loop {
            self.skip_ws();
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b';' {
                self.pos += 1;
                nodes.push(self.parse_atom()?);
            } else if self.consume_keyword("and") {
                nodes.push(self.parse_atom()?);
            } else {
                break;
            }
        }
        if nodes.len() == 1 {
            Ok(nodes.pop().unwrap())
        } else {
            Ok(QueryNode::Group {
                kind: GroupKind::All,
                nodes,
            })
        }
    }

    fn consume_keyword(&mut self, kw: &str) -> bool {
        let rest = &self.input[self.pos..];
        if rest.len() > kw.len()
            && rest[..kw.len()].eq_ignore_ascii_case(kw)
            && rest.as_bytes()[kw.len()].is_ascii_whitespace()
        {
            self.pos += kw.len();
            true
        } else {
            false
        }
    }

    fn parse_atom(&mut self) -> Result<QueryNode, Vec<QueryIssue>> {
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'(' {
            self.pos += 1;
            let inner = self.parse_or()?;
            self.skip_ws();
            if self.pos >= self.bytes.len() || self.bytes[self.pos] != b')' {
                return Err(vec![self.syntax_error("Expected closing parenthesis")]);
            }
            self.pos += 1;
            return Ok(inner);
        }
        self.parse_comparison()
    }

    fn parse_comparison(&mut self) -> Result<QueryNode, Vec<QueryIssue>> {
        self.skip_ws();
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.') {
                self.pos += 1;
            } else {
                break;
            }
        }
        if self.pos == start {
            return Err(vec![self.syntax_error("Expected field selector")]);
        }
        let selector = &self.input[start..self.pos];
        let lowered = selector.to_lowercase();
        let matching: Vec<&FieldCapability> = self
            .caps
            .fields
            .iter()
            .filter(|f| {
                f.alias.as_deref() == Some(lowered.as_str())
                    || field_selector(&f.field_id) == lowered
                    || f.field_id.eq_ignore_ascii_case(&lowered)
            })
            .collect();
        if matching.is_empty() {
            return Err(vec![QueryIssue {
                code: "unknown-field".into(),
                message: format!("Unknown field `{selector}`."),
                selector: Some(selector.into()),
                value: None,
                position: Some(start),
                field_id: None,
            }]);
        }
        if matching.len() > 1 {
            return Err(vec![QueryIssue {
                code: "ambiguous-field".into(),
                message: format!("Ambiguous field `{selector}`."),
                selector: Some(selector.into()),
                value: None,
                position: Some(start),
                field_id: None,
            }]);
        }
        let field_id = matching[0].field_id.clone();

        // Parse operator
        let op_start = self.pos;
        let raw_op = if self.input[self.pos..].starts_with("==") {
            self.pos += 2;
            "=="
        } else if self.input[self.pos..].starts_with("!=") {
            self.pos += 2;
            "!="
        } else if self.input[self.pos..].starts_with("<=") {
            self.pos += 2;
            "<="
        } else if self.input[self.pos..].starts_with(">=") {
            self.pos += 2;
            ">="
        } else if self.input[self.pos..].starts_with('<') {
            self.pos += 1;
            "<"
        } else if self.input[self.pos..].starts_with('>') {
            self.pos += 1;
            ">"
        } else if self.input[self.pos..].starts_with('=') {
            self.pos += 1;
            while self.pos < self.bytes.len() && self.bytes[self.pos] != b'=' {
                self.pos += 1;
            }
            if self.pos >= self.bytes.len() {
                return Err(vec![self.syntax_error("Unterminated RSQL operator")]);
            }
            self.pos += 1;
            &self.input[op_start..self.pos]
        } else {
            return Err(vec![self.syntax_error("Expected comparison operator")]);
        };

        let values = self.parse_values()?;
        let (op, norm_values) = match raw_op {
            "==" => (QueryOp::Eq, values),
            "!=" => (QueryOp::Ne, values),
            "<" | "=lt=" => (QueryOp::Lt, values),
            "<=" | "=le=" => (QueryOp::Lte, values),
            ">" | "=gt=" => (QueryOp::Gt, values),
            ">=" | "=ge=" => (QueryOp::Gte, values),
            "=in=" => (QueryOp::In, values),
            "=out=" => (QueryOp::Out, values),
            "=contains=" => (QueryOp::Contains, values),
            "=isnull=" => match values.first().map(String::as_str) {
                Some("true") => (QueryOp::Empty, Vec::new()),
                Some("false") => (QueryOp::NotEmpty, Vec::new()),
                _ => {
                    return Err(vec![QueryIssue {
                        code: "invalid-value".into(),
                        message: "Expected `true` or `false` for `=isnull=`.".into(),
                        selector: Some(selector.into()),
                        value: values.first().cloned(),
                        position: Some(op_start),
                        field_id: Some(field_id),
                    }]);
                }
            },
            "=isme=" => match values.first().map(String::as_str) {
                Some("true") => (QueryOp::IsMe, Vec::new()),
                _ => {
                    return Err(vec![QueryIssue {
                        code: "invalid-value".into(),
                        message: "Expected `true` for `=isme=`.".into(),
                        selector: Some(selector.into()),
                        value: values.first().cloned(),
                        position: Some(op_start),
                        field_id: Some(field_id),
                    }]);
                }
            },
            "=isperson=" => match values.first().map(String::as_str) {
                Some("true") => (QueryOp::IsPerson, Vec::new()),
                _ => {
                    return Err(vec![QueryIssue {
                        code: "invalid-value".into(),
                        message: "Expected `true` for `=isperson=`.".into(),
                        selector: Some(selector.into()),
                        value: values.first().cloned(),
                        position: Some(op_start),
                        field_id: Some(field_id),
                    }]);
                }
            },
            "=isagent=" => match values.first().map(String::as_str) {
                Some("true") => (QueryOp::IsAgent, Vec::new()),
                _ => {
                    return Err(vec![QueryIssue {
                        code: "invalid-value".into(),
                        message: "Expected `true` for `=isagent=`.".into(),
                        selector: Some(selector.into()),
                        value: values.first().cloned(),
                        position: Some(op_start),
                        field_id: Some(field_id),
                    }]);
                }
            },
            _ => {
                return Err(vec![QueryIssue {
                    code: "unsupported-operator".into(),
                    message: format!("Unsupported operator `{raw_op}`."),
                    selector: Some(selector.into()),
                    value: None,
                    position: Some(op_start),
                    field_id: Some(field_id),
                }]);
            }
        };

        // Resolve single/multi-select option labels to UUIDs when needed.
        let resolved_values = self.resolve_select_values(&field_id, norm_values)?;

        Ok(QueryNode::Rule {
            kind: RuleTag::Rule,
            field_id,
            op,
            values: resolved_values,
        })
    }

    fn resolve_select_values(
        &self,
        field_id: &str,
        values: Vec<String>,
    ) -> Result<Vec<String>, Vec<QueryIssue>> {
        let Some(field) = self.definition.fields.iter().find(|f| f.id == field_id) else {
            return Ok(values);
        };
        let opts = match &field.spec {
            FieldSpec::SingleSelect { options } | FieldSpec::MultiSelect { options } => options,
            _ => return Ok(values),
        };
        let mut out = Vec::with_capacity(values.len());
        for v in values {
            if opts.iter().any(|o| o.id.eq_ignore_ascii_case(&v)) {
                out.push(v.to_lowercase());
                continue;
            }
            let by_label: Vec<&str> = opts
                .iter()
                .filter(|o| o.label.eq_ignore_ascii_case(&v))
                .map(|o| o.id.as_str())
                .collect();
            match by_label.len() {
                1 => out.push(by_label[0].to_string()),
                0 => {
                    return Err(vec![QueryIssue {
                        code: "unknown-option".into(),
                        message: format!("Unknown option `{v}`."),
                        selector: None,
                        value: Some(v),
                        position: None,
                        field_id: Some(field_id.into()),
                    }]);
                }
                _ => {
                    return Err(vec![QueryIssue {
                        code: "ambiguous-option".into(),
                        message: format!("Ambiguous option `{v}`."),
                        selector: None,
                        value: Some(v),
                        position: None,
                        field_id: Some(field_id.into()),
                    }]);
                }
            }
        }
        Ok(out)
    }

    fn parse_values(&mut self) -> Result<Vec<String>, Vec<QueryIssue>> {
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'(' {
            self.pos += 1;
            let mut vals = Vec::new();
            loop {
                vals.push(self.parse_single_value()?);
                if self.pos < self.bytes.len() && self.bytes[self.pos] == b',' {
                    self.pos += 1;
                } else {
                    break;
                }
            }
            if self.pos >= self.bytes.len() || self.bytes[self.pos] != b')' {
                return Err(vec![self.syntax_error("Expected `)` after value list")]);
            }
            self.pos += 1;
            Ok(vals)
        } else {
            Ok(vec![self.parse_single_value()?])
        }
    }

    fn parse_single_value(&mut self) -> Result<String, Vec<QueryIssue>> {
        if self.pos >= self.bytes.len() {
            return Err(vec![self.syntax_error("Expected value")]);
        }
        let quote = self.bytes[self.pos];
        if quote == b'"' || quote == b'\'' {
            self.pos += 1;
            let mut out = String::new();
            while self.pos < self.bytes.len() {
                let b = self.bytes[self.pos];
                if b == b'\\' && self.pos + 1 < self.bytes.len() {
                    self.pos += 1;
                    out.push(self.bytes[self.pos] as char);
                    self.pos += 1;
                } else if b == quote {
                    self.pos += 1;
                    return Ok(out);
                } else {
                    let ch = self.input[self.pos..].chars().next().unwrap();
                    out.push(ch);
                    self.pos += ch.len_utf8();
                }
            }
            return Err(vec![self.syntax_error("Unterminated quoted string")]);
        }
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if matches!(b, b';' | b',' | b')' | b' ' | b'\t' | b'\r' | b'\n') {
                break;
            }
            self.pos += 1;
        }
        if self.pos == start {
            return Err(vec![self.syntax_error("Expected value")]);
        }
        Ok(self.input[start..self.pos].to_string())
    }
}

/// Validate a `QueryNode` tree against field definitions, allowed operators, and structural limits.
pub fn validate_query_node(
    definition: &TableDefinition,
    node: &QueryNode,
    depth: usize,
    counts: &mut (usize, usize),
) -> Result<(), Vec<QueryIssue>> {
    if depth > DEPTH_LIMIT {
        return Err(vec![QueryIssue {
            code: "too-deep".into(),
            message: format!("Filter nesting exceeds {DEPTH_LIMIT}."),
            selector: None,
            value: None,
            position: None,
            field_id: None,
        }]);
    }
    counts.0 += 1;
    if counts.0 > NODES_LIMIT {
        return Err(vec![QueryIssue {
            code: "too-many-rules".into(),
            message: format!("Filter exceeds {NODES_LIMIT} nodes."),
            selector: None,
            value: None,
            position: None,
            field_id: None,
        }]);
    }
    match node {
        QueryNode::Group { nodes, .. } => {
            for child in nodes {
                validate_query_node(definition, child, depth + 1, counts)?;
            }
            Ok(())
        }
        QueryNode::Rule {
            field_id,
            op,
            values,
            ..
        } => {
            counts.1 += 1;
            if counts.1 > COMPARISONS_LIMIT {
                return Err(vec![QueryIssue {
                    code: "too-many-rules".into(),
                    message: format!("Filter exceeds {COMPARISONS_LIMIT} rules."),
                    selector: None,
                    value: None,
                    position: None,
                    field_id: Some(field_id.clone()),
                }]);
            }
            let Some(field) = definition.fields.iter().find(|f| f.id == *field_id) else {
                return Err(vec![QueryIssue {
                    code: "unknown-field".into(),
                    message: format!("Unknown field `{field_id}`."),
                    selector: None,
                    value: None,
                    position: None,
                    field_id: Some(field_id.clone()),
                }]);
            };
            if !kind_query_ops(&field.spec).contains(op) {
                return Err(vec![QueryIssue {
                    code: "unsupported-operator".into(),
                    message: format!(
                        "Operator `{}` is not supported on {}.",
                        op.as_str(),
                        field.label
                    ),
                    selector: None,
                    value: None,
                    position: None,
                    field_id: Some(field_id.clone()),
                }]);
            }
            if values.len() > VALUES_LIMIT {
                return Err(vec![QueryIssue {
                    code: "too-many-values".into(),
                    message: format!("Rule exceeds {VALUES_LIMIT} values."),
                    selector: None,
                    value: None,
                    position: None,
                    field_id: Some(field_id.clone()),
                }]);
            }
            if !op.is_valueless() && values.is_empty() {
                return Err(vec![QueryIssue {
                    code: "invalid-value".into(),
                    message: format!("Operator `{}` requires a value.", op.as_str()),
                    selector: None,
                    value: None,
                    position: None,
                    field_id: Some(field_id.clone()),
                }]);
            }
            for v in values {
                if v.len() > LITERAL_CHARACTERS_LIMIT {
                    return Err(vec![QueryIssue {
                        code: "invalid-value".into(),
                        message: "Filter value is too long.".into(),
                        selector: None,
                        value: None,
                        position: None,
                        field_id: Some(field_id.clone()),
                    }]);
                }
            }
            Ok(())
        }
    }
}

/// Bind a query digest (22-char base64url SHA-256 prefix) matching `query-execution.ts#queryDigest`.
pub fn query_digest(
    table_id: Uuid,
    revision: &str,
    query: &TableQuery,
    identity_scope: Option<&str>,
) -> String {
    let shape = match query {
        TableQuery::Rows(q) => json!({
            "mode": "rows",
            "where": q.r#where,
            "search": q.search,
            "sort": q.sort,
        }),
        TableQuery::Summary(q) => json!({
            "mode": "summary",
            "where": q.r#where,
            "search": q.search,
            "groupBy": q.group_by,
            "metrics": q.metrics,
            "order": q.order,
        }),
    };
    let payload = match identity_scope {
        Some(scope) => json!([table_id.to_string(), revision, shape, scope]),
        None => json!([table_id.to_string(), revision, shape]),
    };
    let digest = Sha256::digest(payload.to_string().as_bytes());
    let encoded = URL_SAFE_NO_PAD.encode(digest);
    encoded.chars().take(22).collect()
}

pub fn encode_cursor<T: Serialize>(value: &T) -> String {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode_cursor<T: for<'de> Deserialize<'de>>(cursor: &str) -> Result<T, String> {
    let raw = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| "Malformed cursor".to_string())?;
    serde_json::from_slice(&raw).map_err(|_| "Malformed cursor".to_string())
}

/// Return SQL order expression, cast, and key text expression for a field.
pub fn order_expression(field: &FieldDefinition) -> (String, &'static str, String) {
    let col = field_column(&field.id);
    match &field.spec {
        FieldSpec::Text { max_length, .. }
            if max_length.unwrap_or(PLAIN_TEXT_LIMIT) > PLAIN_TEXT_LIMIT =>
        {
            let sql = format!("left({col},{PLAIN_TEXT_LIMIT})");
            (sql.clone(), "text", sql)
        }
        FieldSpec::SingleSelect { options } => {
            let opts: Vec<String> = options
                .iter()
                .filter_map(|o| Uuid::parse_str(&o.id).ok())
                .map(|u| format!("'{u}'::uuid"))
                .collect();
            let sql = format!("array_position(ARRAY[{}]::uuid[],{col})", opts.join(","));
            let key = format!("({sql})::text");
            (sql, "int", key)
        }
        FieldSpec::Timestamp {} => (
            col.clone(),
            "timestamptz",
            format!("to_char({col} AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"),
        ),
        FieldSpec::Numeric { .. } => (col.clone(), "numeric", format!("({col})::text")),
        FieldSpec::Boolean {} => (col.clone(), "boolean", format!("({col})::text")),
        FieldSpec::Date {} => (col.clone(), "date", format!("({col})::text")),
        _ => (col.clone(), "text", format!("({col})::text")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::definition::SelectOption;

    fn sample_def() -> TableDefinition {
        TableDefinition {
            format_version: 2,
            id: "00000000-0000-4000-8000-000000000001".into(),
            owning_team_id: None,
            label: "Deals".into(),
            fields: vec![
                FieldDefinition {
                    id: "11111111-1111-4111-8111-111111111111".into(),
                    label: "Company Name".into(),
                    required: true,
                    spec: FieldSpec::Text {
                        multiline: false,
                        max_length: Some(200),
                    },
                },
                FieldDefinition {
                    id: "22222222-2222-4222-8222-222222222222".into(),
                    label: "Status".into(),
                    required: false,
                    spec: FieldSpec::SingleSelect {
                        options: vec![
                            SelectOption {
                                id: "33333333-3333-4333-8333-333333333333".into(),
                                label: "Open".into(),
                                retired: false,
                            },
                            SelectOption {
                                id: "44444444-4444-4444-8444-444444444444".into(),
                                label: "Closed".into(),
                                retired: false,
                            },
                        ],
                    },
                },
            ],
            unique_keys: Vec::new(),
        }
    }

    #[test]
    fn computes_unique_aliases_and_capabilities() {
        let def = sample_def();
        let caps = query_capabilities(&def, None);
        assert_eq!(caps.fields.len(), 2);
        assert_eq!(caps.fields[0].alias.as_deref(), Some("company_name"));
        assert_eq!(caps.fields[1].alias.as_deref(), Some("status"));
        assert!(caps.fields[0].sortable);
        assert!(caps.fields[1].options.as_ref().unwrap().len() == 2);
    }

    #[test]
    fn parses_and_emits_rsql_with_option_label_resolution() {
        let def = sample_def();
        let parsed = parse_rsql(&def, "company_name=contains=Acme;status==Open")
            .unwrap()
            .unwrap();
        let mut counts = (0, 0);
        validate_query_node(&def, &parsed, 1, &mut counts).unwrap();
        let emitted = emit_rsql(&def, Some(&parsed));
        assert_eq!(
            emitted,
            "company_name=contains=Acme;status==33333333-3333-4333-8333-333333333333"
        );
    }

    #[test]
    fn rejects_unknown_field_in_rsql() {
        let def = sample_def();
        let err = parse_rsql(&def, "nonexistent==1").unwrap_err();
        assert_eq!(err[0].code, "unknown-field");
    }
}
