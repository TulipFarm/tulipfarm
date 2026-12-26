use super::{json, lookups::Saved};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, PartialEq)]
pub(super) struct Activity {
    pub status: &'static str,
    pub detail: Option<String>,
    pub proposal: bool,
}

impl Activity {
    fn new(status: &'static str) -> Self {
        Self {
            status,
            detail: None,
            proposal: false,
        }
    }

    fn because(status: &'static str, detail: impl Into<String>) -> Self {
        Self {
            detail: Some(detail.into()),
            ..Self::new(status)
        }
    }
}

#[derive(Clone, Serialize)]
pub(super) struct BlockingWorkflow {
    pub id: String,
    pub name: String,
}

#[derive(Serialize)]
pub(super) struct WaitingDraft {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    table: Option<String>,
}

const ADMIN_TABLE_DENIAL: &str = "This step was refused, and it didn’t change anything. Your admin role already includes full access to tables, so your role isn’t the cause. We don’t know the exact reason. Start a new chat and ask again.";
const ASK: &str = "Ask a workspace admin to grant";
const STATES: [(&[&str], &str); 5] = [
    (&["unknown", "outcome-unknown", "unresolved"], "unknown"),
    (&["failed", "rejected"], "failed"),
    (&["cancelled"], "cancelled"),
    (
        &[
            "waiting-approval",
            "awaiting-approval",
            "awaiting-input",
            "selection-required",
        ],
        "waiting",
    ),
    (&["executing", "dispatched", "sending"], "running"),
];

pub(super) fn is_row_write(tool: &str) -> bool {
    matches!(
        tool,
        "rows.create"
            | "rows.create.batch"
            | "rows.update"
            | "rows.update.batch"
            | "rows.delete"
            | "tasks.create"
            | "tasks.update"
            | "tasks.assign"
    )
}

fn denied(output: &Value, code: &str) -> bool {
    output["error"] == code || output["result"]["error"] == code
}

pub(super) fn private_question(status: &str, output: &Value) -> Option<Activity> {
    (status == "blocked" && denied(output, "project-audience-denied")).then(|| {
        Activity::because(
            "blocked",
            "The assistant had a question for you, but it isn’t shown here. Its reply used information that at least one person in this project can’t see. Ask again in a private chat outside this project.",
        )
    })
}

fn asked_for_team(output: &Value) -> bool {
    [&output["result"], output].into_iter().any(|choice| {
        choice["error"] == "agent-table-access-unavailable"
            && choice["repairable"] == true
            && choice["details"]["reason"] == "enrolled-team-grant-incompatible"
            && choice["details"]["compatibleTeams"]
                .as_array()
                .is_some_and(|teams| {
                    teams.len() >= 2 && teams.iter().all(|team| json::id(&team["id"]).is_some())
                })
    })
}

fn denied_proposal(call: &Value) -> Option<String> {
    let input: Value = serde_json::from_str(call["input"].as_str()?).ok()?;
    let plans = input["plans"]
        .as_array()
        .filter(|plans| !plans.is_empty())?;
    let valid = plans.iter().all(|plan| {
        plan["kind"].is_string()
            && plan
                .get("expectedRevision")
                .is_none_or(|v| v.is_null() || v.is_string())
    });
    if !valid {
        return None;
    }
    if plans
        .iter()
        .all(|p| p["kind"] == "schema" && p.get("expectedRevision").is_some_and(Value::is_null))
    {
        return Some(format!(
            "Access denied. Adding this table needs Create tables for its owning team. {ASK} it to you or your team in Table access, then ask again."
        ));
    }
    if plans.iter().all(|p| {
        p["kind"] == "archive"
            || p["kind"] == "restore"
            || (p["kind"] == "schema"
                && p["expectedRevision"]
                    .as_str()
                    .is_some_and(|v| !v.is_empty()))
    }) {
        return Some(format!(
            "Access denied. This change needs Read rows and Manage schema on the table. {ASK} them to you or your team in Table access, then ask again."
        ));
    }
    plans
        .iter()
        .all(|p| p["kind"] == "records" || p["kind"] == "import")
        .then(|| format!(
            "Access denied. This change needs Read rows plus Create rows, Update rows or Delete rows on the table, depending on the change. {ASK} them to you or your team in Table access, then ask again."
        ))
}

fn proposal_error(output: &Value) -> Option<(&str, Option<&str>)> {
    let error = output["error"].as_str()?;
    let reason = json::optional(output, "reason", |v| v.as_str().filter(|s| !s.is_empty()))?;
    Some((error, reason))
}

pub(super) fn proposal_id(output: &Value) -> Option<&str> {
    let proposal = json::saved(output);
    matches!(proposal["status"].as_str(), Some("pending" | "saving"))
        .then(|| json::id(&proposal["id"]))
        .flatten()
}

fn proposal_activity(row: &Value) -> Option<Activity> {
    let plans = row["plans"].as_i64()?;
    let completed = row["completed"].as_i64()?;
    let failed = row["failed"].as_i64()?;
    let activity = if completed == plans {
        Activity::new("completed")
    } else if row["decision"] == "reject" {
        Activity::because("cancelled", "Proposal declined.")
    } else if row["control"] == "cancel" || row["expired"] == true {
        Activity::new("cancelled")
    } else if completed != 0 || failed != 0 {
        Activity::new("failed")
    } else if row["decision"] == "approve" || row["policy"] == "current" {
        Activity::new("running")
    } else if row["policy"] == "stopped" {
        Activity::because(
            "cancelled",
            "Workspace permissions changed. Ask your assistant to create the table again.",
        )
    } else if row["superseded"] == true {
        Activity::because("completed", "Replaced by a revision.")
    } else {
        Activity::new("waiting")
    };
    Some(Activity {
        proposal: true,
        ..activity
    })
}

fn proposed(id: &str, output: &Value, saved: &Saved) -> Option<Activity> {
    let result = json::saved(output);
    if let Some((error, reason)) = proposal_error(result) {
        let detail = match (error, reason) {
            ("invalid-arguments", _) if saved.find("later", id).is_none() => {
                Some("No review prepared: the request wasn’t valid.")
            }
            ("import-values-invalid" | "import-mapping-invalid", Some(reason)) => {
                Some(json::slice(reason, 300))
            }
            ("invalid-arguments", _) => Some("Corrected and resubmitted."),
            ("workflow-active", _) => Some("Not archived: an active workflow uses this table."),
            ("table-linked", _) => Some("Not archived: another table links to this table."),
            ("invalid-transform", _) => {
                Some("No review prepared: some row values don’t fit the changed fields.")
            }
            ("import-not-prepared", _) => Some("No review prepared: the file wasn’t read first."),
            _ => None,
        };
        if let Some(detail) = detail {
            return Some(Activity::because("completed", detail));
        }
    }
    let proposal = proposal_id(output)?;
    saved
        .find("table", proposal)
        .and_then(proposal_activity)
        .or_else(|| {
            (result["status"] == "saving")
                .then(|| Activity::because("blocked", "Table creation could not be verified."))
        })
}

pub(super) fn blocking(tool: &str, status: &str, output: &Value) -> Vec<BlockingWorkflow> {
    let result = json::saved(output);
    if tool != "tables.propose"
        || status != "completed"
        || proposal_error(result).is_none_or(|(error, _)| error != "workflow-active")
    {
        return Vec::new();
    }
    result["workflows"]
        .as_array()
        .filter(|items| items.len() <= 5)
        .and_then(|items| {
            items
                .iter()
                .map(|item| {
                    Some(BlockingWorkflow {
                        id: json::id(&item["id"])?.into(),
                        name: item["name"]
                            .as_str()
                            .filter(|name| (1..=256).contains(&json::length(name)))?
                            .into(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

struct Review<'a> {
    error: Option<&'a str>,
    draft: Option<&'a str>,
    reason: Option<&'a str>,
    table: Option<&'a str>,
    written: Option<u64>,
    waiting: Option<&'a str>,
    added: Option<usize>,
}

fn review<'a>(tool: &str, output: &'a Value) -> Option<Review<'a>> {
    let value = json::saved(output);
    if !is_row_write(tool) || !value.is_object() {
        return None;
    }
    Some(Review {
        error: json::optional(value, "error", json::text)?,
        draft: json::optional(value, "draftId", json::text)?,
        reason: json::optional(value, "reason", json::text)?,
        table: json::optional(value, "table", json::text)?.filter(|v| !v.is_empty()),
        written: json::optional(value, "alreadyWritten", |v| {
            v.as_u64()
                .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        })?,
        waiting: json::optional(value, "waitingDraftId", json::id)?,
        added: json::optional(value, "alreadyAdded", |v| {
            v.as_array()
                .filter(|items| items.iter().all(Value::is_string))
                .map(Vec::len)
        })?,
    })
}

pub(super) fn waiting_draft(tool: &str, output: &Value) -> Option<WaitingDraft> {
    let review = review(tool, output).filter(|r| r.error == Some("approval-pending"))?;
    Some(WaitingDraft {
        id: review.waiting?.into(),
        table: review.table.map(|v| json::slice(v, 256).into()),
    })
}

fn row_review(tool: &str, output: &Value) -> Option<String> {
    let review = review(tool, output)?;
    let table = review.table.map(|v| json::slice(v, 80));
    let why = match review.reason {
        Some("too-many-rows") => Some(
            "Changes to more than 5 rows in one request need your approval on a chat card."
                .to_owned(),
        ),
        Some("table-not-named") => Some(format!(
            "Rows are written directly only to a table you named{}. This change needs your approval on a chat card.",
            table.map_or(String::new(), |t| format!(", and you didn’t name {t}"))
        )),
        Some("table-change-pending") => Some(
            "This reply prepared a table change, so row changes need your approval on a chat card."
                .to_owned(),
        ),
        _ => None,
    };
    match review.error {
        Some("review-unavailable") => return Some("Not written: this chat used content that can’t be shown for review, so it can’t change rows. Make the change in the table.".into()),
        Some("review-required") => return Some(format!(
            "Not written. {}",
            why.as_deref().unwrap_or("This chat used outside content, so each row change needs your approval on a chat card.")
        )),
        Some("approval-pending") => return Some(format!(
            "Not written: a row change{} in this chat is still waiting for your approval. Approve or dismiss that card first.",
            table.map_or(String::new(), |t| format!(" to {t}"))
        )),
        Some("rows-already-added") => return Some(match review.added {
            Some(count) if count > 0 => format!(
                "Not added again: {} already in {}.",
                if count == 1 { "this row is" } else { "these rows are" },
                table.unwrap_or("the table")
            ),
            _ => "Not added: you dismissed these rows on an earlier card.".into(),
        }),
        Some("batch-required") => return Some("Not written: several new rows in one reply go together in one change, so they can be approved together.".into()),
        _ => (),
    }
    review.draft.filter(|v| !v.is_empty())?;
    let why = why?;
    Some(match review.written {
        Some(count) => format!(
            "Not written yet. This reply already added {count} {} directly, and those stay. {why}",
            if count == 1 { "row" } else { "rows" }
        ),
        None => format!("Not written yet. {why}"),
    })
}

fn draft_status(row: &Value) -> &'static str {
    let is = |key: &str, values: &[&str]| row[key].as_str().is_some_and(|v| values.contains(&v));
    match row["kind"].as_str() {
        Some("dismissed") => return "cancelled",
        Some("unavailable") => return "blocked",
        Some("builder") => return "completed",
        Some("agent") => (),
        _ => return "unknown",
    }
    if is("definition", &["failed", "conflict"]) {
        "failed"
    } else if is("setup", &["blocked"]) {
        "blocked"
    } else if is("setup", &["failed", "conflict"]) {
        "failed"
    } else if is("definition", &["preparing"]) || is("setup", &["preparing"]) {
        "running"
    } else if is("definition", &["accepted"])
        && (row["has_setup"] != true || is("setup", &["saved", "active"]))
    {
        "completed"
    } else {
        "unknown"
    }
}

fn outcome(tool: &str, output: &Value) -> &'static str {
    parsed_outcome(tool, output).unwrap_or("completed")
}

fn parsed_outcome(tool: &str, output: &Value) -> Option<&'static str> {
    output.as_object()?;
    let code = json::optional(output, "code", json::text)?;
    let status = json::optional(output, "status", json::text)?;
    let state = json::optional(output, "state", json::text)?;
    let data = match output.get("data") {
        None | Some(Value::Null) => None,
        Some(data) => {
            data.as_object()?;
            json::optional(data, "status", json::text)?
        }
    };
    let actions = json::optional(output, "actions", |v| {
        v.as_array()?
            .iter()
            .map(|action| action["status"].as_str())
            .collect::<Option<Vec<_>>>()
    })?
    .unwrap_or_default();
    let error = &output["error"];
    if status == Some("pending") {
        return Some(if error == "execution-outcome-unknown" {
            "unknown"
        } else {
            "waiting"
        });
    }
    if error == "rows-already-added" {
        return Some("completed");
    }
    let missing_table = matches!(tool, "schema.inspect" | "schema.status")
        && error == "table-not-found"
        && output.get("category").is_none_or(|v| v == "NotFound");
    if (!missing_table && !error.is_null()) || matches!(code, Some("access-denied" | "tool-failed"))
    {
        return Some(
            if error == "access-denied" || code == Some("access-denied") {
                "blocked"
            } else {
                "failed"
            },
        );
    }
    let mut states = vec![status, state, data];
    states.extend(actions.into_iter().map(Some));
    STATES
        .iter()
        .find(|(values, _)| states.iter().flatten().any(|s| values.contains(s)))
        .map(|(_, outcome)| *outcome)
}

fn status(
    id: &str,
    tool: &str,
    status: &str,
    output: &Value,
    listed: bool,
    saved: &Saved,
) -> &'static str {
    match status {
        "completed" => {
            let result = if listed && output.get("provider").is_none() {
                json::saved(output)
            } else {
                output
            };
            if tool == "agents.draft"
                && let Some(draft @ ("saving" | "pending")) = result["status"].as_str()
            {
                if let Some(row) = saved.find("draft", id) {
                    return draft_status(row);
                }
                if draft == "saving" {
                    return "unknown";
                }
            }
            return outcome(tool, result);
        }
        "blocked" => return "blocked",
        "failed" => return "failed",
        _ => (),
    }
    match tool {
        "mcp.call" => {
            if let Some(action) = saved.find("mcp-state", id) {
                if action["status"] == "succeeded" {
                    return "completed";
                }
                if action["status"] == "outcome-unknown" {
                    return "unknown";
                }
                if !action["cancelled"].is_null() {
                    return "cancelled";
                }
                if action["decision"] == "reject" {
                    return "blocked";
                }
                if action["deadline"].is_null() {
                    return if action["decision"] == "approve" || !action["permitted"].is_null() {
                        "queued"
                    } else {
                        "waiting"
                    };
                }
            }
        }
        "api.request" => {
            if let Some(call) = saved
                .find("api", id)
                .filter(|c| c["status"] == "awaiting-approval")
            {
                return if call["decision"].is_null() {
                    "waiting"
                } else {
                    "queued"
                };
            }
        }
        "coding.run" => {
            if let Some(run) = saved
                .find("coding", id)
                .filter(|r| r["status"] == "waiting")
            {
                return if run["decision"] == "pending" {
                    "waiting"
                } else {
                    "queued"
                };
            }
        }
        _ => (),
    }
    "running"
}

pub(super) fn activity(call: &Value, hidden: bool, admin: bool, saved: &Saved) -> Activity {
    let id = call["id"].as_str().unwrap_or_default();
    let tool = call["tool"].as_str().unwrap_or_default();
    let state = call["status"].as_str().unwrap_or_default();
    let output = &call["output"];
    if state == "blocked" {
        if tool == "agents.draft" && asked_for_team(output) {
            return Activity::because("completed", "Asked which team should provide table access.");
        }
        if let Some(question) = private_question(state, output) {
            return question;
        }
        if denied(output, "mcp-egress-denied") {
            return Activity::because(
                "blocked",
                "Not run: this chat includes data from a connected integration, which TulipFarm doesn’t pass to other tools.",
            );
        }
        if denied(output, "investigation-boundary-denied") {
            return Activity::because(
                "blocked",
                "Not run: this chat is in read-only GitHub investigation mode, which blocks other tools. End the investigation or start a new chat to use this tool.",
            );
        }
        if tool == "tables.propose" {
            let detail = if admin {
                Some(ADMIN_TABLE_DENIAL.into())
            } else if hidden {
                None
            } else {
                denied_proposal(&call["input"])
            };
            if let Some(detail) = detail {
                return Activity::because("blocked", detail);
            }
        }
    }
    if state == "completed" {
        if tool == "tables.propose"
            && let Some(activity) = proposed(id, output, saved)
        {
            return activity;
        }
        let result = json::saved(output);
        if tool == "tables.import.file"
            && result["error"] == "import-file-failed"
            && let Some(reason) = result["reason"].as_str().filter(|v| !v.is_empty())
        {
            return Activity::because("failed", json::slice(reason, 300));
        }
    }
    let status = status(
        id,
        tool,
        state,
        output,
        call["outputSources"].is_array(),
        saved,
    );
    let detail = if tool == "files.read"
        && let Some(detail) = match json::saved(output)["error"].as_str() {
            Some("file-source-required") => Some("Couldn't tell which file to read"),
            Some("file-not-found") => Some("File not found or unavailable"),
            Some("file-trashed") => Some("File is in Trash. Restore it, then try again."),
            _ => None,
        } {
        Some(detail.into())
    } else if state == "completed" {
        row_review(tool, output)
    } else {
        None
    };
    Activity {
        status,
        detail,
        proposal: false,
    }
}
