use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

use chrono::{DateTime, NaiveDate, Utc};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::types::ToSql;
use tulipfarm_access::{qualified_table, quote_ident};
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_tables::definition::{FieldDefinition, FieldSpec, TableDefinition};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime};
use uuid::Uuid;

use super::agents::{
    AdvanceWorkflowResult, AgentActivityError, AgentTaskStepInput, BusinessWorkflowInput,
    process_agent_task_step,
};
use super::credentials::{load_integration_keyring_from_env, load_slack_keyring_from_env};
use super::integrations::decrypt_slack_bot_token;
use super::llm::{LlmMessage, LlmRequest, invoke_llm, resolve_model_route};

const RUN_TRIGGER_KEY: &str = "__trigger";
const CODE_STEP_TIMEOUT_SECS: u64 = 20;

const JS_WRAPPER: &str = r#"const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const [source, input] = process.argv.slice(-2);
const AsyncFunction = (async () => {}).constructor;
new AsyncFunction('input', 'require', source)(JSON.parse(input), require).then(
  value => write(JSON.stringify(value ?? null)),
  error => { console.error(error); process.exitCode = 1; },
);"#;

const PY_WRAPPER: &str = r#"import json, sys
source, raw = sys.argv[1], sys.argv[2]
out, sys.stdout = sys.stdout, sys.stderr
body = "def step(input):\n" + "".join("    " + line + "\n" for line in source.splitlines()) + "    pass\n"
scope = {}
exec(compile(body, "<step>", "exec"), scope)
out.write(json.dumps(scope["step"](json.loads(raw)), allow_nan=False))
out.flush()"#;

fn ts_wrapper(source: &str) -> String {
    format!(
        "const write = process.stdout.write.bind(process.stdout);\n\
         process.stdout.write = process.stderr.write.bind(process.stderr);\n\
         (async (input: any): Promise<unknown> => {{\n\
         {source}\n\
         }})(JSON.parse(process.argv.at(-1) ?? 'null')).then(\n\
           value => write(JSON.stringify(value ?? null)),\n\
           error => {{ console.error(error); process.exitCode = 1; }},\n\
         );"
    )
}

fn qualified(schema: &str, name: &str) -> String {
    format!("\"{}\".\"{name}\"", schema.replace('"', "\"\""))
}

fn parse_uuid(label: &'static str, raw: &str) -> Result<Uuid, AgentActivityError> {
    Uuid::parse_str(raw).map_err(|_| AgentActivityError::InvalidUuid {
        field: label,
        value: raw.to_string(),
    })
}

fn deterministic_action_id(run_id: Uuid, step_id: &str) -> Uuid {
    let mut hasher = Sha256::new();
    hasher.update(run_id.as_bytes());
    hasher.update(b":");
    hasher.update(step_id.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

pub fn resolve_value(
    expression: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Value, String> {
    let Some(obj) = expression.as_object() else {
        return Ok(expression.clone());
    };
    let Some(kind) = obj.get("kind").and_then(Value::as_str) else {
        return Ok(expression.clone());
    };
    match kind {
        "literal" => Ok(obj.get("value").cloned().unwrap_or(Value::Null)),
        "input" | "step" | "trigger" => {
            let mut current: Option<&Value> = match kind {
                "input" => Some(input),
                "trigger" => Some(outputs.get(RUN_TRIGGER_KEY).unwrap_or(&Value::Null)),
                "step" => {
                    let step_name = obj
                        .get("step")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "missing-value".to_string())?;
                    outputs.get(step_name)
                }
                _ => None,
            };
            let path = obj
                .get("path")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect::<Vec<_>>())
                .unwrap_or_default();
            for part in path {
                let val = current.ok_or_else(|| "missing-value".to_string())?;
                current = match val {
                    Value::Object(map) => map.get(part),
                    Value::Array(arr) => part.parse::<usize>().ok().and_then(|idx| arr.get(idx)),
                    _ => None,
                };
            }
            current.cloned().ok_or_else(|| "missing-value".to_string())
        }
        _ => Ok(expression.clone()),
    }
}

pub fn resolve_slack_text(
    text: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<String, String> {
    if let Some(obj) = text.as_object()
        && obj.get("kind").and_then(Value::as_str) == Some("template")
    {
        let template = obj
            .get("template")
            .and_then(Value::as_str)
            .ok_or_else(|| "slack-message-text-invalid".to_string())?;
        let values = obj
            .get("values")
            .and_then(Value::as_object)
            .ok_or_else(|| "slack-message-text-invalid".to_string())?;
        let re = Regex::new(r"\{\{\s*([a-z][a-z0-9_]{0,47})\s*\}\}")
            .map_err(|_| "slack-message-text-invalid".to_string())?;
        let mut out = String::with_capacity(template.len());
        let mut last = 0usize;
        for cap in re.captures_iter(template) {
            let full = cap
                .get(0)
                .ok_or_else(|| "slack-message-text-invalid".to_string())?;
            let key = cap
                .get(1)
                .ok_or_else(|| "slack-message-text-invalid".to_string())?
                .as_str();
            out.push_str(&template[last..full.start()]);
            let expr = values.get(key).ok_or_else(|| "missing-value".to_string())?;
            let resolved = resolve_value(expr, input, outputs)?;
            match resolved {
                Value::Null => {}
                Value::String(s) => out.push_str(&s),
                Value::Number(n) => out.push_str(&n.to_string()),
                Value::Bool(b) => out.push_str(if b { "true" } else { "false" }),
                _ => return Err("template-value-not-text".to_string()),
            }
            last = full.end();
        }
        out.push_str(&template[last..]);
        return Ok(out);
    }
    let val = resolve_value(text, input, outputs)?;
    match val {
        Value::String(s) => Ok(s),
        _ => Err("slack-message-text-invalid".to_string()),
    }
}

pub fn step_gates(steps: &[Value]) -> HashMap<String, HashSet<String>> {
    let mut gates: HashMap<String, HashSet<String>> = HashMap::new();
    for step in steps {
        if step.get("kind").and_then(Value::as_str) != Some("condition") {
            continue;
        }
        let Some(cond_id) = step.get("id").and_then(Value::as_str) else {
            continue;
        };
        if let Some(if_met) = step.get("ifMet").and_then(Value::as_array) {
            for target in if_met.iter().filter_map(Value::as_str) {
                gates
                    .entry(target.to_string())
                    .or_default()
                    .insert(format!("{cond_id}:ifMet"));
            }
        }
        if let Some(otherwise) = step.get("otherwise").and_then(Value::as_array) {
            for target in otherwise.iter().filter_map(Value::as_str) {
                gates
                    .entry(target.to_string())
                    .or_default()
                    .insert(format!("{cond_id}:otherwise"));
            }
        }
    }
    gates
}

pub fn next_step(
    steps: &[Value],
    outputs: &HashMap<String, Value>,
) -> Option<(usize, String, Value)> {
    let mut chosen: HashSet<String> = HashSet::new();
    for step in steps {
        if step.get("kind").and_then(Value::as_str) == Some("condition")
            && let Some(cond_id) = step.get("id").and_then(Value::as_str)
            && let Some(out) = outputs.get(cond_id)
        {
            let matched = out.get("matched").and_then(Value::as_bool).unwrap_or(false);
            let branch = if matched { "ifMet" } else { "otherwise" };
            chosen.insert(format!("{cond_id}:{branch}"));
        }
    }
    let gates = step_gates(steps);
    for (index, step) in steps.iter().enumerate() {
        let sid = step
            .get("id")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("step_{index}"));
        if outputs.contains_key(&sid) {
            continue;
        }
        let allowed = gates
            .get(&sid)
            .map(|req| req.iter().all(|g| chosen.contains(g)))
            .unwrap_or(true);
        if allowed {
            return Some((index, sid, step.clone()));
        }
    }
    None
}

#[derive(Debug, Clone)]
enum Operand {
    Numeric(String),
    Plain(Value),
}

fn is_valid_decimal(s: &str) -> bool {
    let body = s.strip_prefix('-').unwrap_or(s);
    let mut parts = body.split('.');
    let Some(whole) = parts.next() else {
        return false;
    };
    if whole.is_empty() || whole.len() > 40 || !whole.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    match parts.next() {
        None => true,
        Some(frac) => {
            parts.next().is_none()
                && !frac.is_empty()
                && frac.len() <= 40
                && frac.bytes().all(|b| b.is_ascii_digit())
        }
    }
}

fn resolve_operand(
    expr: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Operand, String> {
    let val = match resolve_value(expr, input, outputs) {
        Ok(v) => v,
        Err(e) if e == "missing-value" => return Ok(Operand::Plain(Value::Null)),
        Err(e) => return Err(e),
    };
    if let Some(obj) = val.as_object()
        && let Some(kind) = obj.get("kind").and_then(Value::as_str)
    {
        match kind {
            "numeric" => {
                if let Some(v) = obj.get("value") {
                    if v.is_null() {
                        return Ok(Operand::Plain(Value::Null));
                    }
                    if let Some(s) = v.as_str() {
                        if !is_valid_decimal(s) {
                            return Err("condition-values-incomparable".to_string());
                        }
                        return Ok(Operand::Numeric(s.to_string()));
                    }
                }
            }
            "single-select" => {
                if let Some(opt) = obj.get("optionId") {
                    return Ok(Operand::Plain(opt.clone()));
                }
            }
            "multi-select" => {
                if let Some(opts) = obj.get("optionIds") {
                    return Ok(Operand::Plain(opts.clone()));
                }
            }
            "text" | "boolean" | "date" | "timestamp" => {
                if let Some(v) = obj.get("value") {
                    return Ok(Operand::Plain(v.clone()));
                }
            }
            _ => {}
        }
    }
    Ok(Operand::Plain(val))
}

fn operand_is_empty(op: &Operand) -> bool {
    match op {
        Operand::Numeric(_) => false,
        Operand::Plain(Value::Null) => true,
        Operand::Plain(Value::String(s)) => s.is_empty(),
        Operand::Plain(Value::Array(a)) => a.is_empty(),
        _ => false,
    }
}

fn operand_decimal(op: &Operand) -> Option<String> {
    match op {
        Operand::Numeric(s) => Some(s.clone()),
        Operand::Plain(Value::Number(n)) => {
            let s = n.to_string();
            if is_valid_decimal(&s) {
                Some(s)
            } else {
                n.as_f64().filter(|f| f.is_finite()).map(|f| format!("{f}"))
            }
        }
        _ => None,
    }
}

fn compare_decimals(left: &str, right: &str) -> i32 {
    let parse = |text: &str| -> (bool, String, String) {
        let neg_raw = text.starts_with('-');
        let body = text.strip_prefix('-').unwrap_or(text);
        let (w_raw, f_raw) = body.split_once('.').unwrap_or((body, ""));
        let w = w_raw.trim_start_matches('0');
        let w = if w.is_empty() { "0" } else { w };
        let f = f_raw.trim_end_matches('0');
        let neg = neg_raw && (w != "0" || !f.is_empty());
        (neg, w.to_string(), f.to_string())
    };
    let (a_neg, a_w, a_f) = parse(left);
    let (b_neg, b_w, b_f) = parse(right);
    if a_neg != b_neg {
        return if a_neg { -1 } else { 1 };
    }
    let width = a_f.len().max(b_f.len());
    let a_fp = format!("{a_f:0<width$}");
    let b_fp = format!("{b_f:0<width$}");
    let mag = if a_w.len() != b_w.len() {
        if a_w.len() < b_w.len() { -1 } else { 1 }
    } else if a_w != b_w {
        if a_w < b_w { -1 } else { 1 }
    } else if a_fp != b_fp {
        if a_fp < b_fp { -1 } else { 1 }
    } else {
        0
    };
    if a_neg { -mag } else { mag }
}

fn parse_instant_ms(val: &Value) -> Option<i64> {
    let s = val.as_str()?;
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return d
            .and_hms_opt(0, 0, 0)
            .map(|ndt| ndt.and_utc().timestamp_millis());
    }
    None
}

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        canonical_json(&map[k])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".to_string()),
    }
}

fn measured_cmp(left: &Operand, right: &Operand) -> Option<i32> {
    if let (Some(ld), Some(rd)) = (operand_decimal(left), operand_decimal(right)) {
        return Some(compare_decimals(&ld, &rd));
    }
    if let (Operand::Plain(lv), Operand::Plain(rv)) = (left, right)
        && let (Some(lt), Some(rt)) = (parse_instant_ms(lv), parse_instant_ms(rv))
    {
        return Some(lt.cmp(&rt) as i32);
    }
    None
}

fn order_operands(left: &Operand, right: &Operand) -> Result<i32, String> {
    if let Some(diff) = measured_cmp(left, right) {
        return Ok(diff);
    }
    if let (Operand::Plain(Value::String(ls)), Operand::Plain(Value::String(rs))) = (left, right) {
        return Ok(ls.cmp(rs) as i32);
    }
    Err("condition-values-incomparable".to_string())
}

fn equal_operands(left: &Operand, right: &Operand) -> bool {
    if let Some(diff) = measured_cmp(left, right) {
        return diff == 0;
    }
    match (left, right) {
        (Operand::Plain(lv), Operand::Plain(rv)) => canonical_json(lv) == canonical_json(rv),
        (Operand::Numeric(ls), Operand::Numeric(rs)) => compare_decimals(ls, rs) == 0,
        _ => false,
    }
}

pub fn run_condition_step(
    step_def: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Value, String> {
    let when = step_def
        .get("when")
        .ok_or_else(|| "condition-invalid".to_string())?;
    let op = when
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| "condition-invalid".to_string())?;
    let left = resolve_operand(when.get("left").unwrap_or(&Value::Null), input, outputs)?;
    let matched = match op {
        "is-empty" => operand_is_empty(&left),
        "is-not-empty" => !operand_is_empty(&left),
        "eq" => {
            let right = resolve_operand(when.get("right").unwrap_or(&Value::Null), input, outputs)?;
            equal_operands(&left, &right)
        }
        "ne" => {
            let right = resolve_operand(when.get("right").unwrap_or(&Value::Null), input, outputs)?;
            !equal_operands(&left, &right)
        }
        "lt" => {
            let right = resolve_operand(when.get("right").unwrap_or(&Value::Null), input, outputs)?;
            order_operands(&left, &right)? < 0
        }
        "lte" => {
            let right = resolve_operand(when.get("right").unwrap_or(&Value::Null), input, outputs)?;
            order_operands(&left, &right)? <= 0
        }
        "gt" => {
            let right = resolve_operand(when.get("right").unwrap_or(&Value::Null), input, outputs)?;
            order_operands(&left, &right)? > 0
        }
        "gte" => {
            let right = resolve_operand(when.get("right").unwrap_or(&Value::Null), input, outputs)?;
            order_operands(&left, &right)? >= 0
        }
        _ => return Err("condition-invalid".to_string()),
    };
    let if_met = step_def
        .get("ifMet")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let otherwise = step_def
        .get("otherwise")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (ran, skipped) = if matched {
        (if_met, otherwise)
    } else {
        (otherwise, if_met)
    };
    Ok(json!({
        "matched": matched,
        "ran": ran,
        "skipped": skipped,
    }))
}

pub fn run_transform_step(
    step_def: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Value, String> {
    let fields = step_def
        .get("fields")
        .and_then(Value::as_object)
        .ok_or_else(|| "transform-invalid".to_string())?;
    let mut out = Map::new();
    for (k, expr) in fields {
        let resolved = resolve_value(expr, input, outputs)?;
        out.insert(k.clone(), resolved);
    }
    Ok(Value::Object(out))
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn build_code_command(
    language: &str,
    source: &str,
    input_json: &str,
) -> Result<(String, Vec<String>), String> {
    match language {
        "javascript" => Ok((
            "node".to_string(),
            vec![
                "-e".to_string(),
                JS_WRAPPER.to_string(),
                "--".to_string(),
                source.to_string(),
                input_json.to_string(),
            ],
        )),
        "typescript" => Ok((
            "node".to_string(),
            vec![
                "--input-type=commonjs-typescript".to_string(),
                "-e".to_string(),
                ts_wrapper(source),
                "--".to_string(),
                input_json.to_string(),
            ],
        )),
        "python" => Ok((
            "python3".to_string(),
            vec![
                "-c".to_string(),
                PY_WRAPPER.to_string(),
                source.to_string(),
                input_json.to_string(),
            ],
        )),
        "bash" => Ok((
            "bash".to_string(),
            vec![
                "-c".to_string(),
                format!("INPUT=$1\n{source}"),
                "step".to_string(),
                input_json.to_string(),
            ],
        )),
        _ => Err(format!("unsupported-code-language:{language}")),
    }
}

pub fn parse_code_step_output(
    language: &str,
    exit_code: i32,
    stdout: &str,
) -> Result<Value, String> {
    if exit_code != 0 {
        return Err("execution-failed".to_string());
    }
    if language == "bash" {
        let text = stdout.trim();
        return Ok(
            serde_json::from_str::<Value>(text).unwrap_or_else(|_| Value::String(text.to_string()))
        );
    }
    serde_json::from_str::<Value>(stdout).map_err(|_| "invalid-output".to_string())
}

#[derive(Deserialize)]
struct SpawnboxProfile {
    template: String,
}

#[derive(Deserialize)]
struct SpawnboxExecResp {
    #[serde(alias = "exitCode")]
    exit_code: Option<i32>,
    #[serde(default)]
    stdout: String,
    #[serde(default)]
    stderr: String,
}

const MANAGED_COMPUTER_TEMPLATE: &str = "tulipfarm-computer-429724cd9fb0757b";

fn resolve_spawnbox_template_candidates() -> Vec<String> {
    let mut out = Vec::new();
    let mut push_unique = |name: String| {
        if !name.is_empty() && !out.contains(&name) {
            out.push(name);
        }
    };
    if let Ok(raw) = std::env::var("SPAWNBOX_PROFILES")
        && let Ok(profiles) = serde_json::from_str::<Vec<SpawnboxProfile>>(&raw)
    {
        for profile in profiles {
            if profile.template == "tulipfarm-computer" {
                push_unique(MANAGED_COMPUTER_TEMPLATE.to_string());
            }
            push_unique(profile.template);
        }
    }
    if let Ok(raw) = std::env::var("SPAWNBOX_TEMPLATES")
        && let Ok(templates) = serde_json::from_str::<Vec<String>>(&raw)
    {
        for name in templates {
            push_unique(name);
        }
    }
    push_unique(MANAGED_COMPUTER_TEMPLATE.to_string());
    push_unique("tulipfarm-computer".to_string());
    push_unique("tulipfarm-runtime".to_string());
    out
}

fn spawnbox_template_is_ready(item: &Value) -> bool {
    if item
        .get("current_build")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        return true;
    }
    item.get("latest_build")
        .and_then(|b| b.get("state"))
        .and_then(Value::as_str)
        == Some("ready")
}

fn select_ready_spawnbox_templates(preferred: &[String], templates: &[Value]) -> Vec<String> {
    let ready_names: Vec<String> = templates
        .iter()
        .filter(|item| spawnbox_template_is_ready(item))
        .filter_map(|item| {
            item.get("name")
                .and_then(Value::as_str)
                .map(ToString::to_string)
        })
        .collect();
    let mut ordered = Vec::new();
    let mut push_unique = |name: String| {
        if !name.is_empty() && !ordered.contains(&name) {
            ordered.push(name);
        }
    };
    for cand in preferred {
        let prefix = format!("{cand}-");
        for name in &ready_names {
            if name == cand || name.starts_with(&prefix) {
                push_unique(name.clone());
            }
        }
    }
    for name in ready_names {
        push_unique(name);
    }
    ordered
}

#[allow(clippy::too_many_arguments)]
async fn execute_code_in_spawnbox(
    http: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    workspace_id: &str,
    run_id: &str,
    language: &str,
    source: &str,
    input_json: &str,
) -> Result<Value, String> {
    let api_base = format!("{}/v1", base_url.trim_end_matches('/'));
    let auth = format!("Bearer {api_key}");

    let preferred = resolve_spawnbox_template_candidates();
    let mut candidates = Vec::new();
    if let Ok(resp) = http
        .get(format!("{api_base}/templates"))
        .header("authorization", &auth)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        && resp.status().is_success()
        && let Ok(val) = resp.json::<Value>().await
        && let Some(arr) = val
            .get("templates")
            .and_then(Value::as_array)
            .or_else(|| val.as_array())
    {
        candidates = select_ready_spawnbox_templates(&preferred, arr);
    }
    for cand in preferred {
        if !candidates.contains(&cand) {
            candidates.push(cand);
        }
    }

    let mut created_opt: Option<Value> = None;
    let mut last_err = "spawnbox-no-template-available".to_string();
    for template in candidates {
        let create_body = json!({
            "template": template,
            "timeout_s": CODE_STEP_TIMEOUT_SECS + 30,
            "idle_pause_s": 0,
            "labels": {
                "tf_workspace": workspace_id,
                "tf_workflow_run": run_id,
            },
        });
        let created_resp = http
            .post(format!("{api_base}/sandboxes"))
            .header("authorization", &auth)
            .json(&create_body)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| format!("spawnbox-create-error: {e}"))?;
        let st = created_resp.status();
        if st.is_success() {
            let parsed: Value = created_resp
                .json()
                .await
                .map_err(|e| format!("spawnbox-create-json: {e}"))?;
            created_opt = Some(parsed);
            break;
        }
        let body = created_resp.text().await.unwrap_or_default();
        last_err = format!("spawnbox-create-http-{st}: {body}");
        if st.as_u16() == 409 || st.as_u16() == 404 {
            continue;
        }
        return Err(last_err);
    }
    let created = created_opt.ok_or(last_err)?;
    let sandbox_id = created
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "spawnbox-missing-sandbox-id".to_string())?
        .to_string();
    let mut state = created
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("starting")
        .to_string();

    let (program, args) = build_code_command(language, source, input_json)?;
    let cmd = std::iter::once(program)
        .chain(args)
        .map(|part| shell_quote(&part))
        .collect::<Vec<_>>()
        .join(" ");

    let exec_outcome = async {
        let mut polls = 0u32;
        while state != "running" && polls < 60 {
            if matches!(state.as_str(), "failed" | "deleted" | "stopped") {
                return Err(format!("spawnbox-sandbox-{state}"));
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
            polls += 1;
            let poll_resp = http
                .get(format!("{api_base}/sandboxes/{sandbox_id}"))
                .header("authorization", &auth)
                .timeout(Duration::from_secs(5))
                .send()
                .await
                .map_err(|e| format!("spawnbox-poll-error: {e}"))?;
            if poll_resp.status().is_success()
                && let Ok(v) = poll_resp.json::<Value>().await
                && let Some(s) = v.get("state").and_then(Value::as_str)
            {
                state = s.to_string();
            }
        }
        if state != "running" {
            return Err("spawnbox-start-timeout".to_string());
        }

        let exec_resp = http
            .post(format!("{api_base}/sandboxes/{sandbox_id}/exec"))
            .header("authorization", &auth)
            .json(&json!({ "cmd": cmd }))
            .timeout(Duration::from_secs(CODE_STEP_TIMEOUT_SECS))
            .send()
            .await
            .map_err(|e| format!("spawnbox-exec-error: {e}"))?;
        if !exec_resp.status().is_success() {
            let st = exec_resp.status();
            let body = exec_resp.text().await.unwrap_or_default();
            return Err(format!("spawnbox-exec-http-{st}: {body}"));
        }
        let parsed: SpawnboxExecResp = exec_resp
            .json()
            .await
            .map_err(|e| format!("spawnbox-exec-json: {e}"))?;
        let code = parsed.exit_code.unwrap_or(-1);
        if code != 0 {
            let stderr_preview: String = parsed.stderr.chars().take(400).collect();
            return Err(format!("execution-failed (exit {code}): {stderr_preview}"));
        }
        parse_code_step_output(language, code, &parsed.stdout)
    }
    .await;

    let _ = http
        .delete(format!("{api_base}/sandboxes/{sandbox_id}"))
        .header("authorization", &auth)
        .timeout(Duration::from_secs(5))
        .send()
        .await;

    exec_outcome
}

async fn execute_code_locally(
    language: &str,
    source: &str,
    input_json: &str,
) -> Result<Value, String> {
    let (program, args) = build_code_command(language, source, input_json)?;
    let child = tokio::process::Command::new(&program)
        .args(&args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("local-exec-spawn: {e}"))?;
    let output = tokio::time::timeout(
        Duration::from_secs(CODE_STEP_TIMEOUT_SECS),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| "deadline".to_string())?
    .map_err(|e| format!("local-exec-wait: {e}"))?;
    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    if code != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let preview: String = stderr.chars().take(400).collect();
        return Err(format!("execution-failed (exit {code}): {preview}"));
    }
    parse_code_step_output(language, code, &stdout)
}

async fn run_code_step(
    http: &reqwest::Client,
    workspace_id: &str,
    run_id: &str,
    step_def: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Value, String> {
    let language = step_def
        .get("language")
        .and_then(Value::as_str)
        .ok_or_else(|| "code-language-missing".to_string())?;
    let source = step_def
        .get("source")
        .and_then(Value::as_str)
        .ok_or_else(|| "code-source-missing".to_string())?;
    let step_input = resolve_value(
        step_def.get("input").unwrap_or(&Value::Null),
        input,
        outputs,
    )?;
    let input_json = serde_json::to_string(&step_input).map_err(|e| e.to_string())?;

    let spawnbox_url = std::env::var("SPAWNBOX_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let spawnbox_key = std::env::var("SPAWNBOX_API_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let (Some(url), Some(key)) = (spawnbox_url, spawnbox_key) {
        execute_code_in_spawnbox(
            http,
            &url,
            &key,
            workspace_id,
            run_id,
            language,
            source,
            &input_json,
        )
        .await
    } else {
        execute_code_locally(language, source, &input_json).await
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_slack_message_step(
    rt: &WorkspaceRuntime,
    http: &reqwest::Client,
    ws_str: &str,
    run_id: Uuid,
    step_id: &str,
    step_def: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Value, String> {
    let dest_raw = step_def
        .get("destinationId")
        .and_then(Value::as_str)
        .ok_or_else(|| "slack-destination-missing".to_string())?;
    let dest_id = Uuid::parse_str(dest_raw).map_err(|_| "slack-destination-invalid".to_string())?;
    let text = resolve_slack_text(step_def.get("text").unwrap_or(&Value::Null), input, outputs)?;
    if text.is_empty() || text.chars().count() > 4000 {
        return Err("slack-message-text-invalid".to_string());
    }

    let integration_keyring = load_integration_keyring_from_env();
    let slack_keyring = load_slack_keyring_from_env();

    let dest_row = rt
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let dests = qualified(&tx.schema, "tf_slack_destinations");
                    let installs = qualified(&tx.schema, "tf_slack_installations");
                    let sql = format!(
                        "SELECT d.channel, d.enabled, i.id, i.generation, i.state, i.bot_credential \
                         FROM {dests} d JOIN {installs} i ON i.id = d.installation_id \
                         WHERE d.id = $1"
                    );
                    let row = tx.tx.query_opt(&sql, &[&dest_id]).await?;
                    Ok(row.map(|r| {
                        (
                            r.get::<_, String>(0),
                            r.get::<_, bool>(1),
                            r.get::<_, Uuid>(2),
                            r.get::<_, i32>(3),
                            r.get::<_, String>(4),
                            r.get::<_, Value>(5),
                        )
                    }))
                })
            },
        )
        .await
        .map_err(|e| format!("slack-lookup-error: {e}"))?;

    let Some((channel, enabled, install_id, install_gen, install_status, bot_cred)) = dest_row
    else {
        return Err("slack-destination-not-found".to_string());
    };
    if !enabled {
        return Err("slack-destination-disabled".to_string());
    }
    if install_status != "active" {
        return Err(format!("slack-installation-{install_status}"));
    }
    let bot_token = decrypt_slack_bot_token(
        integration_keyring.as_ref(),
        slack_keyring.as_ref(),
        ws_str,
        install_id,
        install_gen,
        &bot_cred,
    )
    .map_err(|e| format!("slack-credential-decrypt: {e}"))?;
    let api_base_raw = std::env::var("SLACK_API_BASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "https://slack.com/api".to_string());
    let api_base = api_base_raw.trim_end_matches('/');

    let resp = http
        .post(format!("{api_base}/chat.postMessage"))
        .bearer_auth(&bot_token)
        .json(&json!({
            "channel": channel,
            "text": text,
        }))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("slack-post-error: {e}"))?;

    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("slack-response-json: {e}"))?;
    if !body.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let err_code = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown_error");
        return Err(format!("slack-post-failed:{err_code}"));
    }
    let ts = body
        .get("ts")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let action_id = deterministic_action_id(run_id, step_id);
    Ok(json!({
        "provider": "slack",
        "actionId": action_id.to_string(),
        "status": "sent",
        "sentMessageTs": ts,
    }))
}

async fn run_http_step(
    http: &reqwest::Client,
    step_def: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Value, String> {
    let method_str = step_def
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .to_ascii_uppercase();
    let method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|_| "http-method-invalid".to_string())?;
    let url_val = resolve_value(step_def.get("url").unwrap_or(&Value::Null), input, outputs)?;
    let url = url_val
        .as_str()
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .ok_or_else(|| "http-url-invalid".to_string())?
        .to_string();

    let mut req = http.request(method, &url).timeout(Duration::from_secs(20));
    if let Some(headers) = step_def.get("headers").and_then(Value::as_object) {
        for (k, v_expr) in headers {
            let v = resolve_value(v_expr, input, outputs)?;
            let s = match v {
                Value::String(s) => s,
                other => other.to_string(),
            };
            req = req.header(k, s);
        }
    }
    if let Some(body_expr) = step_def.get("body") {
        let body_val = resolve_value(body_expr, input, outputs)?;
        if !body_val.is_null() {
            req = req.json(&body_val);
        }
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("http-request-error: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("http-response-error: {e}"))?;
    let parsed_body = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text));
    Ok(json!({
        "status": status,
        "body": parsed_body,
    }))
}

async fn run_decide_step(
    http: &reqwest::Client,
    step_def: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Value, String> {
    let prompt_val = resolve_value(
        step_def.get("prompt").unwrap_or(&Value::Null),
        input,
        outputs,
    )?;
    let prompt_text = match prompt_val {
        Value::String(s) => s,
        other => other.to_string(),
    };
    let requested_model = step_def.get("model").and_then(Value::as_str);
    let route = resolve_model_route(requested_model, false).map_err(|e| e.to_string())?;
    let req = LlmRequest {
        route: route.clone(),
        system: step_def
            .get("system")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        messages: vec![LlmMessage::user(prompt_text)],
        tools: Vec::new(),
        max_output_tokens: route.max_output_tokens,
        temperature: None,
        stream: false,
        timeout_ms: 45_000,
    };
    let resp = invoke_llm(http, &req).await.map_err(|e| e.to_string())?;
    Ok(json!({
        "text": resp.text,
        "model": if resp.model.is_empty() { route.model } else { resp.model },
    }))
}

#[allow(clippy::too_many_arguments)]
async fn run_agent_step(
    rt: &WorkspaceRuntime,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    ws_str: &str,
    run_id: Uuid,
    run_user_id: &str,
    ordinal: i32,
    step_id: &str,
    step_def: &Value,
    existing_output: Option<&Value>,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Option<Value>, String> {
    let existing_task_id = existing_output
        .and_then(|o| o.get("taskId"))
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok());

    let task_id = if let Some(tid) = existing_task_id {
        tid
    } else {
        let agent_id_raw = step_def
            .get("agentId")
            .and_then(Value::as_str)
            .ok_or_else(|| "agent-id-missing".to_string())?;
        let agent_id = Uuid::parse_str(agent_id_raw).map_err(|_| "agent-id-invalid".to_string())?;
        let prompt_val = resolve_value(
            step_def.get("prompt").unwrap_or(&Value::Null),
            input,
            outputs,
        )?;
        let mut prompt_text = match prompt_val {
            Value::String(s) if !s.trim().is_empty() => s.trim().to_string(),
            _ => return Err("agent-prompt-invalid".to_string()),
        };
        if let Some(ctx_expr) = step_def.get("context") {
            let ctx = resolve_value(ctx_expr, input, outputs)?;
            let ctx_str = serde_json::to_string_pretty(&ctx).unwrap_or_default();
            prompt_text = format!("{prompt_text}\n\nContext:\n```json\n{ctx_str}\n```");
        } else if step_def.get("triggerContext").and_then(Value::as_bool) == Some(true) {
            let ctx_str = serde_json::to_string_pretty(input).unwrap_or_default();
            prompt_text = format!("{prompt_text}\n\nContext:\n```json\n{ctx_str}\n```");
        }
        let activation_override = step_def
            .get("activationId")
            .and_then(Value::as_str)
            .and_then(|s| Uuid::parse_str(s).ok());
        let limits = step_def.get("limits").cloned().unwrap_or_else(|| {
            json!({
                "toolCalls": 100,
                "activeMilliseconds": 300000,
                "credits": 100
            })
        });
        let user_id_owned = run_user_id.to_string();
        let step_id_owned = step_id.to_string();
        let new_task_id = Uuid::new_v4();
        let flow_id = Uuid::new_v4();

        rt.transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let members = qualified(&tx.schema, "tf_memberships");
                    let acts = qualified(&tx.schema, "tf_agent_activations");
                    let tasks = qualified(&tx.schema, "tf_agent_tasks");
                    let msgs = qualified(&tx.schema, "tf_agent_task_messages");
                    let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                    let runs = qualified(&tx.schema, "tf_workflow_runs");

                    let mem_row = tx
                        .tx
                        .query_opt(
                            &format!("SELECT id FROM {members} WHERE user_id = $1 LIMIT 1"),
                            &[&user_id_owned],
                        )
                        .await?
                        .or(tx
                            .tx
                            .query_opt(&format!("SELECT id FROM {members} ORDER BY created_at ASC LIMIT 1"), &[])
                            .await?);
                    let Some(mem_row) = mem_row else {
                        return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "agent-owner-membership-not-found".to_string(),
                        ));
                    };
                    let owner_membership_id: Uuid = mem_row.get(0);

                    let act_row = if let Some(act_id) = activation_override {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, definition_revision FROM {acts} \
                                     WHERE id = $1 AND agent_id = $2 AND revoked_at IS NULL"
                                ),
                                &[&act_id, &agent_id],
                            )
                            .await?
                    } else {
                        tx.tx
                            .query_opt(
                                &format!(
                                    "SELECT id, definition_revision FROM {acts} \
                                     WHERE agent_id = $1 AND revoked_at IS NULL \
                                     ORDER BY activated_at DESC LIMIT 1"
                                ),
                                &[&agent_id],
                            )
                            .await?
                    };
                    let Some(act_row) = act_row else {
                        return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "activation-unavailable".to_string(),
                        ));
                    };
                    let activation_id: Uuid = act_row.get(0);
                    let def_rev: String = act_row.get(1);

                    let skills = json!([]);
                    let scope = json!([]);
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {tasks} \
                                 (id, owner_user_id, owner_membership_id, agent_id, activation_id, definition_revision, skills, scope, limits, flow_id, generation, status) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, 'pending')"
                            ),
                            &[
                                &new_task_id,
                                &user_id_owned,
                                &owner_membership_id,
                                &agent_id,
                                &activation_id,
                                &def_rev,
                                &skills,
                                &scope,
                                &limits,
                                &flow_id,
                            ],
                        )
                        .await?;

                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {msgs} (task_id, sequence, role, text) VALUES ($1, 0, 'user', $2)"
                            ),
                            &[&new_task_id, &prompt_text],
                        )
                        .await?;

                    let step_out = json!({ "taskId": new_task_id.to_string() });
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {steps_tbl} (run_id, step_id, ordinal, status, output) \
                                 VALUES ($1, $2, $3, 'waiting', $4) \
                                 ON CONFLICT (run_id, step_id) DO UPDATE SET status = 'waiting', output = EXCLUDED.output"
                            ),
                            &[&run_id, &step_id_owned, &ordinal, &step_out],
                        )
                        .await?;
                    tx.tx
                        .execute(
                            &format!("UPDATE {runs} SET status = 'waiting' WHERE id = $1"),
                            &[&run_id],
                        )
                        .await?;
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| e.to_string())?;

        new_task_id
    };

    let task_input = AgentTaskStepInput {
        workspace_id: ws_str.to_string(),
        task_id: task_id.to_string(),
    };
    let step_res = process_agent_task_step(Some(rt), http, object_store, &task_input)
        .await
        .map_err(|e| e.to_string())?;

    if matches!(step_res.status.as_str(), "completed" | "done") {
        let final_text = rt
            .transaction(
                ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let msgs = qualified(&tx.schema, "tf_agent_task_messages");
                        let row = tx
                            .tx
                            .query_opt(
                                &format!(
                                    "SELECT text FROM {msgs} WHERE task_id = $1 AND role = 'agent' \
                                     ORDER BY sequence DESC LIMIT 1"
                                ),
                                &[&task_id],
                            )
                            .await?;
                        Ok(row.map(|r| r.get::<_, String>(0)).unwrap_or_default())
                    })
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        return Ok(Some(json!({
            "taskId": task_id.to_string(),
            "result": final_text,
        })));
    }

    Ok(None)
}

fn field_column_ident(field_id: &str) -> Result<String, String> {
    let parsed = Uuid::parse_str(field_id).map_err(|_| "table-field-unavailable".to_string())?;
    Ok(quote_ident(&format!("f_{}", parsed.simple())))
}

pub fn coerce_table_field_value(
    field: &FieldDefinition,
    raw: &Value,
) -> Result<Option<Value>, String> {
    if raw.is_null() {
        return Ok(None);
    }
    if let Some(obj) = raw.as_object()
        && obj.get("kind").and_then(Value::as_str).is_some()
    {
        return Ok(Some(raw.clone()));
    }
    match &field.spec {
        FieldSpec::Text { .. } => {
            let s = match raw {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                _ => return Err("table-input-invalid".to_string()),
            };
            Ok(Some(json!({ "kind": "text", "value": s })))
        }
        FieldSpec::Numeric { .. } => {
            let s = match raw {
                Value::Number(n) => n.to_string(),
                Value::String(s) if is_valid_decimal(s) => s.clone(),
                _ => return Err("table-input-invalid".to_string()),
            };
            Ok(Some(json!({ "kind": "numeric", "value": s })))
        }
        FieldSpec::Boolean {} => {
            let b = raw
                .as_bool()
                .ok_or_else(|| "table-input-invalid".to_string())?;
            Ok(Some(json!({ "kind": "boolean", "value": b })))
        }
        FieldSpec::Date {} => {
            let s = raw
                .as_str()
                .ok_or_else(|| "table-input-invalid".to_string())?;
            Ok(Some(json!({ "kind": "date", "value": s })))
        }
        FieldSpec::Timestamp {} => {
            let s = raw
                .as_str()
                .ok_or_else(|| "table-input-invalid".to_string())?;
            Ok(Some(json!({ "kind": "timestamp", "value": s })))
        }
        FieldSpec::SingleSelect { options } => {
            let s = raw
                .as_str()
                .ok_or_else(|| "table-input-invalid".to_string())?;
            let opt = options
                .iter()
                .find(|o| o.id == s || o.label.eq_ignore_ascii_case(s))
                .ok_or_else(|| "table-input-invalid".to_string())?;
            Ok(Some(json!({ "kind": "single-select", "optionId": opt.id })))
        }
        FieldSpec::MultiSelect { options } => {
            let arr = raw
                .as_array()
                .ok_or_else(|| "table-input-invalid".to_string())?;
            let mut ids = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .ok_or_else(|| "table-input-invalid".to_string())?;
                let opt = options
                    .iter()
                    .find(|o| o.id == s || o.label.eq_ignore_ascii_case(s))
                    .ok_or_else(|| "table-input-invalid".to_string())?;
                ids.push(Value::String(opt.id.clone()));
            }
            Ok(Some(json!({ "kind": "multi-select", "optionIds": ids })))
        }
        _ => Err("table-field-unavailable".to_string()),
    }
}

fn push_table_param(
    params: &mut Vec<Box<dyn ToSql + Sync + Send>>,
    field: &FieldDefinition,
    typed: Option<&Value>,
) -> Result<String, String> {
    let Some(val) = typed else {
        return Ok("NULL".to_string());
    };
    match &field.spec {
        FieldSpec::Text { .. } => {
            let s = val
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| "table-input-invalid".to_string())?;
            params.push(Box::new(s.to_string()));
            Ok(format!("${}", params.len()))
        }
        FieldSpec::Numeric { .. } => {
            let s = val
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| "table-input-invalid".to_string())?;
            params.push(Box::new(s.to_string()));
            Ok(format!("(${}::text)::numeric", params.len()))
        }
        FieldSpec::Boolean {} => {
            let b = val
                .get("value")
                .and_then(Value::as_bool)
                .ok_or_else(|| "table-input-invalid".to_string())?;
            params.push(Box::new(b));
            Ok(format!("${}", params.len()))
        }
        FieldSpec::Date {} => {
            let s = val
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| "table-input-invalid".to_string())?;
            params.push(Box::new(s.to_string()));
            Ok(format!("(${}::text)::date", params.len()))
        }
        FieldSpec::Timestamp {} => {
            let s = val
                .get("value")
                .and_then(Value::as_str)
                .ok_or_else(|| "table-input-invalid".to_string())?;
            params.push(Box::new(s.to_string()));
            Ok(format!("(${}::text)::timestamptz", params.len()))
        }
        FieldSpec::SingleSelect { .. } => {
            let id = val
                .get("optionId")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| "table-input-invalid".to_string())?;
            params.push(Box::new(id));
            Ok(format!("${}", params.len()))
        }
        FieldSpec::MultiSelect { .. } => {
            let ids: Vec<Uuid> = val
                .get("optionIds")
                .and_then(Value::as_array)
                .ok_or_else(|| "table-input-invalid".to_string())?
                .iter()
                .map(|v| {
                    v.as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or_else(|| "table-input-invalid".to_string())
                })
                .collect::<Result<Vec<_>, _>>()?;
            params.push(Box::new(ids));
            Ok(format!("${}::uuid[]", params.len()))
        }
        _ => Err("table-field-unavailable".to_string()),
    }
}

fn decode_row_field(field: &FieldDefinition, row: &tokio_postgres::Row, idx: usize) -> Value {
    match &field.spec {
        FieldSpec::Text { .. } => row
            .try_get::<_, Option<String>>(idx)
            .ok()
            .flatten()
            .map(|v| json!({ "kind": "text", "value": v }))
            .unwrap_or(Value::Null),
        FieldSpec::Numeric { .. } => row
            .try_get::<_, Option<String>>(idx)
            .ok()
            .flatten()
            .map(|v| json!({ "kind": "numeric", "value": v }))
            .unwrap_or(Value::Null),
        FieldSpec::Boolean {} => row
            .try_get::<_, Option<bool>>(idx)
            .ok()
            .flatten()
            .map(|v| json!({ "kind": "boolean", "value": v }))
            .unwrap_or(Value::Null),
        FieldSpec::Date {} => row
            .try_get::<_, Option<String>>(idx)
            .ok()
            .flatten()
            .map(|v| json!({ "kind": "date", "value": v }))
            .unwrap_or(Value::Null),
        FieldSpec::Timestamp {} => row
            .try_get::<_, Option<String>>(idx)
            .ok()
            .flatten()
            .map(|v| json!({ "kind": "timestamp", "value": v }))
            .unwrap_or(Value::Null),
        FieldSpec::SingleSelect { .. } => row
            .try_get::<_, Option<Uuid>>(idx)
            .ok()
            .flatten()
            .map(|v| json!({ "kind": "single-select", "optionId": v.to_string() }))
            .unwrap_or(Value::Null),
        FieldSpec::MultiSelect { .. } => row
            .try_get::<_, Option<Vec<Uuid>>>(idx)
            .ok()
            .flatten()
            .map(|ids| {
                json!({
                    "kind": "multi-select",
                    "optionIds": ids.into_iter().map(|u| u.to_string()).collect::<Vec<_>>()
                })
            })
            .unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_table_step(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    run_id: Uuid,
    run_user_id: &str,
    kind: &str,
    step_def: &Value,
    input: &Value,
    outputs: &HashMap<String, Value>,
) -> Result<Value, String> {
    let table_id_raw = step_def
        .get("tableId")
        .and_then(Value::as_str)
        .ok_or_else(|| "table-unavailable".to_string())?;
    let table_id = Uuid::parse_str(table_id_raw).map_err(|_| "table-unavailable".to_string())?;
    let kind_owned = kind.to_string();
    let user_id_owned = run_user_id.to_string();

    let resolved_fields: BTreeMap<String, Value> =
        if let Some(fields_obj) = step_def.get("fields").and_then(Value::as_object) {
            let mut map = BTreeMap::new();
            for (fid, expr) in fields_obj {
                map.insert(fid.clone(), resolve_value(expr, input, outputs)?);
            }
            map
        } else {
            BTreeMap::new()
        };

    let resolved_row_ref = if kind == "update-row" {
        Some(resolve_value(
            step_def.get("row").unwrap_or(&Value::Null),
            input,
            outputs,
        )?)
    } else {
        None
    };

    let resolved_filters: Vec<(String, String, Option<Value>)> = if kind == "find-rows" {
        let mut out = Vec::new();
        if let Some(arr) = step_def.get("filters").and_then(Value::as_array) {
            for f in arr {
                let fid = f
                    .get("fieldId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "table-field-unavailable".to_string())?
                    .to_string();
                let op = f
                    .get("op")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "table-input-invalid".to_string())?
                    .to_string();
                let val = if let Some(v_expr) = f.get("value") {
                    Some(resolve_value(v_expr, input, outputs)?)
                } else {
                    None
                };
                out.push((fid, op, val));
            }
        }
        out
    } else {
        Vec::new()
    };
    let find_limit = step_def
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(50)
        .clamp(1, 200);

    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let cat = qualified_table(&tx.schema, "tf_table_catalog");
                let gens = qualified_table(&tx.schema, "tf_table_generations");
                let sel = format!(
                    "SELECT c.maintenance, g.id, g.physical_table, g.definition \
                     FROM {cat} c JOIN {gens} g ON g.table_id = c.id AND g.state = 'active' \
                     WHERE c.id = $1"
                );
                let Some(row) = tx.tx.query_opt(&sel, &[&table_id]).await? else {
                    return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                        "table-unavailable".to_string(),
                    ));
                };
                let maintenance: bool = row.get(0);
                if maintenance {
                    return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                        "table-unavailable".to_string(),
                    ));
                }
                let generation_id: Uuid = row.get(1);
                let physical_table: String = row.get(2);
                let def_val: Value = row.get(3);
                let definition: TableDefinition = serde_json::from_value(def_val).map_err(|e| {
                    tulipfarm_workspace_storage::StorageError::InvalidInput(format!(
                        "table-definition-invalid: {e}"
                    ))
                })?;
                let phys = qualified_table(&tx.schema, &physical_table);

                if kind_owned == "find-rows" {
                    let mut select_cols = vec!["id".to_string(), "token".to_string()];
                    let mut readable_fields: Vec<&FieldDefinition> = Vec::new();
                    for f in &definition.fields {
                        let col = field_column_ident(&f.id).map_err(|e| {
                            tulipfarm_workspace_storage::StorageError::InvalidInput(e)
                        })?;
                        let expr = match &f.spec {
                            FieldSpec::Numeric { .. }
                            | FieldSpec::Date {}
                            | FieldSpec::Timestamp {} => format!("{col}::text"),
                            _ => col,
                        };
                        select_cols.push(expr);
                        readable_fields.push(f);
                    }
                    let mut where_clauses: Vec<String> = Vec::new();
                    let mut params: Vec<Box<dyn ToSql + Sync + Send>> = Vec::new();
                    for (fid, op, val_opt) in &resolved_filters {
                        let Some(field) = definition.fields.iter().find(|f| f.id == *fid) else {
                            return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                                "table-field-unavailable".to_string(),
                            ));
                        };
                        let col = field_column_ident(&field.id).map_err(|e| {
                            tulipfarm_workspace_storage::StorageError::InvalidInput(e)
                        })?;
                        match op.as_str() {
                            "is-empty" => where_clauses.push(format!("{col} IS NULL")),
                            "is-not-empty" => where_clauses.push(format!("{col} IS NOT NULL")),
                            "eq" | "ne" | "gt" | "gte" | "lt" | "lte" => {
                                let raw = val_opt.as_ref().unwrap_or(&Value::Null);
                                let typed = coerce_table_field_value(field, raw).map_err(|e| {
                                    tulipfarm_workspace_storage::StorageError::InvalidInput(e)
                                })?;
                                let sql_op = match op.as_str() {
                                    "eq" => "=",
                                    "ne" => "<>",
                                    "gt" => ">",
                                    "gte" => ">=",
                                    "lt" => "<",
                                    _ => "<=",
                                };
                                let placeholder =
                                    push_table_param(&mut params, field, typed.as_ref()).map_err(
                                        tulipfarm_workspace_storage::StorageError::InvalidInput,
                                    )?;
                                where_clauses.push(format!("{col} {sql_op} {placeholder}"));
                            }
                            "contains" => {
                                let s = val_opt
                                    .as_ref()
                                    .and_then(Value::as_str)
                                    .unwrap_or_default();
                                params.push(Box::new(format!("%{s}%")));
                                where_clauses.push(format!("{col} ILIKE ${}", params.len()));
                            }
                            _ => {
                                return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                                    "table-input-invalid".to_string(),
                                ));
                            }
                        }
                    }
                    let limit_plus = find_limit + 1;
                    params.push(Box::new(limit_plus));
                    let where_sql = if where_clauses.is_empty() {
                        String::new()
                    } else {
                        format!("WHERE {}", where_clauses.join(" AND "))
                    };
                    let sql = format!(
                        "SELECT {} FROM {phys} {where_sql} ORDER BY id ASC LIMIT ${}",
                        select_cols.join(", "),
                        params.len()
                    );
                    let refs: Vec<&(dyn ToSql + Sync)> = params
                        .iter()
                        .map(|p| &**p as &(dyn ToSql + Sync))
                        .collect();
                    let rows = tx.tx.query(&sql, &refs).await?;
                    let more = rows.len() as i64 > find_limit;
                    let mut out_rows = Vec::new();
                    for r in rows.into_iter().take(find_limit as usize) {
                        let rec_id: Uuid = r.get(0);
                        let tok: Uuid = r.get(1);
                        let mut vals = Map::new();
                        for (i, field) in readable_fields.iter().enumerate() {
                            let decoded = decode_row_field(field, &r, i + 2);
                            if !decoded.is_null() {
                                vals.insert(field.id.clone(), decoded);
                            }
                        }
                        out_rows.push(json!({
                            "recordId": rec_id.to_string(),
                            "token": tok.to_string(),
                            "values": Value::Object(vals),
                        }));
                    }
                    return Ok(json!({
                        "tableId": table_id.to_string(),
                        "rows": out_rows,
                        "more": more,
                    }));
                }

                let mut typed_fields: BTreeMap<String, Option<Value>> = BTreeMap::new();
                for (fid, raw) in &resolved_fields {
                    let Some(field) = definition.fields.iter().find(|f| f.id == *fid) else {
                        return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "table-field-unavailable".to_string(),
                        ));
                    };
                    let coerced = coerce_table_field_value(field, raw).map_err(|e| {
                        tulipfarm_workspace_storage::StorageError::InvalidInput(e)
                    })?;
                    typed_fields.insert(fid.clone(), coerced);
                }

                let new_token = Uuid::new_v4();
                let mut field_ids: Vec<String> = typed_fields.keys().cloned().collect();
                field_ids.sort();
                let mut versions_map = Map::new();
                for fid in &field_ids {
                    versions_map.insert(fid.clone(), Value::String(new_token.to_string()));
                }
                let versions_json = Value::Object(versions_map);
                let ident_rel = qualified_table(&tx.schema, "tf_table_identities");
                let vers_rel = qualified_table(&tx.schema, "tf_table_generation_versions");
                let hist_rel = qualified_table(&tx.schema, "tf_table_row_history_data");
                let actor_json = json!({
                    "kind": "workflow",
                    "runId": run_id.to_string(),
                    "userId": user_id_owned,
                });

                if kind_owned == "create-row" {
                    let record_id = Uuid::new_v4();
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {ident_rel} AS i(table_id,row_id,token,live,incarnation,field_versions) \
                                 VALUES($1,$2,$3,true,$3,$4) \
                                 ON CONFLICT(table_id,row_id) DO UPDATE SET \
                                   token = EXCLUDED.token, live = true, \
                                   field_versions = i.field_versions || EXCLUDED.field_versions, \
                                   updated_at = clock_timestamp()"
                            ),
                            &[&table_id, &record_id, &new_token, &versions_json],
                        )
                        .await?;

                    let mut cols = vec!["id".to_string(), "token".to_string()];
                    let mut placeholders = vec!["$1".to_string(), "$2".to_string()];
                    let mut params: Vec<Box<dyn ToSql + Sync + Send>> =
                        vec![Box::new(record_id), Box::new(new_token)];
                    let mut stored_values = Map::new();
                    for (fid, typed_opt) in &typed_fields {
                        let Some(field) = definition.fields.iter().find(|f| f.id == *fid) else {
                            continue;
                        };
                        let col = field_column_ident(&field.id).map_err(|e| {
                            tulipfarm_workspace_storage::StorageError::InvalidInput(e)
                        })?;
                        let ph = push_table_param(&mut params, field, typed_opt.as_ref())
                            .map_err(tulipfarm_workspace_storage::StorageError::InvalidInput)?;
                        cols.push(col);
                        placeholders.push(ph);
                        if let Some(tv) = typed_opt {
                            stored_values.insert(fid.clone(), tv.clone());
                        }
                    }
                    let ins_sql = format!(
                        "INSERT INTO {phys} ({}) VALUES ({})",
                        cols.join(", "),
                        placeholders.join(", ")
                    );
                    let refs: Vec<&(dyn ToSql + Sync)> = params
                        .iter()
                        .map(|p| &**p as &(dyn ToSql + Sync))
                        .collect();
                    tx.tx.execute(&ins_sql, &refs).await?;

                    let hist_id = Uuid::new_v4();
                    let written_uuids: Vec<Uuid> = field_ids
                        .iter()
                        .filter_map(|s| Uuid::parse_str(s).ok())
                        .collect();
                    let stored_val = Value::Object(stored_values);
                    let before_val: Option<Value> = None;
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {hist_rel}(id,table_id,row_id,generation_id,token,actor,operation,field_ids,values,before_values) \
                                 VALUES($1,$2,$3,$4,$5,$6,'create',$7,$8,$9)"
                            ),
                            &[
                                &hist_id,
                                &table_id,
                                &record_id,
                                &generation_id,
                                &new_token,
                                &actor_json,
                                &written_uuids,
                                &stored_val,
                                &before_val,
                            ],
                        )
                        .await?;

                    return Ok(json!({
                        "operation": "created",
                        "tableId": table_id.to_string(),
                        "recordId": record_id.to_string(),
                        "token": new_token.to_string(),
                        "fieldIds": field_ids,
                    }));
                }

                let row_ref = resolved_row_ref.ok_or_else(|| {
                    tulipfarm_workspace_storage::StorageError::InvalidInput(
                        "table-input-invalid".to_string(),
                    )
                })?;
                if let Some(ref_tid) = row_ref.get("tableId").and_then(Value::as_str)
                    && ref_tid != table_id.to_string()
                {
                    return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                        "table-input-invalid".to_string(),
                    ));
                }
                let record_id = row_ref
                    .get("recordId")
                    .and_then(Value::as_str)
                    .and_then(|s| Uuid::parse_str(s).ok())
                    .ok_or_else(|| {
                        tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "table-input-invalid".to_string(),
                        )
                    })?;
                let expected_token = row_ref
                    .get("token")
                    .and_then(Value::as_str)
                    .and_then(|s| Uuid::parse_str(s).ok())
                    .ok_or_else(|| {
                        tulipfarm_workspace_storage::StorageError::InvalidInput(
                            "table-input-invalid".to_string(),
                        )
                    })?;

                let tok_row = tx
                    .tx
                    .query_opt(
                        &format!("SELECT token FROM {phys} WHERE id = $1 FOR UPDATE"),
                        &[&record_id],
                    )
                    .await?;
                let Some(tok_row) = tok_row else {
                    return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                        "record-not-found".to_string(),
                    ));
                };
                let current_token: Uuid = tok_row.get(0);
                if current_token != expected_token {
                    return Err(tulipfarm_workspace_storage::StorageError::InvalidInput(
                        "stale-token".to_string(),
                    ));
                }

                tx.tx
                    .execute(
                        &format!(
                            "UPDATE {ident_rel} AS i SET \
                             token = $3, \
                             field_versions = COALESCE((SELECT v.field_versions FROM {vers_rel} v WHERE v.generation_id = $5 AND v.row_id = i.row_id AND v.base_token = i.token), i.field_versions) || $4, \
                             updated_at = clock_timestamp() \
                             WHERE i.table_id = $1 AND i.row_id = $2"
                        ),
                        &[&table_id, &record_id, &new_token, &versions_json, &generation_id],
                    )
                    .await?;

                let mut sets = vec!["token = $1".to_string()];
                let mut params: Vec<Box<dyn ToSql + Sync + Send>> = vec![Box::new(new_token)];
                let mut stored_values = Map::new();
                for (fid, typed_opt) in &typed_fields {
                    let Some(field) = definition.fields.iter().find(|f| f.id == *fid) else {
                        continue;
                    };
                    let col = field_column_ident(&field.id).map_err(|e| {
                        tulipfarm_workspace_storage::StorageError::InvalidInput(e)
                    })?;
                    let ph = push_table_param(&mut params, field, typed_opt.as_ref())
                        .map_err(tulipfarm_workspace_storage::StorageError::InvalidInput)?;
                    sets.push(format!("{col} = {ph}"));
                    if let Some(tv) = typed_opt {
                        stored_values.insert(fid.clone(), tv.clone());
                    }
                }
                params.push(Box::new(record_id));
                let upd_sql = format!(
                    "UPDATE {phys} SET {} WHERE id = ${}",
                    sets.join(", "),
                    params.len()
                );
                let refs: Vec<&(dyn ToSql + Sync)> = params
                    .iter()
                    .map(|p| &**p as &(dyn ToSql + Sync))
                    .collect();
                tx.tx.execute(&upd_sql, &refs).await?;

                let hist_id = Uuid::new_v4();
                let written_uuids: Vec<Uuid> = field_ids
                    .iter()
                    .filter_map(|s| Uuid::parse_str(s).ok())
                    .collect();
                let stored_val = Value::Object(stored_values);
                let before_val: Option<Value> = None;
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {hist_rel}(id,table_id,row_id,generation_id,token,actor,operation,field_ids,values,before_values) \
                             VALUES($1,$2,$3,$4,$5,$6,'update',$7,$8,$9)"
                        ),
                        &[
                            &hist_id,
                            &table_id,
                            &record_id,
                            &generation_id,
                            &new_token,
                            &actor_json,
                            &written_uuids,
                            &stored_val,
                            &before_val,
                        ],
                    )
                    .await?;

                Ok(json!({
                    "operation": "updated",
                    "tableId": table_id.to_string(),
                    "recordId": record_id.to_string(),
                    "token": new_token.to_string(),
                    "fieldIds": field_ids,
                }))
            })
        },
    )
    .await
    .map_err(|e| e.to_string())
}

async fn record_step_completed(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    run_id: Uuid,
    step_id: &str,
    ordinal: i32,
    output: Value,
) -> Result<(), AgentActivityError> {
    let sid = step_id.to_string();
    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                let runs = qualified(&tx.schema, "tf_workflow_runs");
                let sql = format!(
                    "INSERT INTO {steps_tbl} (run_id, step_id, ordinal, status, output) VALUES ($1, $2, $3, 'completed', $4) \
                     ON CONFLICT (run_id, step_id) DO UPDATE SET status = 'completed', output = EXCLUDED.output"
                );
                tx.tx.execute(&sql, &[&run_id, &sid, &ordinal, &output]).await?;
                tx.tx
                    .execute(
                        &format!("UPDATE {runs} SET status = 'running' WHERE id = $1"),
                        &[&run_id],
                    )
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))
}

async fn mark_run_failed(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    run_id: Uuid,
    _step_id: &str,
    _ordinal: i32,
    error: &str,
) -> Result<(), AgentActivityError> {
    let err_owned = error.to_string();
    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let runs = qualified(&tx.schema, "tf_workflow_runs");
                tx.tx
                    .execute(
                        &format!("UPDATE {runs} SET status = 'failed', error = $2 WHERE id = $1"),
                        &[&run_id, &err_owned],
                    )
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))
}

async fn mark_run_completed(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    run_id: Uuid,
) -> Result<(), AgentActivityError> {
    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let runs = qualified(&tx.schema, "tf_workflow_runs");
                tx.tx
                    .execute(
                        &format!("UPDATE {runs} SET status = 'completed' WHERE id = $1"),
                        &[&run_id],
                    )
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| AgentActivityError::Storage(e.to_string()))
}

type RecordedStepRow = (String, i32, String, Option<Value>, Option<DateTime<Utc>>);
type LoadedRunState = (String, String, Value, Value, Value, Vec<RecordedStepRow>);

pub async fn advance_business_workflow(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    input: &BusinessWorkflowInput,
) -> Result<AdvanceWorkflowResult, AgentActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let run_id = parse_uuid("runId", &input.run_id)?;
    let Some(rt) = runtime else {
        return Err(AgentActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let state: Option<LoadedRunState> = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let runs = qualified(&tx.schema, "tf_workflow_runs");
                    let revs = qualified(&tx.schema, "tf_workflow_revisions");
                    let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                    let members = qualified(&tx.schema, "tf_memberships");

                    let sel = format!(
                        "SELECT r.status, COALESCE(m.user_id::text, ''), r.input, v.definition, r.trigger_id, r.request_key \
                         FROM {runs} r \
                         JOIN {revs} v ON v.workflow_id = r.workflow_id AND v.id = r.revision \
                         LEFT JOIN {members} m ON m.id = r.membership_id \
                         WHERE r.id = $1 FOR UPDATE OF r"
                    );
                    let Some(row) = tx.tx.query_opt(&sel, &[&run_id]).await? else {
                        return Ok(None);
                    };
                    let status: String = row.get(0);
                    let user_id: String = row.get(1);
                    let run_input: Value = row.get(2);
                    let definition: Value = row.get(3);
                    let trigger_id: Option<String> = row.get(4);
                    let request_key: String = row.get(5);
                    let trigger_kind = request_key
                        .split(':')
                        .next()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("manual");
                    let started_by = json!({
                        "triggerId": trigger_id,
                        "kind": trigger_kind,
                    });

                    if matches!(status.as_str(), "completed" | "failed" | "cancelled" | "blocked") {
                        return Ok(Some((
                            status,
                            user_id,
                            run_input,
                            definition,
                            started_by,
                            Vec::new(),
                        )));
                    }
                    if status == "queued" {
                        tx.tx
                            .execute(
                                &format!("UPDATE {runs} SET status = 'running' WHERE id = $1"),
                                &[&run_id],
                            )
                            .await?;
                    }

                    let step_rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT step_id, ordinal, status, output, due_at \
                                 FROM {steps_tbl} WHERE run_id = $1 ORDER BY ordinal ASC"
                            ),
                            &[&run_id],
                        )
                        .await?;
                    let recorded: Vec<RecordedStepRow> = step_rows
                        .into_iter()
                        .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3), r.get(4)))
                        .collect();

                    Ok(Some((
                        "running".to_string(),
                        user_id,
                        run_input,
                        definition,
                        started_by,
                        recorded,
                    )))
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;

    let Some((status, run_user_id, run_input, definition, started_by, recorded_steps)) = state
    else {
        return Ok(AdvanceWorkflowResult::done());
    };

    if matches!(
        status.as_str(),
        "completed" | "failed" | "cancelled" | "blocked"
    ) {
        return Ok(AdvanceWorkflowResult::done());
    }

    let steps = definition
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut outputs: HashMap<String, Value> = HashMap::new();
    let trigger_val = json!({
        "id": started_by.get("triggerId").cloned().unwrap_or(Value::Null),
        "kind": started_by.get("kind").cloned().unwrap_or_else(|| Value::String("manual".to_string())),
    });
    outputs.insert(RUN_TRIGGER_KEY.to_string(), trigger_val);

    let mut waiting_map: HashMap<String, (Option<Value>, Option<DateTime<Utc>>)> = HashMap::new();
    for (sid, _, st, out, due) in &recorded_steps {
        if st == "completed" {
            outputs.insert(sid.clone(), out.clone().unwrap_or(Value::Null));
        } else if st == "waiting" {
            waiting_map.insert(sid.clone(), (out.clone(), *due));
        }
    }

    let Some((ordinal, step_id, step_def)) = next_step(&steps, &outputs) else {
        mark_run_completed(rt, &ws_str, run_id).await?;
        return Ok(AdvanceWorkflowResult::done());
    };

    let kind = step_def
        .get("kind")
        .or_else(|| step_def.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");

    if matches!(kind, "wait" | "delay" | "wait-until") {
        let now = Utc::now();
        if let Some((_, due_opt)) = waiting_map.get(&step_id) {
            if let Some(due) = due_opt
                && *due > now
            {
                let remaining_ms = (*due - now).num_milliseconds().max(1_000) as u64;
                return Ok(AdvanceWorkflowResult::wait_ms(remaining_ms));
            }
            record_step_completed(
                rt,
                &ws_str,
                run_id,
                &step_id,
                ordinal as i32,
                json!({ "waited": true }),
            )
            .await?;
            return Ok(AdvanceWorkflowResult::cont());
        }
        let due_at = if kind == "wait-until" {
            match resolve_value(
                step_def.get("at").unwrap_or(&Value::Null),
                &run_input,
                &outputs,
            ) {
                Ok(val) => {
                    match parse_instant_ms(&val).and_then(DateTime::<Utc>::from_timestamp_millis) {
                        Some(dt) => dt,
                        None => {
                            mark_run_failed(
                                rt,
                                &ws_str,
                                run_id,
                                &step_id,
                                ordinal as i32,
                                "wait-until-invalid",
                            )
                            .await?;
                            return Ok(AdvanceWorkflowResult::done());
                        }
                    }
                }
                Err(e) => {
                    mark_run_failed(rt, &ws_str, run_id, &step_id, ordinal as i32, &e).await?;
                    return Ok(AdvanceWorkflowResult::done());
                }
            }
        } else {
            let delay_secs = step_def
                .get("seconds")
                .or_else(|| step_def.get("delaySeconds"))
                .and_then(Value::as_i64)
                .unwrap_or(60)
                .clamp(1, 2_592_000);
            now + chrono::Duration::seconds(delay_secs)
        };
        if due_at <= now {
            record_step_completed(
                rt,
                &ws_str,
                run_id,
                &step_id,
                ordinal as i32,
                json!({ "waited": true }),
            )
            .await?;
            return Ok(AdvanceWorkflowResult::cont());
        }
        let remaining_ms = (due_at - now).num_milliseconds().max(1_000) as u64;
        let sid_clone = step_id.clone();
        rt.transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let runs = qualified(&tx.schema, "tf_workflow_runs");
                    let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {steps_tbl} (run_id, step_id, ordinal, status, due_at) \
                                 VALUES ($1, $2, $3, 'waiting', $4) \
                                 ON CONFLICT (run_id, step_id) DO UPDATE SET status = 'waiting', due_at = EXCLUDED.due_at"
                            ),
                            &[&run_id, &sid_clone, &(ordinal as i32), &due_at],
                        )
                        .await?;
                    tx.tx
                        .execute(
                            &format!("UPDATE {runs} SET status = 'waiting' WHERE id = $1"),
                            &[&run_id],
                        )
                        .await?;
                    Ok(())
                })
            },
        )
        .await
        .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
        return Ok(AdvanceWorkflowResult::wait_ms(remaining_ms));
    }

    if kind == "human" {
        if !waiting_map.contains_key(&step_id) {
            let prompt_text = step_def
                .get("prompt")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let timeout_secs = step_def
                .get("timeoutSeconds")
                .and_then(Value::as_i64)
                .unwrap_or(86_400)
                .clamp(60, 2_592_000);
            let due_at = Utc::now() + chrono::Duration::seconds(timeout_secs);
            let sid_clone = step_id.clone();
            rt.transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let runs = qualified(&tx.schema, "tf_workflow_runs");
                        let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {steps_tbl} (run_id, step_id, ordinal, status, prompt, due_at) \
                                     VALUES ($1, $2, $3, 'waiting', $4, $5) \
                                     ON CONFLICT (run_id, step_id) DO UPDATE SET status = 'waiting'"
                                ),
                                &[&run_id, &sid_clone, &(ordinal as i32), &prompt_text, &due_at],
                            )
                            .await?;
                        tx.tx
                            .execute(
                                &format!("UPDATE {runs} SET status = 'waiting' WHERE id = $1"),
                                &[&run_id],
                            )
                            .await?;
                        Ok(())
                    })
                },
            )
            .await
            .map_err(|e| AgentActivityError::Storage(e.to_string()))?;
        }
        return Ok(AdvanceWorkflowResult::wait_ms(300_000));
    }

    if kind == "agent" {
        let existing_out = waiting_map.get(&step_id).and_then(|(o, _)| o.as_ref());
        match run_agent_step(
            rt,
            http,
            object_store,
            &ws_str,
            run_id,
            &run_user_id,
            ordinal as i32,
            &step_id,
            &step_def,
            existing_out,
            &run_input,
            &outputs,
        )
        .await
        {
            Ok(Some(out)) => {
                record_step_completed(rt, &ws_str, run_id, &step_id, ordinal as i32, out).await?;
                return Ok(AdvanceWorkflowResult::cont());
            }
            Ok(None) => {
                return Ok(AdvanceWorkflowResult::wait_ms(2_000));
            }
            Err(err_msg) => {
                mark_run_failed(rt, &ws_str, run_id, &step_id, ordinal as i32, &err_msg).await?;
                return Ok(AdvanceWorkflowResult::done());
            }
        }
    }

    let step_result: Result<Value, String> = match kind {
        "condition" => run_condition_step(&step_def, &run_input, &outputs),
        "transform" => run_transform_step(&step_def, &run_input, &outputs),
        "code" => {
            run_code_step(
                http,
                &ws_str,
                &run_id.to_string(),
                &step_def,
                &run_input,
                &outputs,
            )
            .await
        }
        "coding" => {
            let sid_insert = step_id.clone();
            let _ = rt
                .transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                            let _ = tx
                                .tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {steps_tbl} (run_id, step_id, ordinal, status)
                                         VALUES ($1, $2, $3, 'running')
                                         ON CONFLICT (run_id, step_id) DO NOTHING"
                                    ),
                                    &[&run_id, &sid_insert, &(ordinal as i32)],
                                )
                                .await;
                            Ok(())
                        })
                    },
                )
                .await;
            let coding_input = crate::activities::coding_apps::WorkflowCodingStepInput {
                workspace_id: ws_str.clone(),
                workflow_run_id: run_id.to_string(),
                step_id: step_id.clone(),
            };
            match crate::activities::coding_apps::execute_workflow_coding_step(
                Some(rt),
                http,
                &coding_input,
            )
            .await
            {
                Ok(()) => {
                    let sid_read = step_id.clone();
                    let out = rt
                        .transaction(
                            &ws_str,
                            COMMON_COMPATIBILITY,
                            WorkspaceAccess::Shared,
                            move |tx| {
                                Box::pin(async move {
                                    let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                                    let row = tx
                                        .tx
                                        .query_opt(
                                            &format!(
                                                "SELECT output FROM {steps_tbl} WHERE run_id = $1 AND step_id = $2"
                                            ),
                                            &[&run_id, &sid_read],
                                        )
                                        .await?;
                                    Ok(row
                                        .and_then(|r| r.get::<_, Option<Value>>(0))
                                        .unwrap_or_else(|| json!({ "ok": true })))
                                })
                            },
                        )
                        .await
                        .unwrap_or_else(|_| json!({ "ok": true }));
                    Ok(out)
                }
                Err(err) => Err(format!("coding-step-failed:{err}")),
            }
        }
        "slack-message" => {
            run_slack_message_step(
                rt, http, &ws_str, run_id, &step_id, &step_def, &run_input, &outputs,
            )
            .await
        }
        "find-rows" | "create-row" | "update-row" => {
            run_table_step(
                rt,
                &ws_str,
                run_id,
                &run_user_id,
                kind,
                &step_def,
                &run_input,
                &outputs,
            )
            .await
        }
        "http" => run_http_step(http, &step_def, &run_input, &outputs).await,
        "decide" => run_decide_step(http, &step_def, &run_input, &outputs).await,
        other => Err(format!("unsupported-workflow-step:{other}")),
    };

    match step_result {
        Ok(output) => {
            outputs.insert(step_id.clone(), output.clone());
            record_step_completed(rt, &ws_str, run_id, &step_id, ordinal as i32, output).await?;
            if next_step(&steps, &outputs).is_none() {
                mark_run_completed(rt, &ws_str, run_id).await?;
                Ok(AdvanceWorkflowResult::done())
            } else {
                Ok(AdvanceWorkflowResult::cont())
            }
        }
        Err(err_msg) => {
            mark_run_failed(rt, &ws_str, run_id, &step_id, ordinal as i32, &err_msg).await?;
            Ok(AdvanceWorkflowResult::done())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_ready_spawnbox_templates_skips_unbuilt_and_prefers_ready_managed() {
        let preferred = vec![
            "tulipfarm-runtime".to_string(),
            "tulipfarm-computer".to_string(),
        ];
        let templates = vec![
            json!({ "name": "tulipfarm-runtime", "current_build": null }),
            json!({ "name": "tulipfarm-computer-429724cd9fb0757b", "current_build": "bld_1" }),
            json!({ "name": "other-ready", "current_build": "bld_2" }),
        ];
        let selected = select_ready_spawnbox_templates(&preferred, &templates);
        assert_eq!(
            selected,
            vec![
                "tulipfarm-computer-429724cd9fb0757b".to_string(),
                "other-ready".to_string(),
            ]
        );
    }

    #[test]
    fn resolve_value_handles_literal_input_step_and_trigger() {
        let input = json!({ "user": { "name": "Ada" }, "items": ["a", "b"] });
        let mut outputs = HashMap::new();
        outputs.insert(
            "run_checks".to_string(),
            json!({ "status": "ok", "count": 3 }),
        );
        outputs.insert(
            RUN_TRIGGER_KEY.to_string(),
            json!({ "id": "trig-1", "kind": "schedule" }),
        );

        assert_eq!(
            resolve_value(&json!({ "kind": "literal", "value": 42 }), &input, &outputs).unwrap(),
            json!(42)
        );
        assert_eq!(
            resolve_value(
                &json!({ "kind": "input", "path": ["user", "name"] }),
                &input,
                &outputs
            )
            .unwrap(),
            json!("Ada")
        );
        assert_eq!(
            resolve_value(
                &json!({ "kind": "step", "step": "run_checks", "path": ["status"] }),
                &input,
                &outputs
            )
            .unwrap(),
            json!("ok")
        );
        assert_eq!(
            resolve_value(
                &json!({ "kind": "trigger", "path": ["kind"] }),
                &input,
                &outputs
            )
            .unwrap(),
            json!("schedule")
        );
        assert!(
            resolve_value(
                &json!({ "kind": "step", "step": "run_checks", "path": ["missing"] }),
                &input,
                &outputs
            )
            .is_err()
        );
    }

    #[test]
    fn resolve_slack_text_interpolates_template() {
        let input = json!({});
        let mut outputs = HashMap::new();
        outputs.insert(
            "run_checks".to_string(),
            json!({ "failed": 2, "summary": "API latency high" }),
        );
        let text = json!({
            "kind": "template",
            "template": "Alert ({{ count }}): {{ msg }}",
            "values": {
                "count": { "kind": "step", "step": "run_checks", "path": ["failed"] },
                "msg": { "kind": "step", "step": "run_checks", "path": ["summary"] }
            }
        });
        assert_eq!(
            resolve_slack_text(&text, &input, &outputs).unwrap(),
            "Alert (2): API latency high"
        );
    }

    #[test]
    fn condition_and_next_step_branch_gating() {
        let steps = vec![
            json!({ "id": "check", "kind": "code" }),
            json!({
                "id": "branch",
                "kind": "condition",
                "when": {
                    "left": { "kind": "step", "step": "check", "path": ["ok"] },
                    "op": "eq",
                    "right": { "kind": "literal", "value": false }
                },
                "ifMet": ["notify"],
                "otherwise": ["log_ok"]
            }),
            json!({ "id": "notify", "kind": "slack-message" }),
            json!({ "id": "log_ok", "kind": "create-row" }),
        ];

        let mut outputs = HashMap::new();
        outputs.insert("check".to_string(), json!({ "ok": false }));
        let cond_out = run_condition_step(&steps[1], &json!({}), &outputs).unwrap();
        assert_eq!(cond_out["matched"], json!(true));
        outputs.insert("branch".to_string(), cond_out);

        let (_, next_id, _) = next_step(&steps, &outputs).unwrap();
        assert_eq!(next_id, "notify");

        outputs.insert("notify".to_string(), json!({ "status": "sent" }));
        assert!(next_step(&steps, &outputs).is_none());
    }

    #[test]
    fn condition_handles_typed_numeric_and_dates() {
        let mut outputs = HashMap::new();
        outputs.insert(
            "s1".to_string(),
            json!({
                "amount": { "kind": "numeric", "value": "12.50" },
                "date": { "kind": "date", "value": "2026-12-01" }
            }),
        );
        let cond = json!({
            "id": "c1",
            "kind": "condition",
            "when": {
                "left": { "kind": "step", "step": "s1", "path": ["amount"] },
                "op": "gt",
                "right": { "kind": "literal", "value": 9.99 }
            },
            "ifMet": [],
            "otherwise": []
        });
        assert_eq!(
            run_condition_step(&cond, &json!({}), &outputs).unwrap()["matched"],
            json!(true)
        );
    }

    #[test]
    fn parse_code_step_output_handles_json_and_bash_text() {
        assert_eq!(
            parse_code_step_output("javascript", 0, "{\"ok\":true}").unwrap(),
            json!({ "ok": true })
        );
        assert_eq!(
            parse_code_step_output("bash", 0, "hello world\n").unwrap(),
            json!("hello world")
        );
        assert!(parse_code_step_output("python", 1, "{}").is_err());
    }
}
