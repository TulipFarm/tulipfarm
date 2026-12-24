use super::{
    Row, json,
    lookups::Saved,
    outcome::{self, BlockingWorkflow},
};
use crate::{
    EntryError,
    entry::operation_error,
    history_sources::{Context, Policy},
};
use serde::{Serialize, Serializer};
use serde_json::{Value, json};
use std::collections::HashMap;
use tulipfarm_db::WorkspaceTx;
use uuid::Uuid;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Assets {
    #[serde(skip_serializing_if = "Option::is_none")]
    row_view: Option<RowView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    row_change: Option<RowChange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workflows: Option<Vec<Workflow>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    apps: Option<Vec<App>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subagents: Option<Subagents>,
    #[serde(skip)]
    pub blocking_workflows: Vec<BlockingWorkflow>,
}

struct Object(Vec<(&'static str, Value)>);

impl Object {
    fn pick(value: &Value, keys: &[&'static str]) -> Self {
        Self(
            keys.iter()
                .filter_map(|key| Some((*key, value.get(key)?.clone())))
                .collect(),
        )
    }
}

impl Serialize for Object {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.0.iter().map(|(key, value)| (key, value)))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RowView {
    call_id: String,
    table_id: String,
    revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    record_ids: Option<Vec<String>>,
    query: Query,
}

#[derive(Serialize)]
struct Query {
    rsql: String,
    options: Options,
}

#[derive(Serialize)]
struct Options {
    version: u8,
    mode: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    search: Option<Value>,
    sort: Vec<Object>,
    #[serde(skip_serializing_if = "Option::is_none")]
    select: Option<Value>,
    limit: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    after: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RowChange {
    call_id: String,
    table_id: String,
    revision: String,
    kind: &'static str,
    record_ids: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Workflow {
    workflow_id: String,
    revision: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Subagents {
    agents: Vec<Object>,
    total_credits: Value,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct App {
    pub app_id: String,
    slug: String,
    title: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    build_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    published: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    live_url: Option<String>,
    #[serde(skip)]
    pub build_id: Option<String>,
}

fn one_of<'a>(value: &'a Value, options: &[&str]) -> Option<&'a str> {
    value.as_str().filter(|v| options.contains(v))
}

fn hex(value: &Value, length: usize) -> Option<&str> {
    value.as_str().filter(|v| {
        v.len() == length
            && v.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn ids(value: &Value) -> Option<Vec<String>> {
    value
        .as_array()
        .filter(|items| items.len() <= 100)?
        .iter()
        .map(|item| json::id(&item["id"]).map(Into::into))
        .collect()
}

pub(super) fn app(tool: &str, output: &Value) -> Option<App> {
    let result = output.get("result")?;
    let text = |key: &str| result[key].as_str().map(str::to_owned);
    match tool {
        "apps.create" => Some(App {
            app_id: json::id(&result["id"])?.into(),
            slug: text("slug")?,
            title: text("title")?,
            kind: one_of(&result["kind"], &["public", "private"])?.into(),
            build_status: None,
            published: None,
            live_url: None,
            build_id: None,
        }),
        "apps.preview.build" | "apps.code.run" => Some(App {
            app_id: json::id(&result["appId"])?.into(),
            slug: text("slug")?,
            title: text("title")?,
            kind: "public".into(),
            build_status: Some(
                one_of(
                    &result["status"],
                    &["queued", "running", "succeeded", "failed"],
                )?
                .into(),
            ),
            published: json::optional(result, "published", Value::as_bool)?,
            live_url: match result.get("liveUrl") {
                None | Some(Value::Null) => None,
                Some(url) => Some(url.as_str()?.to_owned()).filter(|url| !url.is_empty()),
            },
            build_id: json::optional(result, "buildId", |v| hex(v, 64))?.map(Into::into),
        }),
        _ => None,
    }
}

fn apps(tool: &str, output: &Value, saved: &Saved) -> Option<Vec<App>> {
    let mut app = app(tool, output)?;
    let Some(current) = saved.find("app", &app.app_id) else {
        return Some(Vec::new());
    };
    let text = |key: &str| current[key].as_str().map(str::to_owned);
    if let Some(build) = app
        .build_id
        .as_deref()
        .and_then(|id| saved.find("build", id))
        && build["app_id"] == current["key"]
        && let Some(status) = build["status"].as_str()
    {
        app.build_status = Some(status.into());
    }
    app.slug = text("slug")?;
    app.title = text("title")?;
    app.kind = text("kind")?;
    if !current["live_release_id"].is_null() {
        app.published = Some(true);
    }
    if app.kind == "public"
        && app.published == Some(true)
        && let Some(name) = text("public_name").filter(|v| !v.is_empty())
        && let Ok(domain) = std::env::var("TULIPFARM_APP_SITES_DOMAIN")
        && !json::trim(&domain).is_empty()
    {
        app.live_url = Some(format!(
            "https://{name}.{}",
            json::trim(&domain).to_lowercase()
        ));
    }
    Some(vec![app])
}

fn view_options(query: &Value) -> Option<Options> {
    if query["version"].as_f64() != Some(2.0) || query["mode"] != "rows" {
        return None;
    }
    json::optional(query, "search", |v| {
        v.as_str().filter(|v| (1..=255).contains(&json::length(v)))
    })?;
    json::optional(query, "select", |v| {
        v.as_array().filter(|items| {
            (1..=64).contains(&items.len()) && items.iter().all(|v| json::id(v).is_some())
        })
    })?;
    json::optional(query, "after", after)?;
    let sort = query["sort"].as_array().filter(|items| {
        items.len() <= 3
            && items.iter().all(|item| {
                item.as_object().is_some_and(|item| item.len() == 2)
                    && json::id(&item["fieldId"]).is_some()
                    && one_of(&item["direction"], &["asc", "desc"]).is_some()
            })
    })?;
    let limit = query["limit"]
        .as_f64()
        .filter(|v| v.fract() == 0.0 && (1.0..=100.0).contains(v))?;
    Some(Options {
        version: 2,
        mode: "rows",
        sort: sort
            .iter()
            .map(|item| Object::pick(item, &["fieldId", "direction"]))
            .collect(),
        limit: limit as u64,
        search: query.get("search").cloned(),
        select: query.get("select").cloned(),
        after: query.get("after").cloned(),
    })
}

fn after(value: &Value) -> Option<&str> {
    value.as_str().filter(|v| json::length(v) <= 81000)
}

fn row_view(call: &Value) -> Option<RowView> {
    let tool = call["tool"].as_str()?;
    let input = &call["input"];
    let result = call["output"].get("result");
    if !matches!(tool, "rows.page" | "rows.get" | "rows.list") || input["tool"] != tool {
        return None;
    }
    let table = json::id(&input["tableId"])?;
    let revision = hex(
        &input[if tool == "rows.page" {
            "revision"
        } else {
            "expectedAppliedRevision"
        }],
        40,
    )?;
    let result = result?;
    if tool == "rows.list" {
        let query = &input["query"];
        if query["version"].as_f64() != Some(2.0)
            || result["version"].as_f64() != Some(2.0)
            || result["mode"] != "rows"
        {
            return None;
        }
        let after = json::optional(query, "after", after)?.filter(|v| !v.is_empty());
        let rsql = result["rsql"]
            .as_str()
            .filter(|v| json::length(v) <= 8192)?;
        let mut options = view_options(&result["query"])?;
        if let Some(after) = after {
            options.after = Some(after.into());
        }
        return Some(RowView {
            call_id: call["id"].as_str()?.into(),
            table_id: table.into(),
            revision: revision.into(),
            query: Query {
                rsql: rsql.into(),
                options,
            },
            record_ids: None,
        });
    }
    let (records, limit) = if tool == "rows.page" {
        (ids(result)?, 100)
    } else {
        let record = json::id(&input["recordId"])?;
        if !result.is_null() && json::id(&result["id"])? != record {
            return None;
        }
        (vec![record.to_owned()], 1)
    };
    Some(RowView {
        call_id: call["id"].as_str()?.into(),
        table_id: table.into(),
        revision: revision.into(),
        query: Query {
            rsql: String::new(),
            options: Options {
                version: 2,
                mode: "rows",
                sort: Vec::new(),
                limit,
                search: None,
                select: None,
                after: None,
            },
        },
        record_ids: Some(records),
    })
}

fn row_change(call: &Value) -> Option<RowChange> {
    let tool = call["tool"].as_str()?;
    let kind = match tool {
        "rows.create" | "rows.create.batch" => "created",
        "rows.update" | "rows.update.batch" => "updated",
        _ => return None,
    };
    let input = &call["input"];
    if input["tool"] != tool {
        return None;
    }
    let table = json::id(&input["tableId"])?;
    let revision = hex(&input["expectedAppliedRevision"], 40)?;
    let result = &call["output"]["result"];
    let records = match json::id(&result["id"]) {
        Some(id) => vec![id.to_owned()],
        None => ids(&result["records"]).filter(|ids| !ids.is_empty())?,
    };
    Some(RowChange {
        call_id: call["id"].as_str()?.into(),
        table_id: table.into(),
        revision: revision.into(),
        kind,
        record_ids: records,
    })
}

fn table_rows(table: &str, revision: &str) -> Value {
    json!({"kind": "table-rows", "tableId": table, "revision": revision})
}

fn subagents(output: &Value) -> Option<Subagents> {
    const KEYS: [&str; 10] = [
        "key",
        "kind",
        "name",
        "role",
        "family",
        "agentId",
        "status",
        "credits",
        "elapsedMs",
        "report",
    ];
    let result = &output["result"];
    let sized = |v: &Value, max: usize| {
        v.as_str()
            .is_some_and(|v| (1..=max).contains(&json::length(v)))
    };
    let agents = result["agents"]
        .as_array()
        .filter(|agents| (1..=5).contains(&agents.len()))?;
    let family = |v: &Value| {
        v.as_str().is_some_and(|v| {
            let plain = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
            v.len() <= 100
                && v.bytes().next().is_some_and(plain)
                && v.bytes().all(|b| plain(b) || b"._-".contains(&b))
        })
    };
    let positive = |v: &Value| v.as_f64().is_some_and(|v| v >= 0.0);
    let valid = agents.iter().all(|agent| {
        agent
            .as_object()
            .is_some_and(|agent| agent.keys().all(|key| KEYS.contains(&key.as_str())))
            && agent["key"]
                .as_str()
                .is_some_and(|v| matches!(v.as_bytes(), [b'a', digit] if digit.is_ascii_digit()))
            && one_of(&agent["kind"], &["saved", "helper"]).is_some()
            && sized(&agent["name"], 60)
            && sized(&agent["role"], 80)
            && agent.get("family").is_none_or(family)
            && agent.get("agentId").is_none_or(|v| json::id(v).is_some())
            && one_of(
                &agent["status"],
                &[
                    "queued",
                    "running",
                    "done",
                    "failed",
                    "timed-out",
                    "stopped",
                ],
            )
            .is_some()
            && positive(&agent["credits"])
            && agent["elapsedMs"]
                .as_f64()
                .is_some_and(|v| v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&v))
            && agent["report"].is_string()
    });
    (valid && positive(&result["totalCredits"])).then(|| Subagents {
        agents: agents
            .iter()
            .map(|agent| Object::pick(agent, &KEYS))
            .collect(),
        total_credits: result["totalCredits"].clone(),
    })
}

fn workflow(output: &Value) -> Option<Workflow> {
    let result = output.get("result")?;
    Some(Workflow {
        workflow_id: json::id(&result["workflowId"])?.into(),
        revision: json::id(&result["revision"])?.into(),
        name: result["definition"]["name"].as_str()?.into(),
    })
}

async fn readable(
    w: &WorkspaceTx<'_>,
    member: Uuid,
    workflows: Vec<BlockingWorkflow>,
) -> Result<Vec<BlockingWorkflow>, EntryError> {
    if workflows.is_empty() {
        return Ok(workflows);
    }
    let ids = workflows
        .iter()
        .filter_map(|workflow| workflow.id.parse::<Uuid>().ok())
        .collect::<Vec<_>>();
    let rows =
        w.tx.query(
            &format!(
                "SELECT DISTINCT g.workflow_id FROM {} g JOIN {} m ON m.id=$1 AND m.removed_at IS NULL
                 WHERE g.workflow_id=ANY($2) AND (g.membership_id=m.id
                   OR EXISTS (SELECT 1 FROM {} mt WHERE mt.team_id=g.team_id AND mt.membership_id=m.id))",
                w.table("tf_workflow_grants"),
                w.table("tf_memberships"),
                w.table("tf_member_teams")
            ),
            &[&member, &ids],
        )
        .await
        .map_err(|e| operation_error(w.version, e))?;
    let allowed = rows
        .iter()
        .map(|row| row.try_get(0))
        .collect::<Result<Vec<Uuid>, _>>()?;
    Ok(workflows
        .into_iter()
        .filter(|workflow| workflow.id.parse().is_ok_and(|id| allowed.contains(&id)))
        .collect())
}

pub(super) async fn load(
    w: &WorkspaceTx<'_>,
    policy: &mut Policy,
    member: Uuid,
    rows: &[Row],
    saved: &Saved,
) -> Result<HashMap<String, Assets>, EntryError> {
    let mut found = HashMap::new();
    for row in rows {
        for call in row.calls.iter().filter(|call| call["detailed"] == true) {
            let (Some(id), Some(tool), Some(status)) = (
                call["id"].as_str(),
                call["tool"].as_str(),
                call["status"].as_str(),
            ) else {
                continue;
            };
            let output = &call["output"];
            let mut assets = Assets::default();
            if tool == "agents.delegate" {
                assets.subagents = subagents(output);
            }
            if status == "completed" {
                assets.apps = apps(tool, output, saved);
                let mut sources = call["retained"].as_array().cloned().unwrap_or_default();
                sources.extend(row.generated());
                if let Some(change) = row_change(call) {
                    let mut sources = sources.clone();
                    sources.push(table_rows(&change.table_id, &change.revision));
                    if policy
                        .authorize(w, &sources.into(), Context::Result)
                        .await?
                        .is_none()
                    {
                        assets.row_change = Some(change);
                    }
                }
                if let Some(view) = row_view(call) {
                    sources.extend(
                        call["outputSources"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .cloned(),
                    );
                    sources.push(table_rows(&view.table_id, &view.revision));
                    if policy
                        .authorize(w, &sources.into(), Context::Result)
                        .await?
                        .is_none()
                    {
                        assets.row_view = Some(view);
                    }
                }
                if tool == "workflows.read" && output.get("result").is_some() {
                    let mut allowed = Vec::new();
                    if let Some(workflow) = workflow(output) {
                        let source = json!([{"kind": "workflow-definition",
                            "workflowId": workflow.workflow_id, "revision": workflow.revision}]);
                        if policy
                            .authorize(w, &source, Context::Receipt)
                            .await?
                            .is_none()
                        {
                            allowed.push(workflow);
                        }
                    }
                    assets.workflows = Some(allowed);
                }
                assets.blocking_workflows =
                    readable(w, member, outcome::blocking(tool, status, output)).await?;
            }
            found.insert(id.to_owned(), assets);
        }
    }
    Ok(found)
}
