use super::{Presentation, google, json, lookups::Saved, presentation};
use serde_json::{Value, json};
use std::collections::HashSet;
use url::{Position, Url};

const GOOGLE: [(&str, &str, &str); 6] = [
    ("gmail.", "gmail", "gmail"),
    ("calendar.", "google calendar", "google-calendar"),
    ("drive.", "google drive", "google-drive"),
    ("sheets.", "google sheets", "google-sheets"),
    ("docs.", "google docs", "google-docs"),
    ("slides.", "google slides", "google-slides"),
];
const ATLASSIAN: [(&str, &str); 15] = [
    ("jira.search", "Search Jira issues"),
    ("jira.read", "Read a Jira issue"),
    ("jira.create", "Create a Jira issue"),
    ("jira.update", "Update a Jira issue"),
    ("jira.delete", "Delete a Jira issue"),
    ("confluence.search", "Search Confluence pages"),
    ("confluence.read", "Read a Confluence page"),
    ("confluence.create", "Create a Confluence page"),
    ("confluence.update", "Update a Confluence page"),
    ("confluence.trash", "Move a Confluence page to trash"),
    ("card.search", "Search Trello cards"),
    ("card.read", "Read a Trello card"),
    ("card.create", "Create a Trello card"),
    ("card.update", "Update a Trello card"),
    ("card.delete", "Delete a Trello card"),
];
const OBJECTS: [(&str, &str); 10] = [
    ("repository", "repository"),
    ("file", "file"),
    ("files", "files"),
    ("branch", "branch"),
    ("release", "release"),
    ("pull", "pull request"),
    ("issue", "issue"),
    ("commit", "commit"),
    ("project", "project"),
    ("discussion", "discussion"),
];
const ACTIONS: [(&str, &str); 62] = [
    ("read", "Read"),
    ("content", "Read the contents of a"),
    ("list", "List"),
    ("search", "Search"),
    ("create", "Create"),
    ("update", "Update"),
    ("delete", "Delete"),
    ("close", "Close"),
    ("reopen", "Reopen"),
    ("comment", "Comment on a"),
    ("review", "Review a"),
    ("merge", "Merge a"),
    ("rename", "Rename a"),
    ("archive", "Change archive status of a"),
    ("settings", "Update settings for a"),
    ("diff", "Read changes in a"),
    ("files", "List files in a"),
    ("reviews", "List reviews on a"),
    ("threads", "List review threads on a"),
    ("shipping", "Read shipping state of a"),
    ("comments", "Read comments on a"),
    ("review-comments", "Read review comments on a"),
    ("thread-comments", "Read review thread comments on a"),
    ("thread-reply", "Reply to a review thread on a"),
    ("thread-resolve", "Resolve a review thread on a"),
    ("thread-reopen", "Reopen a review thread on a"),
    ("commits", "List commits in a"),
    ("checks", "Read checks for a"),
    ("status", "Check status of a"),
    ("download", "Download an asset from a"),
    ("assets", "List assets in a"),
    ("asset", "Read an asset in a"),
    ("publish", "Publish a"),
    ("asset-upload", "Upload an asset to a"),
    ("asset-update", "Update an asset in a"),
    ("asset-delete", "Delete an asset from a"),
    ("create-fork", "Create a cross-repository"),
    ("request-reviewers", "Request reviewers for a"),
    ("commit", "Commit changes to"),
    ("fields", "List fields in a"),
    ("items", "List items in a"),
    ("item", "Read an item in a"),
    ("item-field", "Read an item field in a"),
    ("categories", "List categories in a"),
    ("replies", "Read replies in a"),
    ("field-create", "Create a field in a"),
    ("field-update", "Update a field in a"),
    ("field-delete", "Delete a field from a"),
    ("item-add", "Add an item to a"),
    ("item-delete", "Delete an item from a"),
    ("item-archive", "Archive an item in a"),
    ("item-unarchive", "Unarchive an item in a"),
    ("item-update", "Update an item in a"),
    ("comment-create", "Add a comment to a"),
    ("comment-update", "Update a comment in a"),
    ("comment-delete", "Delete a comment from a"),
    ("answer-mark", "Mark an answer in a"),
    ("answer-unmark", "Unmark an answer in a"),
    ("draft-create", "Create a draft item in a"),
    ("draft-update", "Update a draft item in a"),
    ("value-set", "Set a field value in a"),
    ("value-clear", "Clear a field value in a"),
];
const WORKFLOWS: [(&str, &str); 14] = [
    ("workflows", "List GitHub Actions workflows"),
    ("runs", "List GitHub Actions runs"),
    ("artifacts", "List GitHub Actions artifacts"),
    ("workflow", "Read a GitHub Actions workflow"),
    ("run", "Read a GitHub Actions run"),
    ("artifact", "Read a GitHub Actions artifact"),
    ("logs", "Read GitHub Actions logs"),
    ("jobs", "List GitHub Actions jobs"),
    ("dispatch", "Start a GitHub Actions workflow"),
    ("rerun", "Rerun GitHub Actions jobs"),
    ("cancel", "Cancel a GitHub Actions run"),
    ("artifact-delete", "Delete a GitHub Actions artifact"),
    ("artifact-download", "Download a GitHub Actions artifact"),
    ("run-logs-download", "Download GitHub Actions logs"),
];

fn find(entries: &[(&'static str, &'static str)], key: &str) -> Option<&'static str> {
    entries
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, label)| *label)
}

fn github(kind: &str) -> Option<String> {
    let mut parts = kind.split('.');
    let (object, action) = (parts.next()?, parts.next()?);
    if object == "actions" {
        return find(&WORKFLOWS, action).map(Into::into);
    }
    let noun = find(&OBJECTS, object)?;
    let verb = find(&ACTIONS, action)?;
    let noun = if matches!(action, "list" | "search" | "commit") {
        match object {
            "repository" => "repositories".into(),
            "branch" => "branches".into(),
            "files" => "files".into(),
            _ => format!("{noun}s"),
        }
    } else {
        noun.into()
    };
    Some(format!("{verb} GitHub {noun}"))
}

fn atlassian_brand(kind: &str) -> Option<&'static str> {
    match kind.split_once('.')?.0 {
        "jira" => Some("jira"),
        "confluence" => Some("confluence"),
        "card" => Some("trello"),
        _ => None,
    }
}

fn stored(tool: &str, activity: &str) -> Option<Presentation> {
    if tool.starts_with("atlassian.") {
        let prefix = match tool {
            "atlassian.propose" => "Preparing: ",
            "atlassian.execute" => "Executing approved action: ",
            "atlassian.proposal" => "Checking approval and outcome: ",
            _ => "",
        };
        let label = activity.strip_prefix(prefix)?;
        let (kind, _) = ATLASSIAN.iter().find(|(_, known)| *known == label)?;
        return Some(Presentation {
            label: activity.into(),
            brand: atlassian_brand(kind),
        });
    }
    if tool.starts_with("github.") {
        let prefix = match tool {
            "github.personal.propose" => "Preparing: ",
            "github.personal.execute" => "Executing approved batch: ",
            _ => "",
        };
        let label = activity.strip_prefix(prefix)?;
        let known = WORKFLOWS.iter().any(|(_, known)| *known == label)
            || OBJECTS.iter().any(|(object, _)| {
                ACTIONS.iter().any(|(action, _)| {
                    github(&format!("{object}.{action}")).as_deref() == Some(label)
                })
            });
        return known.then(|| Presentation {
            label: activity.into(),
            brand: Some("github"),
        });
    }
    None
}

fn shape(call: &Value) -> Option<(&str, Option<&str>, Vec<&str>)> {
    let kind = |v: &'_ Value| v["kind"].is_string();
    let tool = call["tool"].as_str()?;
    if !call.get("operation").is_none_or(kind) {
        return None;
    }
    let actions = json::optional(call, "actions", |v| {
        v.as_array()?
            .iter()
            .map(|action| action["kind"].as_str())
            .collect::<Option<Vec<_>>>()
    })?;
    Some((
        tool,
        call["operation"]["kind"].as_str(),
        actions.unwrap_or_default(),
    ))
}

fn api(call: &Value) -> Option<String> {
    let method = call["method"]
        .as_str()
        .filter(|v| (3..=7).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_uppercase()))?;
    let url = Url::parse(call["url"].as_str()?).ok()?;
    let host = &url[Position::BeforeHost..Position::AfterPort];
    let path = if url.path() == "/" { "" } else { url.path() };
    Some(format!("{method} {host}{path}"))
}

pub(super) fn tool(stored_tool: &str, call: &Value, activity: Option<&str>) -> Presentation {
    let tool = presentation::current(stored_tool);
    let parsed = shape(call);
    let operation = parsed
        .as_ref()
        .filter(|(name, ..)| presentation::current(name) == tool)
        .and_then(|(_, kind, _)| *kind)
        .filter(|kind| !kind.is_empty());
    if operation.is_none()
        && let Some(found) = activity
            .filter(|v| !v.is_empty())
            .and_then(|v| stored(tool, v))
    {
        return found;
    }
    let (label, mut brand) = presentation::presentation(tool);
    let mut label = label.map_or_else(|| format!("Run {}", tool.replace('.', " ")), Into::into);
    if tool.starts_with("google.") {
        if let Some(found) = google::activity(tool, call, activity) {
            label = found;
        }
        let lower = label.to_lowercase();
        brand = GOOGLE
            .iter()
            .find(|(service, ..)| operation.is_some_and(|kind| kind.starts_with(service)))
            .or_else(|| GOOGLE.iter().find(|(_, name, _)| lower.contains(name)))
            .map(|(.., brand)| *brand)
            .or(Some("google"));
    }
    if let Some(kind) = operation {
        if tool.starts_with("atlassian.") {
            if let Some(action) = find(&ATLASSIAN, kind) {
                let prefix = if tool == "atlassian.propose" {
                    "Preparing: "
                } else {
                    ""
                };
                label = format!("{prefix}{action}");
            }
            brand = atlassian_brand(kind);
        }
        if tool.starts_with("github.personal.")
            && let Some(action) = github(kind)
        {
            label = if tool == "github.personal.propose" {
                format!("Preparing: {action}")
            } else {
                action
            };
        }
    }
    if tool == "github.personal.propose"
        && let Some((_, _, actions)) = &parsed
    {
        let labels: HashSet<_> = actions.iter().filter_map(|kind| github(kind)).collect();
        if labels.len() > 1 {
            label = format!("Preparing {} GitHub changes for review", actions.len());
        } else if let Some(action) = labels.into_iter().next() {
            label = format!("Preparing: {action}");
        }
    }
    if tool == "api.request"
        && let Some(found) = api(call)
    {
        label = found;
    }
    if tool == "mcp.search"
        && let Some(query) = call["query"]
            .as_str()
            .map(json::collapse)
            .filter(|v| !v.is_empty())
    {
        label = format!("Finding tools: {}", json::slice(&query, 80));
    }
    Presentation {
        label: label.chars().take(240).collect(),
        brand,
    }
}

fn cut(label: String, brand: Option<&'static str>) -> Presentation {
    Presentation {
        label: json::slice(&label, 240).into(),
        brand,
    }
}

pub(super) fn reference(call: &Value) -> Option<(Option<&str>, Option<&str>)> {
    call.as_object()?;
    Some((
        json::optional(call, "proposalId", json::id)?,
        json::optional(call, "batchId", json::id)?,
    ))
}

pub(super) fn handle_key(id: &str, call: &Value) -> Option<String> {
    let handle = call["handle"].as_str()?;
    Some(json!([id, handle]).to_string())
}

pub(super) fn saved(call: &Value, saved: &Saved) -> Presentation {
    let id = call["id"].as_str().unwrap_or_default();
    let name = call["tool"].as_str().unwrap_or_default();
    let input = &call["input"];
    let (proposal, batch) = reference(input).unwrap_or_default();
    let provider = match name {
        "google.status" | "google.execute" => Some("google"),
        "atlassian.proposal" | "atlassian.execute" => Some("atlassian"),
        _ => None,
    };
    if let (Some(provider), Some(proposal)) = (provider, proposal)
        && let Some(row) = saved.find(provider, proposal)
    {
        let propose = format!("{provider}.propose");
        let value = tool(
            &propose,
            &json!({"tool": propose, "operation": row["operation"]}),
            None,
        );
        let prefix = if name.ends_with(".execute") {
            "Executing approved action"
        } else {
            "Checking approval and outcome"
        };
        let label = value
            .label
            .strip_prefix("Preparing: ")
            .unwrap_or(&value.label);
        return Presentation {
            label: format!("{prefix}: {label}"),
            brand: value.brand,
        };
    }
    if name == "github.personal.execute"
        && let Some(actions) = batch
            .and_then(|batch| saved.find("github", batch))
            .map(|row| &row["snapshot"]["actions"])
        && actions
            .as_array()
            .is_some_and(|items| items.iter().all(|item| item["kind"].is_string()))
    {
        let value = tool(
            "github.personal.propose",
            &json!({"tool": "github.personal.propose", "actions": actions}),
            None,
        );
        let label = value
            .label
            .strip_prefix("Preparing: ")
            .unwrap_or(&value.label);
        return cut(format!("Executing approved batch: {label}"), value.brand);
    }
    if name == "mcp.call"
        && let Some(action) = saved
            .find("mcp-name", id)
            .and_then(|row| row["tool_name"].as_str())
    {
        return cut(format!("Calling {action}"), None);
    }
    if matches!(name, "mcp.describe" | "mcp.call")
        && let Some(found) = handle_key(id, input)
            .and_then(|key| saved.find("mcp-catalog", &key))
            .and_then(|row| row["name"].as_str())
            .filter(|v| json::length(v) <= 256)
    {
        let verb = if name == "mcp.describe" {
            "Inspecting"
        } else {
            "Calling"
        };
        return cut(format!("{verb} {found}"), None);
    }
    tool(name, input, call["storedActivity"].as_str())
}
