use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tulipfarm_config::model_catalog::{RawModel, RawModelCatalog, load_model_catalog};

#[derive(Debug, Error)]
pub enum LlmError {
    #[error("no configured LLM provider key for model '{0}'")]
    NoConfiguredModel(String),
    #[error("LLM HTTP transport error: {0}")]
    Transport(String),
    #[error("LLM provider rate limited (HTTP {status}): {body}")]
    RateLimited { status: u16, body: String },
    #[error("LLM provider error (HTTP {status}): {body}")]
    ProviderStatus { status: u16, body: String },
    #[error("invalid LLM response: {0}")]
    InvalidResponse(String),
}

impl LlmError {
    pub fn is_transient(&self) -> bool {
        match self {
            Self::Transport(_) | Self::RateLimited { .. } => true,
            Self::ProviderStatus { status, .. } => {
                matches!(*status, 408 | 429 | 500 | 502 | 503 | 504 | 529)
            }
            Self::NoConfiguredModel(_) | Self::InvalidResponse(_) => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LlmWireFormat {
    Anthropic,
    OpenAiChat,
    AzureOpenAi,
    Gemini,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedLlmRoute {
    pub family_id: String,
    pub provider: String,
    pub wire_format: LlmWireFormat,
    pub model: String,
    pub endpoint: String,
    pub api_key: String,
    pub max_output_tokens: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmToolDef {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<LlmToolCall>,
}

impl LlmMessage {
    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: "user".to_string(),
            content: content.into(),
            tool_call_id: None,
            tool_calls: Vec::new(),
        }
    }

    pub fn assistant(content: impl Into<String>, tool_calls: Vec<LlmToolCall>) -> Self {
        Self {
            role: "assistant".to_string(),
            content: content.into(),
            tool_call_id: None,
            tool_calls,
        }
    }

    pub fn tool_result(tool_call_id: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: "tool".to_string(),
            content: content.into(),
            tool_call_id: Some(tool_call_id.into()),
            tool_calls: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

impl LlmUsage {
    pub fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens)
    }

    pub fn add(&mut self, other: &Self) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(other.cache_read_tokens);
        self.cache_write_tokens = self
            .cache_write_tokens
            .saturating_add(other.cache_write_tokens);
    }
}

#[derive(Debug, Clone)]
pub struct LlmRequest {
    pub route: ResolvedLlmRoute,
    pub system: Option<String>,
    pub messages: Vec<LlmMessage>,
    pub tools: Vec<LlmToolDef>,
    pub max_output_tokens: u32,
    pub temperature: Option<f32>,
    pub stream: bool,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmResponse {
    pub text: String,
    pub tool_calls: Vec<LlmToolCall>,
    pub stop_reason: String,
    pub usage: LlmUsage,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event: String,
    pub data: String,
}

fn provider_env_var(provider: &str, catalog: &RawModelCatalog) -> Option<String> {
    if let Some(entry) = catalog.providers.get(provider)
        && let Some(env_var) = &entry.api_key_env
    {
        return Some(env_var.clone());
    }
    let ptype = catalog
        .providers
        .get(provider)
        .map(|p| p.provider_type.as_str())
        .unwrap_or(provider);
    let var = match ptype {
        "anthropic" => "ANTHROPIC_API_KEY",
        "openai" => "OPENAI_API_KEY",
        "xai" => "XAI_API_KEY",
        "google" | "gemini" => "GEMINI_API_KEY",
        "openrouter" => "OPENROUTER_API_KEY",
        "azure" => "AZURE_FOUNDRY_API_KEY",
        _ => return None,
    };
    Some(var.to_string())
}

fn provider_wire_format_and_endpoint<F>(
    provider: &str,
    model: &str,
    catalog: &RawModelCatalog,
    env_lookup: &F,
) -> Option<(LlmWireFormat, String)>
where
    F: Fn(&str) -> Option<String>,
{
    let entry = catalog.providers.get(provider);
    let ptype = entry.map(|p| p.provider_type.as_str()).unwrap_or(provider);
    match ptype {
        "azure" => {
            let endpoint_var = entry
                .and_then(|p| p.endpoint_env.as_deref())
                .unwrap_or("AZURE_FOUNDRY_ENDPOINT");
            let base = env_lookup(endpoint_var)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())?;
            Some((
                LlmWireFormat::AzureOpenAi,
                format!("{}/openai/v1/chat/completions", base.trim_end_matches('/')),
            ))
        }
        "anthropic" => {
            let base = env_lookup("ANTHROPIC_BASE_URL")
                .unwrap_or_else(|| "https://api.anthropic.com".to_string());
            Some((
                LlmWireFormat::Anthropic,
                format!("{}/v1/messages", base.trim_end_matches('/')),
            ))
        }
        "openai" => {
            let base = env_lookup("OPENAI_BASE_URL")
                .unwrap_or_else(|| "https://api.openai.com".to_string());
            Some((
                LlmWireFormat::OpenAiChat,
                format!("{}/v1/chat/completions", base.trim_end_matches('/')),
            ))
        }
        "xai" => {
            let base = env_lookup("XAI_BASE_URL").unwrap_or_else(|| "https://api.x.ai".to_string());
            Some((
                LlmWireFormat::OpenAiChat,
                format!("{}/v1/chat/completions", base.trim_end_matches('/')),
            ))
        }
        "openrouter" => {
            let base = env_lookup("OPENROUTER_BASE_URL")
                .unwrap_or_else(|| "https://openrouter.ai/api".to_string());
            Some((
                LlmWireFormat::OpenAiChat,
                format!("{}/v1/chat/completions", base.trim_end_matches('/')),
            ))
        }
        "google" | "gemini" => {
            let base = env_lookup("GEMINI_BASE_URL")
                .unwrap_or_else(|| "https://generativelanguage.googleapis.com".to_string());
            Some((
                LlmWireFormat::Gemini,
                format!(
                    "{}/v1beta/models/{model}:generateContent",
                    base.trim_end_matches('/')
                ),
            ))
        }
        _ => None,
    }
}

fn resolve_from_model<F>(
    model: &RawModel,
    catalog: &RawModelCatalog,
    env_lookup: &F,
) -> Option<ResolvedLlmRoute>
where
    F: Fn(&str) -> Option<String>,
{
    if model.paused {
        return None;
    }
    for route in &model.routes {
        let Some(env_var) = provider_env_var(&route.provider, catalog) else {
            continue;
        };
        let Some(api_key) = env_lookup(&env_var).filter(|v| !v.trim().is_empty()) else {
            continue;
        };
        let Some((wire_format, endpoint)) =
            provider_wire_format_and_endpoint(&route.provider, &route.model, catalog, env_lookup)
        else {
            continue;
        };
        return Some(ResolvedLlmRoute {
            family_id: model.id.clone(),
            provider: route.provider.clone(),
            wire_format,
            model: route.model.clone(),
            endpoint,
            api_key,
            max_output_tokens: 4096,
        });
    }
    None
}

pub fn resolve_model_route_with_env<F>(
    requested_family: Option<&str>,
    prefer_fast: bool,
    env_lookup: F,
) -> Result<ResolvedLlmRoute, LlmError>
where
    F: Fn(&str) -> Option<String>,
{
    let catalog = load_model_catalog();
    if let Some(family) = requested_family.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = catalog.models.iter().find(|m| m.id == family)
            && let Some(route) = resolve_from_model(found, &catalog, &env_lookup)
        {
            return Ok(route);
        }
        for model in &catalog.models {
            if model.routes.iter().any(|r| r.model == family)
                && let Some(route) = resolve_from_model(model, &catalog, &env_lookup)
            {
                return Ok(route);
            }
        }
    }

    if prefer_fast {
        for fast_id in ["claude-haiku", "gpt-5-mini", "grok-fast", "gemini-flash"] {
            if let Some(found) = catalog.models.iter().find(|m| m.id == fast_id)
                && let Some(route) = resolve_from_model(found, &catalog, &env_lookup)
            {
                return Ok(route);
            }
        }
    }

    if let Some(default_model) = catalog.models.iter().find(|m| m.default)
        && let Some(route) = resolve_from_model(default_model, &catalog, &env_lookup)
    {
        return Ok(route);
    }

    for model in &catalog.models {
        if let Some(route) = resolve_from_model(model, &catalog, &env_lookup) {
            return Ok(route);
        }
    }

    if let Some(api_key) = env_lookup("OPENAI_API_KEY").filter(|v| !v.trim().is_empty()) {
        let base =
            env_lookup("OPENAI_BASE_URL").unwrap_or_else(|| "https://api.openai.com".to_string());
        let model = requested_family
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("gpt-4o-mini")
            .to_string();
        return Ok(ResolvedLlmRoute {
            family_id: model.clone(),
            provider: "openai".to_string(),
            wire_format: LlmWireFormat::OpenAiChat,
            model,
            endpoint: format!("{}/v1/chat/completions", base.trim_end_matches('/')),
            api_key,
            max_output_tokens: 4096,
        });
    }

    if let Some(api_key) = env_lookup("ANTHROPIC_API_KEY").filter(|v| !v.trim().is_empty()) {
        let base = env_lookup("ANTHROPIC_BASE_URL")
            .unwrap_or_else(|| "https://api.anthropic.com".to_string());
        let model = requested_family
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("claude-sonnet-4-5")
            .to_string();
        return Ok(ResolvedLlmRoute {
            family_id: model.clone(),
            provider: "anthropic".to_string(),
            wire_format: LlmWireFormat::Anthropic,
            model,
            endpoint: format!("{}/v1/messages", base.trim_end_matches('/')),
            api_key,
            max_output_tokens: 4096,
        });
    }

    Err(LlmError::NoConfiguredModel(
        requested_family.unwrap_or("default").to_string(),
    ))
}

pub fn resolve_model_route(
    requested_family: Option<&str>,
    prefer_fast: bool,
) -> Result<ResolvedLlmRoute, LlmError> {
    resolve_model_route_with_env(requested_family, prefer_fast, |k| std::env::var(k).ok())
}

pub fn build_openai_request_body(req: &LlmRequest) -> Value {
    let mut messages = Vec::new();
    if let Some(sys) = &req.system
        && !sys.trim().is_empty()
    {
        messages.push(json!({ "role": "system", "content": sys }));
    }
    for msg in &req.messages {
        if msg.role == "tool" {
            messages.push(json!({
                "role": "tool",
                "tool_call_id": msg.tool_call_id.as_deref().unwrap_or("call_0"),
                "content": msg.content,
            }));
        } else if msg.role == "assistant" && !msg.tool_calls.is_empty() {
            let calls: Vec<Value> = msg
                .tool_calls
                .iter()
                .map(|tc| {
                    json!({
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": serde_json::to_string(&tc.arguments).unwrap_or_else(|_| "{}".to_string()),
                        }
                    })
                })
                .collect();
            messages.push(json!({
                "role": "assistant",
                "content": if msg.content.is_empty() { Value::Null } else { Value::String(msg.content.clone()) },
                "tool_calls": calls,
            }));
        } else {
            messages.push(json!({
                "role": msg.role,
                "content": msg.content,
            }));
        }
    }

    let mut body = json!({
        "model": req.route.model,
        "messages": messages,
        "max_completion_tokens": req.max_output_tokens,
    });
    if let Some(temp) = req.temperature {
        body["temperature"] = json!(temp);
    }
    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema,
                    }
                })
            })
            .collect();
        body["tools"] = Value::Array(tools);
        body["tool_choice"] = Value::String("auto".to_string());
    }
    if req.stream {
        body["stream"] = Value::Bool(true);
        body["stream_options"] = json!({ "include_usage": true });
    }
    body
}

pub fn build_anthropic_request_body(req: &LlmRequest) -> Value {
    let mut messages = Vec::new();
    for msg in &req.messages {
        if msg.role == "tool" {
            messages.push(json!({
                "role": "user",
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": msg.tool_call_id.as_deref().unwrap_or("call_0"),
                    "content": msg.content,
                }]
            }));
        } else if msg.role == "assistant" && !msg.tool_calls.is_empty() {
            let mut blocks = Vec::new();
            if !msg.content.is_empty() {
                blocks.push(json!({ "type": "text", "text": msg.content }));
            }
            for tc in &msg.tool_calls {
                blocks.push(json!({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.name,
                    "input": tc.arguments,
                }));
            }
            messages.push(json!({ "role": "assistant", "content": blocks }));
        } else {
            let role = if msg.role == "assistant" {
                "assistant"
            } else {
                "user"
            };
            messages.push(json!({
                "role": role,
                "content": msg.content,
            }));
        }
    }

    let mut body = json!({
        "model": req.route.model,
        "max_tokens": req.max_output_tokens,
        "messages": messages,
    });
    if let Some(sys) = &req.system
        && !sys.trim().is_empty()
    {
        body["system"] = Value::String(sys.clone());
    }
    if let Some(temp) = req.temperature {
        body["temperature"] = json!(temp);
    }
    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": t.input_schema,
                })
            })
            .collect();
        body["tools"] = Value::Array(tools);
    }
    if req.stream {
        body["stream"] = Value::Bool(true);
    }
    body
}

pub fn build_gemini_request_body(req: &LlmRequest) -> Value {
    let mut contents = Vec::new();
    for msg in &req.messages {
        let role = if msg.role == "assistant" {
            "model"
        } else {
            "user"
        };
        contents.push(json!({
            "role": role,
            "parts": [{ "text": msg.content }],
        }));
    }
    let mut body = json!({
        "contents": contents,
        "generationConfig": {
            "maxOutputTokens": req.max_output_tokens,
        }
    });
    if let Some(temp) = req.temperature {
        body["generationConfig"]["temperature"] = json!(temp);
    }
    if let Some(sys) = &req.system
        && !sys.trim().is_empty()
    {
        body["systemInstruction"] = json!({
            "parts": [{ "text": sys }],
        });
    }
    body
}

pub fn parse_sse_frames(raw: &str) -> Vec<SseEvent> {
    let mut events = Vec::new();
    let mut event_name = String::new();
    let mut data_lines: Vec<String> = Vec::new();

    for raw_line in raw.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            if !data_lines.is_empty() {
                events.push(SseEvent {
                    event: if event_name.is_empty() {
                        "message".to_string()
                    } else {
                        std::mem::take(&mut event_name)
                    },
                    data: data_lines.join("\n"),
                });
                data_lines.clear();
            } else {
                event_name.clear();
            }
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        let (field, val) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => event_name = val.to_string(),
            "data" => data_lines.push(val.to_string()),
            _ => {}
        }
    }
    if !data_lines.is_empty() {
        events.push(SseEvent {
            event: if event_name.is_empty() {
                "message".to_string()
            } else {
                event_name
            },
            data: data_lines.join("\n"),
        });
    }
    events
}

pub fn parse_openai_response(body: &Value) -> Result<LlmResponse, LlmError> {
    let choice = body
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .ok_or_else(|| LlmError::InvalidResponse("missing choices[0]".to_string()))?;
    let message = choice
        .get("message")
        .ok_or_else(|| LlmError::InvalidResponse("missing choices[0].message".to_string()))?;
    let text = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let mut tool_calls = Vec::new();
    if let Some(arr) = message.get("tool_calls").and_then(Value::as_array) {
        for (idx, item) in arr.iter().enumerate() {
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("call_{idx}"));
            let func = item.get("function").unwrap_or(&Value::Null);
            let name = func
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let args_raw = func
                .get("arguments")
                .and_then(Value::as_str)
                .unwrap_or("{}");
            let arguments = serde_json::from_str(args_raw).unwrap_or_else(|_| json!({}));
            if !name.is_empty() {
                tool_calls.push(LlmToolCall {
                    id,
                    name,
                    arguments,
                });
            }
        }
    }
    let stop_reason = choice
        .get("finish_reason")
        .and_then(Value::as_str)
        .unwrap_or("stop")
        .to_string();
    let usage = parse_openai_usage(body.get("usage"));
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(LlmResponse {
        text,
        tool_calls,
        stop_reason,
        usage,
        model,
    })
}

fn parse_openai_usage(usage_val: Option<&Value>) -> LlmUsage {
    let Some(u) = usage_val else {
        return LlmUsage::default();
    };
    LlmUsage {
        input_tokens: u.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0),
        output_tokens: u
            .get("completion_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_read_tokens: u
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_write_tokens: 0,
    }
}

pub fn parse_openai_sse(events: &[SseEvent]) -> Result<LlmResponse, LlmError> {
    let mut text = String::new();
    let mut stop_reason = "stop".to_string();
    let mut usage = LlmUsage::default();
    let mut model = String::new();
    let mut pending_tools: HashMap<usize, (String, String, String)> = HashMap::new();

    for ev in events {
        let trimmed = ev.data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(err) = val.get("error") {
            return Err(LlmError::ProviderStatus {
                status: 500,
                body: err.to_string(),
            });
        }
        if model.is_empty()
            && let Some(m) = val.get("model").and_then(Value::as_str)
        {
            model = m.to_string();
        }
        if val.get("usage").is_some_and(Value::is_object) {
            usage = parse_openai_usage(val.get("usage"));
        }
        if let Some(choice) = val
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
        {
            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                stop_reason = reason.to_string();
            }
            if let Some(delta) = choice.get("delta") {
                if let Some(chunk) = delta.get("content").and_then(Value::as_str) {
                    text.push_str(chunk);
                }
                if let Some(tc_arr) = delta.get("tool_calls").and_then(Value::as_array) {
                    for tc in tc_arr {
                        let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let entry = pending_tools.entry(idx).or_insert_with(|| {
                            (format!("call_{idx}"), String::new(), String::new())
                        });
                        if let Some(id) = tc.get("id").and_then(Value::as_str)
                            && !id.is_empty()
                        {
                            entry.0 = id.to_string();
                        }
                        if let Some(name) = tc.pointer("/function/name").and_then(Value::as_str) {
                            entry.1.push_str(name);
                        }
                        if let Some(args) =
                            tc.pointer("/function/arguments").and_then(Value::as_str)
                        {
                            entry.2.push_str(args);
                        }
                    }
                }
            }
        }
    }

    let mut indices: Vec<usize> = pending_tools.keys().copied().collect();
    indices.sort_unstable();
    let mut tool_calls = Vec::new();
    for idx in indices {
        if let Some((id, name, args_raw)) = pending_tools.remove(&idx)
            && !name.is_empty()
        {
            let arguments = if args_raw.trim().is_empty() {
                json!({})
            } else {
                serde_json::from_str(&args_raw).unwrap_or_else(|_| json!({}))
            };
            tool_calls.push(LlmToolCall {
                id,
                name,
                arguments,
            });
        }
    }

    Ok(LlmResponse {
        text,
        tool_calls,
        stop_reason,
        usage,
        model,
    })
}

pub fn parse_anthropic_response(body: &Value) -> Result<LlmResponse, LlmError> {
    let content = body
        .get("content")
        .and_then(Value::as_array)
        .ok_or_else(|| LlmError::InvalidResponse("missing Anthropic content array".to_string()))?;
    let mut text = String::new();
    let mut tool_calls = Vec::new();
    for block in content {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    text.push_str(t);
                }
            }
            Some("tool_use") => {
                let id = block
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("tool_0")
                    .to_string();
                let name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let arguments = block.get("input").cloned().unwrap_or_else(|| json!({}));
                if !name.is_empty() {
                    tool_calls.push(LlmToolCall {
                        id,
                        name,
                        arguments,
                    });
                }
            }
            _ => {}
        }
    }
    let stop_reason = body
        .get("stop_reason")
        .and_then(Value::as_str)
        .unwrap_or("end_turn")
        .to_string();
    let usage = parse_anthropic_usage(body.get("usage"));
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(LlmResponse {
        text,
        tool_calls,
        stop_reason,
        usage,
        model,
    })
}

fn parse_anthropic_usage(usage_val: Option<&Value>) -> LlmUsage {
    let Some(u) = usage_val else {
        return LlmUsage::default();
    };
    LlmUsage {
        input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
        output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
        cache_read_tokens: u
            .get("cache_read_input_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_write_tokens: u
            .get("cache_creation_input_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
    }
}

pub fn parse_anthropic_sse(events: &[SseEvent]) -> Result<LlmResponse, LlmError> {
    let mut text = String::new();
    let mut stop_reason = "end_turn".to_string();
    let mut usage = LlmUsage::default();
    let mut model = String::new();
    let mut pending_tools: HashMap<usize, (String, String, String)> = HashMap::new();

    for ev in events {
        let trimmed = ev.data.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let ev_type = val
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(ev.event.as_str());
        match ev_type {
            "error" => {
                return Err(LlmError::ProviderStatus {
                    status: 500,
                    body: val.to_string(),
                });
            }
            "message_start" => {
                if let Some(msg) = val.get("message") {
                    if let Some(m) = msg.get("model").and_then(Value::as_str) {
                        model = m.to_string();
                    }
                    let u = parse_anthropic_usage(msg.get("usage"));
                    usage.input_tokens = u.input_tokens;
                    usage.cache_read_tokens = u.cache_read_tokens;
                    usage.cache_write_tokens = u.cache_write_tokens;
                }
            }
            "content_block_start" => {
                let idx = val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(block) = val.get("content_block") {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                text.push_str(t);
                            }
                        }
                        Some("tool_use") => {
                            let id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("tool_0")
                                .to_string();
                            let name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            pending_tools.insert(idx, (id, name, String::new()));
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                let idx = val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(delta) = val.get("delta") {
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                text.push_str(t);
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(part) = delta.get("partial_json").and_then(Value::as_str)
                                && let Some(entry) = pending_tools.get_mut(&idx)
                            {
                                entry.2.push_str(part);
                            }
                        }
                        _ => {}
                    }
                }
            }
            "message_delta" => {
                if let Some(reason) = val.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    stop_reason = reason.to_string();
                }
                if let Some(out) = val.pointer("/usage/output_tokens").and_then(Value::as_u64) {
                    usage.output_tokens = out;
                }
            }
            _ => {}
        }
    }

    let mut indices: Vec<usize> = pending_tools.keys().copied().collect();
    indices.sort_unstable();
    let mut tool_calls = Vec::new();
    for idx in indices {
        if let Some((id, name, json_raw)) = pending_tools.remove(&idx)
            && !name.is_empty()
        {
            let arguments = if json_raw.trim().is_empty() {
                json!({})
            } else {
                serde_json::from_str(&json_raw).unwrap_or_else(|_| json!({}))
            };
            tool_calls.push(LlmToolCall {
                id,
                name,
                arguments,
            });
        }
    }

    Ok(LlmResponse {
        text,
        tool_calls,
        stop_reason,
        usage,
        model,
    })
}

pub fn parse_gemini_response(body: &Value) -> Result<LlmResponse, LlmError> {
    let parts = body
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
        .ok_or_else(|| LlmError::InvalidResponse("missing Gemini candidate parts".to_string()))?;
    let mut text = String::new();
    for part in parts {
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            text.push_str(t);
        }
    }
    let stop_reason = body
        .pointer("/candidates/0/finishReason")
        .and_then(Value::as_str)
        .unwrap_or("STOP")
        .to_string();
    let usage = LlmUsage {
        input_tokens: body
            .pointer("/usageMetadata/promptTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        output_tokens: body
            .pointer("/usageMetadata/candidatesTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_read_tokens: body
            .pointer("/usageMetadata/cachedContentTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_write_tokens: 0,
    };
    let model = body
        .get("modelVersion")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(LlmResponse {
        text,
        tool_calls: Vec::new(),
        stop_reason,
        usage,
        model,
    })
}

pub async fn invoke_llm(http: &reqwest::Client, req: &LlmRequest) -> Result<LlmResponse, LlmError> {
    invoke_llm_streaming(http, req, |_| {}).await
}

pub async fn invoke_llm_streaming<F>(
    http: &reqwest::Client,
    req: &LlmRequest,
    mut on_delta: F,
) -> Result<LlmResponse, LlmError>
where
    F: FnMut(&str),
{
    let mut attempt = 0u32;
    let max_attempts = 3u32;
    loop {
        attempt += 1;
        let mut emitted_any = false;
        let res = invoke_llm_once(http, req, |chunk| {
            emitted_any = true;
            on_delta(chunk);
        })
        .await;
        match res {
            Ok(resp) => return Ok(resp),
            Err(err) if err.is_transient() && !emitted_any && attempt < max_attempts => {
                tokio::time::sleep(Duration::from_millis(500 * u64::from(attempt))).await;
            }
            Err(err) => return Err(err),
        }
    }
}

fn take_next_sse_frame(buffer: &mut String) -> Option<SseEvent> {
    let split = buffer
        .find("\r\n\r\n")
        .map(|i| (i, 4))
        .into_iter()
        .chain(buffer.find("\n\n").map(|i| (i, 2)))
        .min_by_key(|&(i, _)| i)?;
    let block = buffer[..split.0].to_string();
    buffer.drain(..split.0 + split.1);
    let mut event_name = String::new();
    let mut data_lines: Vec<String> = Vec::new();
    for raw_line in block.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix("event:") {
            event_name = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
        }
    }
    if data_lines.is_empty() && event_name.is_empty() {
        return None;
    }
    Some(SseEvent {
        event: event_name,
        data: data_lines.join("\n"),
    })
}

async fn read_openai_sse_stream<F>(
    mut response: reqwest::Response,
    mut on_delta: F,
) -> Result<LlmResponse, LlmError>
where
    F: FnMut(&str),
{
    let mut text = String::new();
    let mut stop_reason = "stop".to_string();
    let mut usage = LlmUsage::default();
    let mut model = String::new();
    let mut pending_tools: HashMap<usize, (String, String, String)> = HashMap::new();
    let mut buffer = String::new();

    let mut process_event = |ev: SseEvent| -> Result<(), LlmError> {
        let trimmed = ev.data.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return Ok(());
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            return Ok(());
        };
        if let Some(err) = val.get("error") {
            return Err(LlmError::ProviderStatus {
                status: 500,
                body: err.to_string(),
            });
        }
        if model.is_empty()
            && let Some(m) = val.get("model").and_then(Value::as_str)
        {
            model = m.to_string();
        }
        if val.get("usage").is_some_and(Value::is_object) {
            usage = parse_openai_usage(val.get("usage"));
        }
        if let Some(choice) = val
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
        {
            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                stop_reason = reason.to_string();
            }
            if let Some(delta) = choice.get("delta") {
                if let Some(chunk) = delta.get("content").and_then(Value::as_str)
                    && !chunk.is_empty()
                {
                    text.push_str(chunk);
                    on_delta(chunk);
                }
                if let Some(tc_arr) = delta.get("tool_calls").and_then(Value::as_array) {
                    for tc in tc_arr {
                        let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let entry = pending_tools.entry(idx).or_insert_with(|| {
                            (format!("call_{idx}"), String::new(), String::new())
                        });
                        if let Some(id) = tc.get("id").and_then(Value::as_str)
                            && !id.is_empty()
                        {
                            entry.0 = id.to_string();
                        }
                        if let Some(name) = tc.pointer("/function/name").and_then(Value::as_str) {
                            entry.1.push_str(name);
                        }
                        if let Some(args) =
                            tc.pointer("/function/arguments").and_then(Value::as_str)
                        {
                            entry.2.push_str(args);
                        }
                    }
                }
            }
        }
        Ok(())
    };

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| LlmError::Transport(e.to_string()))?
    {
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(ev) = take_next_sse_frame(&mut buffer) {
            process_event(ev)?;
        }
    }
    if !buffer.trim().is_empty() {
        for ev in parse_sse_frames(&buffer) {
            process_event(ev)?;
        }
    }

    let mut indices: Vec<usize> = pending_tools.keys().copied().collect();
    indices.sort_unstable();
    let mut tool_calls = Vec::new();
    for idx in indices {
        if let Some((id, name, args_raw)) = pending_tools.remove(&idx)
            && !name.is_empty()
        {
            let arguments = if args_raw.trim().is_empty() {
                json!({})
            } else {
                serde_json::from_str(&args_raw).unwrap_or_else(|_| json!({}))
            };
            tool_calls.push(LlmToolCall {
                id,
                name,
                arguments,
            });
        }
    }

    Ok(LlmResponse {
        text,
        tool_calls,
        stop_reason,
        usage,
        model,
    })
}

async fn read_anthropic_sse_stream<F>(
    mut response: reqwest::Response,
    mut on_delta: F,
) -> Result<LlmResponse, LlmError>
where
    F: FnMut(&str),
{
    let mut text = String::new();
    let mut stop_reason = "end_turn".to_string();
    let mut usage = LlmUsage::default();
    let mut model = String::new();
    let mut pending_tools: HashMap<usize, (String, String, String)> = HashMap::new();
    let mut buffer = String::new();

    let mut process_event = |ev: SseEvent| -> Result<(), LlmError> {
        let trimmed = ev.data.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            return Ok(());
        };
        let ev_type = val
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(ev.event.as_str());
        match ev_type {
            "error" => {
                return Err(LlmError::ProviderStatus {
                    status: 500,
                    body: val.to_string(),
                });
            }
            "message_start" => {
                if let Some(msg) = val.get("message") {
                    if let Some(m) = msg.get("model").and_then(Value::as_str) {
                        model = m.to_string();
                    }
                    let u = parse_anthropic_usage(msg.get("usage"));
                    usage.input_tokens = u.input_tokens;
                    usage.cache_read_tokens = u.cache_read_tokens;
                    usage.cache_write_tokens = u.cache_write_tokens;
                }
            }
            "content_block_start" => {
                let idx = val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(block) = val.get("content_block") {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = block.get("text").and_then(Value::as_str)
                                && !t.is_empty()
                            {
                                text.push_str(t);
                                on_delta(t);
                            }
                        }
                        Some("tool_use") => {
                            let id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("tool_0")
                                .to_string();
                            let name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            pending_tools.insert(idx, (id, name, String::new()));
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                let idx = val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(delta) = val.get("delta") {
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            if let Some(t) = delta.get("text").and_then(Value::as_str)
                                && !t.is_empty()
                            {
                                text.push_str(t);
                                on_delta(t);
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(part) = delta.get("partial_json").and_then(Value::as_str)
                                && let Some(entry) = pending_tools.get_mut(&idx)
                            {
                                entry.2.push_str(part);
                            }
                        }
                        _ => {}
                    }
                }
            }
            "message_delta" => {
                if let Some(reason) = val.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    stop_reason = reason.to_string();
                }
                if let Some(out) = val.pointer("/usage/output_tokens").and_then(Value::as_u64) {
                    usage.output_tokens = out;
                }
            }
            _ => {}
        }
        Ok(())
    };

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| LlmError::Transport(e.to_string()))?
    {
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(ev) = take_next_sse_frame(&mut buffer) {
            process_event(ev)?;
        }
    }
    if !buffer.trim().is_empty() {
        for ev in parse_sse_frames(&buffer) {
            process_event(ev)?;
        }
    }

    let mut indices: Vec<usize> = pending_tools.keys().copied().collect();
    indices.sort_unstable();
    let mut tool_calls = Vec::new();
    for idx in indices {
        if let Some((id, name, json_raw)) = pending_tools.remove(&idx)
            && !name.is_empty()
        {
            let arguments = if json_raw.trim().is_empty() {
                json!({})
            } else {
                serde_json::from_str(&json_raw).unwrap_or_else(|_| json!({}))
            };
            tool_calls.push(LlmToolCall {
                id,
                name,
                arguments,
            });
        }
    }

    Ok(LlmResponse {
        text,
        tool_calls,
        stop_reason,
        usage,
        model,
    })
}

async fn invoke_llm_once<F>(
    http: &reqwest::Client,
    req: &LlmRequest,
    mut on_delta: F,
) -> Result<LlmResponse, LlmError>
where
    F: FnMut(&str),
{
    let timeout = Duration::from_millis(req.timeout_ms.max(1_000));
    let (url, body, builder) = match req.route.wire_format {
        LlmWireFormat::Anthropic => {
            let body = build_anthropic_request_body(req);
            let b = http
                .post(&req.route.endpoint)
                .header("x-api-key", &req.route.api_key)
                .header("anthropic-version", "2023-06-01")
                .header("content-type", "application/json");
            (req.route.endpoint.clone(), body, b)
        }
        LlmWireFormat::OpenAiChat => {
            let body = build_openai_request_body(req);
            let b = http
                .post(&req.route.endpoint)
                .bearer_auth(&req.route.api_key)
                .header("content-type", "application/json");
            (req.route.endpoint.clone(), body, b)
        }
        LlmWireFormat::AzureOpenAi => {
            let body = build_openai_request_body(req);
            let b = http
                .post(&req.route.endpoint)
                .header("api-key", &req.route.api_key)
                .header("content-type", "application/json");
            (req.route.endpoint.clone(), body, b)
        }
        LlmWireFormat::Gemini => {
            let body = build_gemini_request_body(req);
            let b = http
                .post(&req.route.endpoint)
                .header("x-goog-api-key", &req.route.api_key)
                .header("content-type", "application/json");
            (req.route.endpoint.clone(), body, b)
        }
    };

    let response = builder
        .timeout(timeout)
        .json(&body)
        .send()
        .await
        .map_err(|e| LlmError::Transport(format!("{url}: {e}")))?;

    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();

    if status == 429 {
        let raw_text = response.text().await.unwrap_or_default();
        return Err(LlmError::RateLimited {
            status,
            body: truncate_str(&raw_text, 512),
        });
    }
    if !(200..300).contains(&status) {
        let raw_text = response.text().await.unwrap_or_default();
        return Err(LlmError::ProviderStatus {
            status,
            body: truncate_str(&raw_text, 512),
        });
    }

    let is_sse = req.stream && content_type.contains("text/event-stream");
    match req.route.wire_format {
        LlmWireFormat::Anthropic => {
            if is_sse {
                read_anthropic_sse_stream(response, on_delta).await
            } else {
                let raw_text = response
                    .text()
                    .await
                    .map_err(|e| LlmError::Transport(e.to_string()))?;
                let parsed: Value = serde_json::from_str(&raw_text)
                    .map_err(|e| LlmError::InvalidResponse(e.to_string()))?;
                let resp = parse_anthropic_response(&parsed)?;
                if !resp.text.is_empty() {
                    on_delta(&resp.text);
                }
                Ok(resp)
            }
        }
        LlmWireFormat::OpenAiChat | LlmWireFormat::AzureOpenAi => {
            if is_sse {
                read_openai_sse_stream(response, on_delta).await
            } else {
                let raw_text = response
                    .text()
                    .await
                    .map_err(|e| LlmError::Transport(e.to_string()))?;
                let parsed: Value = serde_json::from_str(&raw_text)
                    .map_err(|e| LlmError::InvalidResponse(e.to_string()))?;
                let resp = parse_openai_response(&parsed)?;
                if !resp.text.is_empty() {
                    on_delta(&resp.text);
                }
                Ok(resp)
            }
        }
        LlmWireFormat::Gemini => {
            let raw_text = response
                .text()
                .await
                .map_err(|e| LlmError::Transport(e.to_string()))?;
            let parsed: Value = serde_json::from_str(&raw_text)
                .map_err(|e| LlmError::InvalidResponse(e.to_string()))?;
            let resp = parse_gemini_response(&parsed)?;
            if !resp.text.is_empty() {
                on_delta(&resp.text);
            }
            Ok(resp)
        }
    }
}

pub fn sanitize_chat_title(raw: &str) -> Option<String> {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    let stripped = first_line
        .trim_matches(|c| matches!(c, '"' | '\'' | '`' | '*' | '#'))
        .trim();
    let collapsed: String = stripped
        .split_whitespace()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let cleaned: String = collapsed
        .chars()
        .filter(|c| !c.is_control())
        .take(120)
        .collect();
    let final_title = cleaned.trim().to_string();
    if final_title.is_empty() {
        None
    } else {
        Some(final_title)
    }
}

pub fn truncate_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_openai_and_anthropic_routes_from_env() {
        let route = resolve_model_route_with_env(Some("claude-haiku"), true, |k| match k {
            "ANTHROPIC_API_KEY" => Some("sk-ant-test".to_string()),
            _ => None,
        })
        .unwrap();
        assert_eq!(route.wire_format, LlmWireFormat::Anthropic);
        assert_eq!(route.provider, "anthropic");
        assert!(route.endpoint.ends_with("/v1/messages"));

        let oai = resolve_model_route_with_env(Some("gpt-4o-mini"), false, |k| match k {
            "OPENAI_API_KEY" => Some("sk-oai-test".to_string()),
            "OPENAI_BASE_URL" => Some("https://proxy.example.com/".to_string()),
            _ => None,
        })
        .unwrap();
        assert_eq!(oai.wire_format, LlmWireFormat::OpenAiChat);
        assert_eq!(
            oai.endpoint,
            "https://proxy.example.com/v1/chat/completions"
        );
    }

    #[test]
    fn parses_openai_sse_text_and_tool_calls() {
        let raw = concat!(
            "data: {\"id\":\"chatcmpl-1\",\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hello \"}}]}\n\n",
            "data: {\"id\":\"chatcmpl-1\",\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"world\"}}]}\n\n",
            "data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"tables.list\",\"arguments\":\"{\\\"limit\\\":\"}}]}}]}\n\n",
            "data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"5}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: {\"id\":\"chatcmpl-1\",\"choices\":[],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":45,\"prompt_tokens_details\":{\"cached_tokens\":20}}}\n\n",
            "data: [DONE]\n\n"
        );
        let events = parse_sse_frames(raw);
        let parsed = parse_openai_sse(&events).unwrap();
        assert_eq!(parsed.text, "Hello world");
        assert_eq!(parsed.stop_reason, "tool_calls");
        assert_eq!(parsed.usage.input_tokens, 120);
        assert_eq!(parsed.usage.output_tokens, 45);
        assert_eq!(parsed.usage.cache_read_tokens, 20);
        assert_eq!(parsed.tool_calls.len(), 1);
        assert_eq!(parsed.tool_calls[0].id, "call_1");
        assert_eq!(parsed.tool_calls[0].name, "tables.list");
        assert_eq!(parsed.tool_calls[0].arguments["limit"], 5);
    }

    #[test]
    fn parses_anthropic_sse_text_and_tool_use() {
        let raw = concat!(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-sonnet-5\",\"usage\":{\"input_tokens\":200,\"cache_read_input_tokens\":50}}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Checking tables.\"}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"tables.query\",\"input\":{}}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"table\\\":\\\"orders\\\"}\"}}\n\n",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":64}}\n\n"
        );
        let events = parse_sse_frames(raw);
        let parsed = parse_anthropic_sse(&events).unwrap();
        assert_eq!(parsed.model, "claude-sonnet-5");
        assert_eq!(parsed.text, "Checking tables.");
        assert_eq!(parsed.stop_reason, "tool_use");
        assert_eq!(parsed.usage.input_tokens, 200);
        assert_eq!(parsed.usage.output_tokens, 64);
        assert_eq!(parsed.usage.cache_read_tokens, 50);
        assert_eq!(parsed.tool_calls.len(), 1);
        assert_eq!(parsed.tool_calls[0].id, "toolu_1");
        assert_eq!(parsed.tool_calls[0].name, "tables.query");
        assert_eq!(parsed.tool_calls[0].arguments["table"], "orders");
    }

    #[test]
    fn builds_openai_and_anthropic_request_bodies_with_tools() {
        let route = ResolvedLlmRoute {
            family_id: "claude-sonnet".to_string(),
            provider: "anthropic".to_string(),
            wire_format: LlmWireFormat::Anthropic,
            model: "claude-sonnet-5".to_string(),
            endpoint: "https://api.anthropic.com/v1/messages".to_string(),
            api_key: "key".to_string(),
            max_output_tokens: 1024,
        };
        let req = LlmRequest {
            route,
            system: Some("You are helpful.".to_string()),
            messages: vec![
                LlmMessage::user("List orders"),
                LlmMessage::assistant(
                    "",
                    vec![LlmToolCall {
                        id: "c1".to_string(),
                        name: "tables.list".to_string(),
                        arguments: json!({}),
                    }],
                ),
                LlmMessage::tool_result("c1", "[]"),
            ],
            tools: vec![LlmToolDef {
                name: "tables.list".to_string(),
                description: "List workspace tables".to_string(),
                input_schema: json!({"type": "object"}),
            }],
            max_output_tokens: 1024,
            temperature: Some(0.2),
            stream: true,
            timeout_ms: 30_000,
        };
        let oai = build_openai_request_body(&req);
        assert_eq!(oai["stream"], true);
        assert_eq!(oai["messages"][0]["role"], "system");
        assert_eq!(oai["tools"][0]["function"]["name"], "tables.list");

        let ant = build_anthropic_request_body(&req);
        assert_eq!(ant["system"], "You are helpful.");
        assert_eq!(ant["tools"][0]["name"], "tables.list");
        assert_eq!(ant["messages"][2]["content"][0]["type"], "tool_result");
    }

    #[test]
    fn sanitizes_chat_titles() {
        assert_eq!(
            sanitize_chat_title("\"Quarterly Revenue Summary\"\nExtra line"),
            Some("Quarterly Revenue Summary".to_string())
        );
        assert_eq!(sanitize_chat_title("   \n\t  "), None);
    }
}
