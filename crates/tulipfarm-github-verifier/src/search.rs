use super::{Changed, Check, Read, Unavailable};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tulipfarm_workspaces::history_sources::Proof;

fn login(v: &Value) -> Check<&Value> {
    if v.is_null() {
        Ok(v)
    } else if v["login"].is_string() {
        Ok(&v["login"])
    } else {
        Err(Unavailable)
    }
}

fn item(v: &Value, issue: bool) -> Check<String> {
    let mut fields = Vec::new();
    let keys: &[&str] = if issue {
        &[
            "url",
            "html_url",
            "number",
            "title",
            "state",
            "state_reason",
            "draft",
            "comments",
            "created_at",
            "updated_at",
            "closed_at",
        ]
    } else {
        &[
            "url",
            "html_url",
            "full_name",
            "name",
            "private",
            "visibility",
            "description",
            "fork",
            "archived",
            "default_branch",
            "language",
            "stargazers_count",
            "open_issues_count",
            "updated_at",
            "pushed_at",
            "permissions",
        ]
    };
    for &key in keys {
        let Some(value) = v.get(key) else {
            if matches!(
                key,
                "url"
                    | "html_url"
                    | "number"
                    | "title"
                    | "state"
                    | "comments"
                    | "created_at"
                    | "full_name"
                    | "name"
                    | "private"
                    | "fork"
            ) || issue && key == "updated_at"
            {
                return Err(Unavailable);
            }
            continue;
        };
        let valid = match key {
            "number" | "comments" | "stargazers_count" | "open_issues_count" => value.is_number(),
            "draft" | "private" | "fork" | "archived" => value.is_boolean(),
            "permissions" => value
                .as_object()
                .is_some_and(|o| o.values().all(Value::is_boolean)),
            "state_reason" | "closed_at" | "description" | "language" | "pushed_at" => {
                value.is_null() || value.is_string()
            }
            "updated_at" if !issue => value.is_string() || value.is_null(),
            _ => value.is_string(),
        };
        if !valid {
            return Err(Unavailable);
        }
        fields.push(format!("\"{key}\":{value}"));
    }
    if issue {
        let mut labels = Vec::new();
        if let Some(list) = v.get("labels") {
            for label in list.as_array().ok_or(Unavailable)? {
                labels.push(label["name"].as_str().ok_or(Unavailable)?)
            }
        }
        let mut users = Vec::new();
        if !v["assignees"].is_null() {
            for user in v["assignees"].as_array().ok_or(Unavailable)? {
                if !user.is_null() {
                    users.push(login(user)?)
                }
            }
        }
        if !v["milestone"].is_null() && !v["milestone"]["title"].is_string() {
            return Err(Unavailable);
        }
        let body = if v["body"].is_null() {
            ""
        } else {
            v["body"].as_str().ok_or(Unavailable)?
        };
        let preview = String::from_utf16(&body.encode_utf16().take(1000).collect::<Vec<_>>())
            .map_err(|_| Unavailable)?;
        fields.push(format!("\"user\":{},\"labels\":{},\"assignees\":{},\"milestone\":{},\"is_pull_request\":{},\"body\":{},\"body_truncated\":{}",
            login(&v["user"])?,serde_json::json!(labels),serde_json::json!(users),v["milestone"]["title"],v.get("pull_request").is_some(),
            if preview.is_empty(){Value::Null}else{Value::String(preview)},body.encode_utf16().count()>1000));
    } else {
        fields.push(format!("\"owner\":{}", login(&v["owner"])?))
    }
    Ok(format!("{{{}}}", fields.join(",")))
}

pub(super) fn verify(proof: &Proof, bytes: &[u8], next: bool, token: &str) -> Check<()> {
    let data: Value = serde_json::from_slice(bytes).map_err(|_| Unavailable)?;
    let op = &proof.operation;
    let text = if matches!(op, Read::FileSearch { .. }) {
        let mut quoted = false;
        let mut escape = false;
        std::str::from_utf8(bytes)
            .map_err(|_| Unavailable)?
            .chars()
            .filter(|&c| {
                if c == '"' && !escape {
                    quoted = !quoted
                }
                escape = c == '\\' && !escape;
                quoted || !c.is_ascii_whitespace()
            })
            .collect::<String>()
    } else {
        let list = matches!(op, Read::RepositoryList { .. });
        let items = if list { &data } else { &data["items"] }
            .as_array()
            .filter(|a| a.len() <= 30)
            .ok_or(Unavailable)?;
        let issue = matches!(op, Read::IssueSearch { .. } | Read::PullSearch { .. });
        let entries = items
            .iter()
            .map(|v| item(v, issue))
            .collect::<Check<Vec<_>>>()?
            .join(",");
        if let Read::RepositoryList { page, .. } = op {
            let next = if next {
                Value::from(*page + 1)
            } else {
                Value::Null
            };
            format!("{{\"items\":[{entries}],\"nextPage\":{next}}}")
        } else {
            if !data["total_count"].is_number() || !data["incomplete_results"].is_boolean() {
                return Err(Unavailable);
            }
            format!(
                "{{\"total_count\":{},\"incomplete_results\":{},\"items\":[{entries}]}}",
                data["total_count"], data["incomplete_results"]
            )
        }
    };
    if text.len() > 131072
        || text.contains(token)
        || text.contains(&STANDARD.encode(token))
        || text.contains(&URL_SAFE_NO_PAD.encode(token))
    {
        return Err(Unavailable);
    }
    if proof.access_targets.is_none() && format!("{:x}", Sha256::digest(text)) != proof.digest {
        return Err(Changed);
    }
    Ok(())
}
