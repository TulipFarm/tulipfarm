use super::{assets, json, labels, outcome};
use crate::{EntryError, entry::operation_error, history_sources::installed};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use tokio_postgres::{Error, Row, types::Type};
use tulipfarm_db::WorkspaceTx;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Saved(HashMap<&'static str, HashMap<String, Value>>);

const POLICY_RECEIPTS: i32 = 113;
const PLAN_APPROVALS: i32 = 149;
const AUTO_PLANS: i32 = 175;

fn record_key(key: &str) -> String {
    if json::id(&key.into()).is_some() {
        key.to_lowercase()
    } else {
        key.into()
    }
}

fn wanted(call: &Value, hidden: bool) -> Vec<(&'static str, String)> {
    let id = call["id"].as_str().unwrap_or_default();
    let tool = call["tool"].as_str().unwrap_or_default();
    let completed = call["status"] == "completed";
    let input = &call["input"];
    let output = &call["output"];
    let mut keys = Vec::new();
    let mut want = |name, key: &str| keys.push((name, record_key(key)));
    if !hidden {
        let (proposal, batch) = labels::reference(input).unwrap_or_default();
        match tool {
            "google.status" | "google.execute" => {
                proposal.into_iter().for_each(|key| want("google", key))
            }
            "atlassian.proposal" | "atlassian.execute" => {
                proposal.into_iter().for_each(|key| want("atlassian", key))
            }
            "github.personal.execute" => batch.into_iter().for_each(|key| want("github", key)),
            "mcp.call" | "mcp.describe" => {
                if tool == "mcp.call" {
                    want("mcp-name", id);
                }
                if let Some(key) = labels::handle_key(id, input) {
                    want("mcp-catalog", &key);
                }
            }
            _ => (),
        }
        if completed && let Some(app) = assets::app(tool, output) {
            want("app", &app.app_id);
            if let Some(build) = &app.build_id {
                want("build", build);
            }
        }
    }
    match tool {
        "tables.propose" if completed => {
            want("later", id);
            if let Some(proposal) = outcome::proposal_id(output) {
                want("table", proposal);
            }
        }
        "agents.draft" if completed => want("draft", id),
        "mcp.call" if !completed => want("mcp-state", id),
        "api.request" if !completed => want("api", id),
        "coding.run" if !completed => want("coding", id),
        _ => (),
    }
    keys
}

fn table_policy(w: &WorkspaceTx<'_>, current: bool) -> String {
    if w.version < POLICY_RECEIPTS {
        return "false".into();
    }
    let automatic = if w.version < AUTO_PLANS {
        "jsonb_array_length(p.manifest->'plans')=1 AND p.manifest#>>'{plans,0,input,kind}' IN ('schema','import')"
    } else {
        "NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.manifest->'plans') item
          WHERE COALESCE(item#>>'{input,kind}','') NOT IN ('schema','import'))"
    };
    let plans = match (w.version < AUTO_PLANS, current) {
        (true, _) => automatic.to_owned(),
        (false, true) => format!("(policy.mode='auto' OR {automatic})"),
        (false, false) => "true".into(),
    };
    let receipts = w.table("tf_action_review_receipts");
    let receipt = "receipt.call_id=p.id AND receipt.conversation_id=p.conversation_id AND receipt.turn_id=p.turn_id
        AND receipt.action='create-table' AND receipt.result->>'digest'=p.digest";
    let policy = if current {
        format!(
            "JOIN {} policy ON policy.id=1 AND policy.revision=receipt.revision
             AND (policy.mode IN ('auto','risk') OR (policy.mode='ask' AND NOT ('create-table'=ANY(policy.actions))))",
            w.table("tf_action_review")
        )
    } else {
        String::new()
    };
    let workspace =
        format!("EXISTS (SELECT 1 FROM {receipts} receipt {policy} WHERE {receipt} AND {plans})");
    if w.version < PLAN_APPROVALS {
        return workspace;
    }
    let approval = if current {
        format!(
            "AND EXISTS (SELECT 1 FROM {} ap
               JOIN {} apa ON apa.plan_id=ap.id AND apa.revision=ap.content_revision
               WHERE ap.conversation_id=p.conversation_id AND ap.starter_user_id=p.user_id
               AND ap.starter_membership_id=p.membership_id AND ap.lifecycle='active')",
            w.table("tf_agent_plans"),
            w.table("tf_agent_plan_approvals")
        )
    } else {
        String::new()
    };
    format!(
        "({workspace} OR EXISTS (SELECT 1 FROM {receipts} receipt WHERE {receipt}
           AND receipt.result->>'decision'='plan-approval' AND {automatic} {approval}))"
    )
}

fn query(w: &WorkspaceTx<'_>, name: &str) -> (&'static str, String) {
    let table = |name: &str| w.table(name);
    match name {
        "google" | "atlassian" => {
            let relation = if name == "google" {
                "tf_google_proposals"
            } else {
                "tf_atlassian_proposals"
            };
            (
                relation,
                format!(
                    "SELECT id AS key,operation FROM {} WHERE id=ANY($1::uuid[]) AND membership_id=$2::uuid",
                    table(relation)
                ),
            )
        }
        "github" => (
            "tf_github_batches",
            format!(
                "SELECT id AS key,snapshot FROM {} WHERE id=ANY($1::uuid[]) AND membership_id=$2::uuid",
                table("tf_github_batches")
            ),
        ),
        "mcp-name" => (
            "tf_mcp_actions",
            format!(
                "SELECT id AS key,tool_name FROM {} WHERE id=ANY($1::uuid[]) AND requester->>'membershipId'=$2",
                table("tf_mcp_actions")
            ),
        ),
        "mcp-catalog" => (
            "tf_conversation_execution_steps",
            format!(
                "WITH wanted AS MATERIALIZED (
                   SELECT requested.key,current.turn_id,requested.key::jsonb->>1 AS handle
                   FROM unnest($1::text[]) requested(key)
                   JOIN {} current ON current.id=(requested.key::jsonb->>0)::uuid
                 ), offered AS (
                   SELECT DISTINCT ON (previous.turn_id,item->>'handle') previous.turn_id,item->>'handle' AS handle,item->>'name' AS name
                   FROM {} previous
                   CROSS JOIN LATERAL jsonb_array_elements(
                     CASE WHEN jsonb_typeof(previous.output->'result'->'tools')='array' THEN previous.output->'result'->'tools' ELSE '[]'::jsonb END) item
                   WHERE previous.turn_id IN (SELECT turn_id FROM wanted) AND item->>'handle' IN (SELECT handle FROM wanted)
                 )
                 SELECT wanted.key,offered.name FROM wanted JOIN offered USING (turn_id,handle)",
                table("tf_conversation_tool_calls"),
                table("tf_conversation_execution_steps")
            ),
        ),
        "app" => (
            "tf_apps",
            format!(
                "SELECT a.id AS key,a.slug,a.title,a.kind,a.public_name,a.live_release_id FROM {} a
                 WHERE a.id=ANY($1::uuid[]) AND a.archived_at IS NULL AND EXISTS (
                   SELECT 1 FROM {} g JOIN {} m ON m.id=$2::uuid AND m.removed_at IS NULL
                   WHERE g.app_id=a.id AND (g.grantee='workspace' OR g.membership_id=m.id
                     OR g.team_id IN (SELECT team_id FROM {} WHERE membership_id=m.id)))",
                table("tf_apps"),
                table("tf_app_grants"),
                table("tf_memberships"),
                table("tf_member_teams")
            ),
        ),
        "build" => (
            "tf_app_builds",
            format!(
                "SELECT id AS key,app_id,status FROM {} WHERE id=ANY($1::text[])",
                table("tf_app_builds")
            ),
        ),
        "later" => (
            "tf_conversation_tool_calls",
            format!(
                "SELECT call.id AS key FROM {calls} call WHERE call.id=ANY($1::uuid[]) AND EXISTS (
                   SELECT 1 FROM {calls} later WHERE later.turn_id=call.turn_id AND later.tool='tables.propose' AND later.sequence>call.sequence)",
                calls = table("tf_conversation_tool_calls")
            ),
        ),
        "table" => (
            "tf_table_proposals",
            format!(
                "SELECT p.id AS key,p.expires_at<=clock_timestamp() AS expired,jsonb_array_length(p.manifest->'plans') AS plans,
                   (SELECT decision FROM {decisions} WHERE proposal_id=p.id) AS decision,
                   (SELECT operation FROM {controls} WHERE proposal_id=p.id ORDER BY sequence DESC LIMIT 1) AS control,
                   r.completed,r.failed,
                   EXISTS (SELECT 1 FROM {proposals} n WHERE n.conversation_id=p.conversation_id AND n.membership_id=p.membership_id AND (n.created_at,n.id)>(p.created_at,p.id)
                     AND NOT EXISTS (SELECT 1 FROM {decisions} nd WHERE nd.proposal_id=n.id AND nd.decision='reject')
                     AND (n.manifest->>'revises'=p.id::text OR EXISTS (
                       SELECT 1 FROM jsonb_array_elements(n.manifest->'plans') np, jsonb_array_elements(p.manifest->'plans') op
                       WHERE np->'input'->>'kind'='schema' AND op->'input'->>'kind'='schema'
                         AND (np->'input'->>'tableId'=op->'input'->>'tableId'
                           OR (jsonb_typeof(np->'before')='null' AND jsonb_typeof(op->'before')='null'
                             AND lower(btrim(np->'after'->>'label'))=lower(btrim(op->'after'->>'label'))))))) AS superseded,
                   CASE WHEN {current} THEN 'current' WHEN {stopped} THEN 'stopped' ELSE 'none' END AS policy
                 FROM {proposals} p
                 CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE receipt->>'status'='completed')::int AS completed,count(*) FILTER (WHERE receipt->>'status'='failed')::int AS failed
                   FROM (SELECT DISTINCT ON(table_id) receipt FROM {receipts} WHERE proposal_id=p.id ORDER BY table_id,attempt DESC) latest) r
                 WHERE p.id=ANY($1::uuid[])",
                decisions = table("tf_table_proposal_decisions"),
                controls = table("tf_table_proposal_controls"),
                proposals = table("tf_table_proposals"),
                receipts = table("tf_table_proposal_receipts"),
                current = table_policy(w, true),
                stopped = table_policy(w, false)
            ),
        ),
        "draft" => (
            "tf_chat_authoring_drafts",
            format!(
                "SELECT c.id AS key,r.outcome->>'kind' AS kind,a.status AS definition,
                   r.outcome ? 'setupReceipt' AS has_setup,s.status AS setup
                 FROM {} c
                 JOIN {} d ON d.id=c.id AND d.turn_id=c.turn_id
                   AND d.conversation_id=c.conversation_id AND d.proposal->>'kind'='agent'
                 JOIN {} r ON r.draft_id=d.id AND r.membership_id=d.membership_id
                 LEFT JOIN {} a ON a.id=(r.outcome->'receipt'->>'commandId')::uuid
                   AND a.membership_id=d.membership_id AND a.user_id=d.user_id AND a.agent_id::text=d.proposal->>'targetId'
                 LEFT JOIN {} s ON s.id=(r.outcome->'setupReceipt'->>'commandId')::uuid
                   AND s.membership_id=d.membership_id AND s.user_id=d.user_id AND s.agent_id=a.agent_id
                   AND s.definition_command_id=a.id
                 WHERE c.id=ANY($1::uuid[]) AND c.tool='agents.draft' AND d.membership_id=$2::uuid AND d.user_id=$3",
                table("tf_conversation_tool_calls"),
                table("tf_chat_authoring_drafts"),
                table("tf_chat_authoring_decisions"),
                table("tf_agent_commands"),
                table("tf_agent_setup_commands")
            ),
        ),
        "mcp-state" => (
            "tf_mcp_actions",
            format!(
                "SELECT a.id AS key,r.status,c.deadline,d.decision,x.action_id AS cancelled,p.action_id AS permitted
                 FROM {} a LEFT JOIN {} c ON c.action_id=a.id LEFT JOIN {} r ON r.action_id=a.id
                 LEFT JOIN {} d ON d.action_id=a.id LEFT JOIN {} x ON x.action_id=a.id
                 LEFT JOIN {} p ON p.action_id=a.id WHERE a.id=ANY($1::uuid[])",
                table("tf_mcp_actions"),
                table("tf_mcp_claims"),
                table("tf_mcp_receipts"),
                table("tf_mcp_decisions"),
                table("tf_mcp_cancellations"),
                table("tf_mcp_policy_evaluations")
            ),
        ),
        "api" => (
            "tf_api_calls",
            format!(
                "SELECT a.id AS key,a.status,d.decision FROM {} a LEFT JOIN {} d ON d.call_id=a.id WHERE a.id=ANY($1::uuid[])",
                table("tf_api_calls"),
                table("tf_api_call_decisions")
            ),
        ),
        _ => (
            "tf_coding_runs",
            format!(
                "SELECT id AS key,status,decision FROM {} WHERE id=ANY($1::uuid[])",
                table("tf_coding_runs")
            ),
        ),
    }
}

async fn find_records(
    w: &WorkspaceTx<'_>,
    name: &'static str,
    keys: Vec<String>,
    sql: String,
    member: &str,
    user: &str,
) -> Result<(&'static str, Vec<Row>), Error> {
    let rows =
        w.tx.query_typed(
            &format!("SELECT r.key::text,to_jsonb(r) FROM ({sql}) r"),
            &[
                (&keys, Type::TEXT_ARRAY),
                (&member, Type::TEXT),
                (&user, Type::TEXT),
            ],
        )
        .await?;
    Ok((name, rows))
}

impl Saved {
    pub(super) fn find(&self, name: &str, key: &str) -> Option<&Value> {
        self.0.get(name)?.get(&record_key(key))
    }

    pub(super) async fn load<'a>(
        w: &WorkspaceTx<'_>,
        user: &str,
        member: Uuid,
        hidden: bool,
        calls: impl Iterator<Item = &'a Value>,
    ) -> Result<Self, EntryError> {
        let mut keys: HashMap<&'static str, BTreeSet<String>> = HashMap::new();
        for call in calls.filter(|call| call["detailed"] == true) {
            for (name, key) in wanted(call, hidden) {
                keys.entry(name).or_default().insert(key);
            }
        }
        let mut saved = Self::default();
        let member = member.to_string();
        if keys.is_empty() {
            return Ok(saved);
        }
        let (mut relations, mut lookups) = (Vec::new(), Vec::new());
        for (name, keys) in keys {
            let (relation, sql) = query(w, name);
            relations.push(w.table(relation));
            lookups.push((name, keys.into_iter().collect::<Vec<_>>(), sql));
        }
        let installed = installed(w, &relations)
            .await
            .map_err(|e| operation_error(w.version, e))?;
        let found = futures_util::future::try_join_all(
            lookups
                .into_iter()
                .zip(installed)
                .filter(|(_, installed)| *installed)
                .map(|((name, keys, sql), _)| find_records(w, name, keys, sql, &member, user)),
        )
        .await
        .map_err(|e| operation_error(w.version, e))?;
        for (name, rows) in found {
            let records = saved.0.entry(name).or_default();
            for row in rows {
                records.insert(row.try_get(0)?, row.try_get(1)?);
            }
        }
        Ok(saved)
    }
}
