use super::{Check, Revoked, Unavailable, Worker, failure, transport};
use anyhow::{Result, ensure};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use reqwest::{Url, header::HeaderValue};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tulipfarm_workspaces::history_sources::Read;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Review {
    operation: String,
    name: String,
    contract_digest: String,
}

pub(super) struct Bindings(HashMap<String, Review>);

mod sdk;

impl Bindings {
    pub(super) fn parse(raw: &str) -> Result<Self> {
        let reviews: Vec<Review> = serde_json::from_str(raw)?;
        ensure!(reviews.len() <= 50);
        let mut bindings = HashMap::new();
        for entry in reviews {
            let name = match entry.operation.as_str() {
                "repository.search" => "search_repositories",
                "file.search" => "search_code",
                "file.read" => "get_file_contents",
                "branch.list" => "list_branches",
                "pull.read" | "pull.diff" | "pull.files" | "pull.reviews" | "pull.comments"
                | "pull.commits" | "pull.checks" | "pull.status" => "pull_request_read",
                _ => anyhow::bail!("invalid reviewed operation"),
            };
            ensure!(entry.name == name);
            ensure!(
                entry.contract_digest.len() == 64
                    && entry
                        .contract_digest
                        .bytes()
                        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            );
            ensure!(bindings.insert(entry.operation.clone(), entry).is_none());
        }
        Ok(Self(bindings))
    }
}

fn prepare_schema(schema: &mut Value) -> bool {
    schema.is_boolean()
        || schema.as_object_mut().is_some_and(|obj| {
            let has = |key: &str| obj.contains_key(key);
            if has("if") != (has("then") || has("else"))
                || (has("additionalItems") && !obj.get("items").is_some_and(Value::is_array))
            {
                return false;
            }
            if let (Some(props), Some(patterns)) = (
                obj.get("properties").and_then(Value::as_object),
                obj.get("patternProperties").and_then(Value::as_object),
            ) {
                for pattern in patterns.keys() {
                    let Ok(matcher) = jsonschema::draft7::options()
                        .offline()
                        .build(&json!({"pattern":pattern}))
                    else {
                        return false;
                    };
                    if props.keys().any(|key| matcher.is_valid(&json!(key))) {
                        return false;
                    }
                }
            }
            if let Some(nullable) = obj.remove("nullable") {
                let Some(types) = obj.get_mut("type") else {
                    return false;
                };
                let null = types == "null"
                    || types
                        .as_array()
                        .is_some_and(|a| a.iter().any(|t| t == "null"));
                if !nullable.is_boolean() || (null && nullable == false) {
                    return false;
                }
                if nullable == true && !null {
                    if let Some(a) = types.as_array_mut() {
                        a.push(json!("null"));
                    } else {
                        *types = json!([types, "null"]);
                    }
                }
            }
            if !obj.iter_mut().all(|(key, value)| match key.as_str() {
                "$ref" => value.as_str().is_some_and(|s| s.starts_with('#')),
                "$schema" => matches!(
                    value.as_str(),
                    Some(
                        "http://json-schema.org/draft-07/schema#"
                            | "http://json-schema.org/draft-07/schema"
                    )
                ),
                "$async" => value == false,
                "$id" | "$comment" | "$vocabulary" | "deprecated" | "contentSchema" | "title"
                | "description" | "default" | "examples" | "readOnly" | "writeOnly"
                | "contentMediaType" | "contentEncoding" | "type" | "enum" | "const"
                | "multipleOf" | "maximum" | "exclusiveMaximum" | "minimum"
                | "exclusiveMinimum" | "minLength" | "maxLength" | "pattern" | "minItems"
                | "maxItems" | "uniqueItems" | "minProperties" | "maxProperties" | "required" => {
                    true
                }
                "items" if value.is_array() => value
                    .as_array_mut()
                    .is_some_and(|a| a.iter_mut().all(prepare_schema)),
                "items"
                | "additionalItems"
                | "additionalProperties"
                | "propertyNames"
                | "not"
                | "if"
                | "then"
                | "else"
                | "contains" => prepare_schema(value),
                "allOf" | "anyOf" | "oneOf" => value
                    .as_array_mut()
                    .is_some_and(|a| a.iter_mut().all(prepare_schema)),
                "properties" | "patternProperties" | "definitions" | "$defs" | "dependencies" => {
                    value.as_object_mut().is_some_and(|fields| {
                        fields
                            .values_mut()
                            .all(|s| key == "dependencies" && s.is_array() || prepare_schema(s))
                    })
                }
                _ => false,
            }) {
                return false;
            }
            if obj.len() > 1
                && let Some(reference) = obj.remove("$ref")
            {
                let Some(all) = obj
                    .entry("allOf")
                    .or_insert_with(|| json!([]))
                    .as_array_mut()
                else {
                    return false;
                };
                all.push(json!({"$ref":reference}));
            }
            true
        })
}

struct MultipleOf(f64);

impl<'i> jsonschema::Keyword<'i> for MultipleOf {
    fn is_valid(&self, instance: &'i Value) -> bool {
        instance
            .as_f64()
            .is_none_or(|n| (n / self.0).fract() == 0.0)
    }

    fn validate(&self, instance: &'i Value) -> Result<(), jsonschema::ValidationError<'i>> {
        if self.is_valid(instance) {
            Ok(())
        } else {
            Err(jsonschema::ValidationError::custom("invalid multiple"))
        }
    }
}

fn compile(schema: &Value) -> Check<jsonschema::Validator> {
    let mut schema = schema.clone();
    if !prepare_schema(&mut schema) {
        return Err(Unavailable);
    }
    jsonschema::draft7::options()
        .offline()
        .with_keyword("multipleOf", |_, value, _| {
            let n = value
                .as_f64()
                .filter(|n| *n > 0.0)
                .ok_or_else(|| jsonschema::ValidationError::custom("invalid divisor"))?;
            Ok(Box::new(MultipleOf(n)))
        })
        .should_validate_formats(false)
        .without_content_encoding_support("base64")
        .without_content_media_type_support("application/json")
        .build(&schema)
        .map_err(|_| Unavailable)
}

#[derive(Deserialize)]
struct Reply {
    jsonrpc: String,
    id: Value,
    result: Box<RawValue>,
    #[serde(flatten)]
    extra: HashMap<String, Value>,
}

async fn response_body(mut response: reqwest::Response, id: u8) -> Check<Reply> {
    let stream = match response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
    {
        Some("text/event-stream") => true,
        Some("application/json") => false,
        _ => return Err(Unavailable),
    };
    let mut bytes = Vec::new();
    let mut start = 0;
    let mut event = String::new();
    let mut message = true;
    while let Some(chunk) = response.chunk().await.map_err(transport)? {
        if bytes.len() + chunk.len() > 2097152 {
            return Err(Unavailable);
        }
        if !stream {
            bytes.extend_from_slice(&chunk);
            continue;
        }
        for byte in chunk {
            bytes.push(byte);
            if byte != b'\n' {
                continue;
            }
            let line = std::str::from_utf8(&bytes[start..bytes.len() - 1])
                .map_err(|_| Unavailable)?
                .trim_end_matches('\r');
            start = bytes.len();
            if let Some(data) = line.strip_prefix("data:") {
                event.push_str(data.trim_start());
                event.push('\n');
            } else if let Some(kind) = line.strip_prefix("event:") {
                message = kind.trim() == "message"
            } else if line.is_empty() {
                if message && !event.is_empty() {
                    let reply: Value = serde_json::from_str(&event).map_err(|_| Unavailable)?;
                    if reply["id"] == id {
                        return serde_json::from_str(&event).map_err(|_| Unavailable);
                    }
                }
                message = true;
                event.clear();
            }
        }
    }
    if stream {
        return Err(Unavailable);
    }
    serde_json::from_slice(&bytes).map_err(|_| Unavailable)
}

struct Session<'a> {
    worker: &'a Worker,
    endpoint: Url,
    review: &'a Review,
    token: &'a str,
    session: Option<HeaderValue>,
    protocol: Option<String>,
}

impl Session<'_> {
    async fn rpc<T: serde::de::DeserializeOwned>(
        &mut self,
        id: Option<u8>,
        method: &str,
        params: Value,
    ) -> Check<T> {
        let mut payload = json!({"jsonrpc":"2.0","method":method,"params":params});
        if let Some(id) = id {
            payload["id"] = id.into();
        }
        let mut request = self
            .worker
            .client
            .post(self.endpoint.clone())
            .bearer_auth(self.token)
            .header("accept", "application/json, text/event-stream")
            .header("X-MCP-Readonly", "true")
            .header("X-MCP-Tools", &self.review.name)
            .json(&payload);
        if let Some(session) = &self.session {
            request = request.header("Mcp-Session-Id", session);
        }
        if let Some(protocol) = &self.protocol {
            request = request.header("MCP-Protocol-Version", protocol);
        }
        let response = request.send().await.map_err(transport)?;
        match response.status().as_u16() {
            401 => return Err(Revoked),
            202 | 204 if id.is_none() => {
                return serde_json::from_str("null").map_err(|_| Unavailable);
            }
            200 if id.is_some() => {}
            _ => {
                return Err(match failure(response).await {
                    Revoked => Unavailable,
                    decision => decision,
                });
            }
        }
        if method == "initialize" {
            self.session = response.headers().get("Mcp-Session-Id").cloned();
        }
        let reply = response_body(response, id.ok_or(Unavailable)?).await?;
        if reply.jsonrpc != "2.0"
            || reply.id != id.ok_or(Unavailable)?
            || reply.extra.contains_key("error")
            || !reply.result.get().starts_with('{')
        {
            return Err(Unavailable);
        }
        serde_json::from_str(reply.result.get()).map_err(|_| Unavailable)
    }

    async fn qualify(
        &mut self,
        id: &mut u8,
    ) -> Check<(jsonschema::Validator, Option<jsonschema::Validator>)> {
        let mut tools = Vec::new();
        let mut cursors = std::collections::HashSet::new();
        let mut params = json!({});
        loop {
            if cursors.len() >= 20 {
                return Err(Unavailable);
            }
            let result: Value = self.rpc(Some(*id), "tools/list", params).await?;
            *id += 1;
            let page = result["tools"].as_array().ok_or(Unavailable)?;
            if tools.len() + page.len() > 200 {
                return Err(Unavailable);
            }
            tools.extend(page.iter().cloned());
            let Some(cursor) = result.get("nextCursor") else {
                break;
            };
            let cursor = cursor.as_str().ok_or(Unavailable)?;
            if cursor.is_empty() {
                break;
            }
            if !cursors.insert(cursor.to_owned()) {
                return Err(Unavailable);
            }
            params = json!({"cursor":cursor});
        }
        let mut names = std::collections::HashSet::new();
        for tool in &tools {
            if !names.insert(tool["name"].as_str().ok_or(Unavailable)?)
                || !sdk::tool_schema(&tool["inputSchema"])
                || tool
                    .get("outputSchema")
                    .is_some_and(|s| !sdk::tool_schema(s))
                || tool.get("execution").is_some_and(|s| {
                    !s.is_object()
                        || s.get("taskSupport").is_some_and(|v| {
                            !matches!(v.as_str(), Some("optional" | "forbidden" | "required"))
                        })
                })
            {
                return Err(Unavailable);
            }
        }
        let tool = tools
            .iter()
            .find(|t| t["name"] == self.review.name)
            .ok_or(Unavailable)?;
        let execution = tool.get("execution").map(|v| match v.get("taskSupport") {
            Some(task) => json!({"taskSupport":task}),
            None => json!({}),
        });
        let contract = json!({"name":tool["name"],"inputSchema":tool["inputSchema"],"outputSchema":tool["outputSchema"],"execution":execution});
        let digest = Sha256::digest(sdk::contract(contract)?);
        if format!("{digest:x}") != self.review.contract_digest
            || tool["execution"]["taskSupport"] == "required"
        {
            return Err(Unavailable);
        }
        Ok((
            compile(&tool["inputSchema"])?,
            tool.get("outputSchema").map(compile).transpose()?,
        ))
    }
}

impl Worker {
    pub(super) async fn official_read(&self, op: &Read, token: &str, digest: &str) -> Check<()> {
        if self.provider.repository.is_some() {
            return Err(Unavailable);
        }
        let endpoint = if self.provider.base.host_str() == Some("127.0.0.1") {
            self.provider.base.join("mcp/")
        } else {
            Url::parse("https://api.githubcopilot.com/mcp/")
        }
        .map_err(|_| Unavailable)?;
        let mut args = serde_json::to_value(op).map_err(|_| Revoked)?;
        let kind = args
            .as_object_mut()
            .ok_or(Revoked)?
            .remove("kind")
            .ok_or(Revoked)?;
        let review = self
            .bindings
            .0
            .get(kind.as_str().ok_or(Revoked)?)
            .ok_or(Revoked)?;
        match op {
            Read::File { .. } if review.name == "get_file_contents" => {}
            Read::Branches { .. } if review.name == "list_branches" => {}
            Read::RepositorySearch { .. } if review.name == "search_repositories" => {
                args["minimal_output"] = true.into()
            }
            Read::FileSearch { .. } if review.name == "search_code" => {}
            Read::Diff { .. }
            | Read::Files { .. }
            | Read::Reviews { .. }
            | Read::PullComments { .. }
            | Read::Commits { .. }
            | Read::Pull { .. }
            | Read::PullChecks { .. }
            | Read::PullStatus { .. }
                if review.name == "pull_request_read" =>
            {
                args["pullNumber"] = args
                    .as_object_mut()
                    .ok_or(Revoked)?
                    .remove("number")
                    .ok_or(Revoked)?;
                args["method"] = match op {
                    Read::Diff { .. } => "get_diff",
                    Read::Files { .. } => "get_files",
                    Read::Reviews { .. } => "get_reviews",
                    Read::PullComments { .. } => "get_comments",
                    Read::Commits { .. } => "get_commits",
                    Read::PullChecks { .. } => "get_check_runs",
                    Read::PullStatus { .. } => "get_status",
                    _ => "get",
                }
                .into();
            }
            _ => return Err(Unavailable),
        }
        let mut session = Session {
            worker: self,
            endpoint,
            review,
            token,
            session: None,
            protocol: None,
        };
        let init: Value=session.rpc(Some(1),"initialize",json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"tulipfarm-github","version":"1.0.0"}})).await?;
        let protocol = init["protocolVersion"].as_str().ok_or(Unavailable)?;
        if !matches!(protocol, "2025-03-26" | "2025-06-18" | "2025-11-25")
            || !init["capabilities"]["tools"].is_object()
            || !init["serverInfo"]["name"].is_string()
            || !init["serverInfo"]["version"].is_string()
        {
            return Err(Unavailable);
        }
        session.protocol = Some(protocol.into());
        session
            .rpc::<()>(None, "notifications/initialized", json!({}))
            .await?;
        let mut id = 2;
        session.qualify(&mut id).await?;
        let (input, output) = session.qualify(&mut id).await?;
        if !input.is_valid(&args)
            || serde_json::to_vec(&args).map_err(|_| Unavailable)?.len() > 131072
        {
            return Err(Unavailable);
        }
        let result: sdk::Json = session
            .rpc(
                Some(id),
                "tools/call",
                json!({"name":review.name,"arguments":args}),
            )
            .await?;
        let text = result.checked(output.as_ref())?;
        if text.contains(token)
            || text.contains(&STANDARD.encode(token))
            || text.contains(&URL_SAFE_NO_PAD.encode(token))
        {
            return Err(Unavailable);
        }
        if matches!(op, Read::FileSearch { .. } | Read::RepositorySearch { .. })
            && format!("{:x}", Sha256::digest(text)) != digest
        {
            return Err(super::Changed);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unqualified_schemas_before_dispatch() {
        for rule in [
            json!({"$ref":"other.json#/definitions/label"}),
            json!({"$ref":"#/definitions/missing"}),
            json!({"$async":true}),
            json!({"type":"string","format":"uri"}),
            json!({"type":"object","unknown":true}),
            json!({"nullable":true}),
            json!({"properties":{"label":{}},"patternProperties":{"^lab":{"type":"string"}}}),
            json!({"if":{"type":"object"}}),
            json!({"type":"integer","minimum":"1"}),
        ] {
            assert!(compile(&json!({"type":"object","properties":{"field":rule}})).is_err());
        }
    }
}
