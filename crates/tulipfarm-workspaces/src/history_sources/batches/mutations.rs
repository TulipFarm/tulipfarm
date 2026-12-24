use super::{Read, Value, WriteTarget, branch, identity, node, path, sha};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::HashSet;

pub(super) fn login(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && !s.starts_with('-')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}
fn text(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty())
}
fn size(v: &Value, n: usize) -> bool {
    v.as_object().is_some_and(|o| o.len() == n)
}
fn bounded(v: &Value, max: usize) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && s.chars().count() <= max)
}

fn file_fields(v: &Value, kind: &str) -> Option<usize> {
    if !path(&v["path"]) {
        return None;
    }
    let count = match kind {
        "delete" if sha(&v["blobSha"]) => return Some(3),
        "create" => 4,
        "update" if sha(&v["blobSha"]) => 5,
        _ => return None,
    };
    let raw = v["content"].as_str()?;
    if raw.chars().count() > 11000 {
        return None;
    }
    let decoded;
    let content = match v["encoding"].as_str()? {
        "utf-8" => raw,
        "base64" => {
            decoded = STANDARD.decode(raw).ok()?;
            std::str::from_utf8(&decoded).ok()?
        }
        _ => return None,
    };
    (content.len() <= 8192
        && !content.starts_with('\u{feff}')
        && content
            .bytes()
            .all(|b| matches!(b,9|10|13|32..=126|128..=255)))
    .then_some(count)
}
pub(super) fn files(a: &Value, kind: &str) -> Option<usize> {
    if !sha(&a["headSha"]) || !branch(&a["branch"]) || !text(&a["message"]) {
        return None;
    }
    if let Some(single) = kind.strip_prefix("file.") {
        return Some(2 + file_fields(a, single)?);
    }
    let files = a["files"].as_array()?;
    let mut paths = HashSet::new();
    for f in files {
        if !size(f, file_fields(f, f["kind"].as_str()?)?) || !paths.insert(f["path"].as_str()?) {
            return None;
        }
    }
    (!paths.is_empty()
        && paths
            .iter()
            .all(|p| p.match_indices('/').all(|(i, _)| !paths.contains(&p[..i]))))
    .then_some(4)
}

pub(super) fn review(a: &Value, kind: &str) -> Option<usize> {
    if kind == "pull.request-reviewers" {
        let members = a["reviewers"].as_array()?;
        let teams = a["teamReviewers"].as_array()?;
        return ((!members.is_empty() || !teams.is_empty())
            && members
                .iter()
                .all(|v| v.as_str().is_some_and(|s| login(s, 39)))
            && teams
                .iter()
                .all(|v| v.as_str().is_some_and(|s| login(s, 100))))
        .then_some(4);
    }
    if !sha(&a["headSha"]) {
        return None;
    }
    let reviewer = if let Some(v) = a.get("reviewerId") {
        let s = v.as_str()?;
        if s.is_empty() || s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        1
    } else {
        0
    };
    if kind == "pull.review" {
        if !matches!(
            a["event"].as_str(),
            Some("APPROVE" | "REQUEST_CHANGES" | "COMMENT")
        ) || !text(&a["body"])
        {
            return None;
        }
        let Some(v) = a.get("comments") else {
            return Some(5 + reviewer);
        };
        let comments = v.as_array()?;
        let mut seen = HashSet::new();
        return ((1..=30).contains(&comments.len())
            && comments.iter().all(|c| {
                size(c, 4)
                    && path(&c["path"])
                    && identity(&c["line"]).is_some()
                    && matches!(c["side"].as_str(), Some("LEFT" | "RIGHT"))
                    && bounded(&c["body"], 4000)
                    && c["body"].as_str().is_some_and(|s| s.trim() == s)
                    && seen.insert(c)
            }))
        .then_some(6 + reviewer);
    }
    if !bounded(&a["threadId"], 256)
        || a["ordinal"].as_u64()? > 9007199254740991
        || identity(&a["commentId"]).is_none()
    {
        return None;
    }
    let id = a["batchId"].as_str()?;
    if id.len() != 36 || uuid::Uuid::parse_str(id).is_err() {
        return None;
    }
    if kind != "pull.thread-reply" {
        return Some(7 + reviewer);
    }
    if !bounded(&a["body"], 4100) || a["body"].as_str()?.trim() != a["body"].as_str()? {
        return None;
    }
    if let Some(reply) = a.get("replyId") {
        identity(reply)?;
        Some(9 + reviewer)
    } else {
        Some(8 + reviewer)
    }
}

pub(super) fn discussion(a: &Value, kind: &str) -> Option<usize> {
    if !node(&a["ownerNodeId"]) || !node(&a["repositoryNodeId"]) {
        return None;
    }
    if kind != "discussion.create"
        && (!node(&a["discussionId"]) || identity(&a["discussionNumber"])? > i32::MAX as u64)
    {
        return None;
    }
    match kind {
        "discussion.create" | "discussion.update"
            if text(&a["title"]) && text(&a["body"]) && node(&a["categoryId"]) =>
        {
            Some(if kind == "discussion.create" { 5 } else { 7 })
        }
        "discussion.delete" => Some(4),
        "discussion.comment-create"
            if text(&a["body"]) && a.get("replyToId").is_some_and(|v| v.is_null() || node(v)) =>
        {
            Some(6)
        }
        "discussion.comment-update" if node(&a["commentId"]) && text(&a["body"]) => Some(6),
        "discussion.comment-delete" | "discussion.answer-mark" | "discussion.answer-unmark"
            if node(&a["commentId"]) =>
        {
            Some(5)
        }
        _ => None,
    }
}

fn date(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 10
            && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok_and(|d| d.to_string() == s)
    })
}
fn duration(v: &Value) -> bool {
    v.as_u64().is_some_and(|n| (1..=365).contains(&n))
}
fn field(v: &Value, create: bool) -> bool {
    if !text(&v["name"]) {
        return false;
    }
    let mut names = HashSet::new();
    let mut ids = HashSet::new();
    let option = |item: &Value, count| {
        size(item, count + usize::from(item.get("id").is_some()))
            && item.get("id").is_none_or(|id| !create && text(id))
    };
    match v["dataType"].as_str() {
        Some("TEXT" | "NUMBER" | "DATE") => size(v, 2),
        Some("SINGLE_SELECT" | "MULTI_SELECT") => {
            let key = if v["dataType"] == "SINGLE_SELECT" {
                "singleSelectOptions"
            } else {
                "multiSelectOptions"
            };
            size(v, 3)
                && v[key].as_array().is_some_and(|items| {
                    items.iter().all(|i| {
                        option(i, 3)
                            && text(&i["name"])
                            && names.insert(&i["name"])
                            && i.get("id").is_none_or(|id| ids.insert(id))
                            && i["description"].is_string()
                            && matches!(
                                i["color"].as_str(),
                                Some(
                                    "GRAY"
                                        | "BLUE"
                                        | "GREEN"
                                        | "YELLOW"
                                        | "ORANGE"
                                        | "RED"
                                        | "PINK"
                                        | "PURPLE"
                                )
                            )
                    })
                })
        }
        Some("ITERATION") => {
            let config = &v["iterationConfiguration"];
            size(v, 3)
                && size(config, 3)
                && date(&config["startDate"])
                && duration(&config["duration"])
                && config["iterations"].as_array().is_some_and(|items| {
                    items.iter().all(|i| {
                        option(i, 3)
                            && text(&i["title"])
                            && date(&i["startDate"])
                            && duration(&i["duration"])
                    })
                })
        }
        _ => false,
    }
}
fn field_value(v: &Value) -> bool {
    if !size(v, 2) {
        return false;
    }
    match v["dataType"].as_str() {
        Some("TEXT") => v["text"].is_string(),
        Some("NUMBER") => v["number"].is_number(),
        Some("DATE") => date(&v["date"]),
        Some("SINGLE_SELECT") => text(&v["singleSelectOptionId"]),
        Some("MULTI_SELECT") => v["multiSelectOptionIds"].as_array().is_some_and(|items| {
            let mut seen = HashSet::new();
            items.iter().all(|i| text(i) && seen.insert(i))
        }),
        Some("ITERATION") => text(&v["iterationId"]),
        _ => false,
    }
}
fn linked_content(v: &Value) -> bool {
    let r = &v["repository"];
    size(v, 3)
        && matches!(v["type"].as_str(), Some("Issue" | "PullRequest"))
        && node(&v["id"])
        && size(r, 5)
        && node(&r["id"])
        && identity(&r["databaseId"]).is_some()
        && node(&r["ownerId"])
        && r["owner"].as_str().is_some_and(|s| login(s, 39))
        && r["repo"].as_str().is_some_and(|s| {
            (1..=100).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
}
pub(super) fn project(a: &Value, kind: &str, owner: String) -> Option<WriteTarget> {
    let owner_type = a["ownerType"].as_str()?;
    if !login(&owner, 39)
        || !matches!(owner_type, "organization" | "user")
        || !node(&a["ownerNodeId"])
    {
        return None;
    }
    let (read, id) = if kind == "project.create" {
        (
            Read::ProjectList {
                owner,
                owner_type: owner_type.into(),
                per_page: 1,
                after: None,
                query: None,
            },
            String::new(),
        )
    } else {
        let number = identity(&a["projectNumber"])?;
        if number > i32::MAX as u64 || !node(&a["projectId"]) {
            return None;
        }
        (
            Read::Project {
                owner,
                owner_type: owner_type.into(),
                number,
            },
            a["projectId"].as_str()?.into(),
        )
    };
    let content = &a["content"];
    let draft = size(content, 2) && content["type"] == "DraftIssue" && node(&content["id"]);
    let linked = linked_content(content);
    let item = node(&a["itemId"]) && (linked || draft);
    let field_id = node(&a["fieldId"]);
    let count = match kind {
        "project.create" if text(&a["title"]) => 5,
        "project.close" | "project.reopen" | "project.delete" => 6,
        "project.update"
            if text(&a["title"])
                && a["shortDescription"].is_string()
                && a["readme"].is_string()
                && a["public"].is_boolean() =>
        {
            10
        }
        "project.field-create" if field(&a["field"], true) => 7,
        "project.field-update" if field_id && field(&a["field"], false) => 8,
        "project.field-delete" if field_id => 7,
        "project.item-add" if linked => 7,
        "project.draft-create" if text(&a["title"]) && a["body"].is_string() => 8,
        "project.draft-update" if item && draft && text(&a["title"]) && a["body"].is_string() => 10,
        "project.item-archive" | "project.item-unarchive" | "project.item-delete" if item => 8,
        "project.value-set" if item && field_id && field_value(&a["value"]) => 10,
        "project.value-clear"
            if item
                && field_id
                && matches!(
                    a["dataType"].as_str(),
                    Some(
                        "TEXT"
                            | "NUMBER"
                            | "DATE"
                            | "SINGLE_SELECT"
                            | "MULTI_SELECT"
                            | "ITERATION"
                            | "ASSIGNEES"
                            | "LABELS"
                            | "MILESTONE"
                    )
                ) =>
        {
            10
        }
        _ => return None,
    };
    if !size(a, count) {
        return None;
    }
    Some(WriteTarget {
        creator: None,
        fork: None,
        content: linked.then(|| content.clone()),
        read,
        nodes: Some((a["ownerNodeId"].as_str()?.into(), id)),
        repository: None,
        pull: None,
        family: "project".into(),
        deleted: false,
    })
}
