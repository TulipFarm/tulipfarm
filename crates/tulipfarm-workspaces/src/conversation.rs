use serde_json::Value;
use tokio_postgres::types::Type;
use tulipfarm_db::WorkspaceTx;
use uuid::Uuid;

use crate::{EntryError, Store, entry::operation_error};

const PLAN_SOURCE_CHECKS: i32 = 19;
const PLAN_CONTENT_REVISION: i32 = 33;
const CONVERSATION_PINS: i32 = 43;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ConversationRead {
    Detail,
    Plans,
}

impl Store {
    pub async fn invalid_conversation_request(&self, user: String, workspace: Uuid) -> EntryError {
        self.runtime
            .transaction_with_error(workspace, move |w| {
                Box::pin(async move {
                    member_id(&w, &user).await?;
                    Ok(EntryError::Invalid)
                })
            })
            .await
            .unwrap_or_else(|e| e)
    }

    pub async fn read_conversation(
        &self,
        user: &str,
        workspace: Uuid,
        chat: Uuid,
        read: ConversationRead,
    ) -> Result<Value, EntryError> {
        let user = user.to_owned();
        self.runtime
            .transaction_with_error(workspace, move |w| {
                Box::pin(async move {
                    let member = member_id(&w, &user).await?;
                    let projection = match read {
                        ConversationRead::Detail => detail(&w),
                        ConversationRead::Plans => plans(&w),
                    };
                    let sql = format!("{} {projection}", visible(&w));
                    let row =
                        w.tx.query_typed_opt(
                            &sql,
                            &[
                                (&chat, Type::UUID),
                                (&user, Type::TEXT),
                                (&member, Type::UUID),
                            ],
                        )
                        .await
                        .map_err(|error| operation_error(w.version, error))?
                        .ok_or(EntryError::NotFound)?;
                    let value: Value = row.try_get(0)?;
                    if let Some(model) = value["model"].as_str()
                        && (model.is_empty()
                            || model.len() > 100
                            || !model.bytes().enumerate().all(|(i, b)| {
                                b.is_ascii_lowercase()
                                    || b.is_ascii_digit()
                                    || (i > 0 && matches!(b, b'.' | b'-' | b'_'))
                            }))
                    {
                        return Err(crate::entry::stored_data_error("conversation.model"));
                    }
                    Ok(value)
                })
            })
            .await
    }
}

use authorization::{member_id, visible};

pub(super) mod authorization {
    use super::{EntryError, Uuid, WorkspaceTx, operation_error};
    use tulipfarm_access::{AccessError, lock_and_resolve_member};

    pub(crate) async fn member_id(w: &WorkspaceTx<'_>, user: &str) -> Result<Uuid, EntryError> {
        lock_and_resolve_member(w.tx, w.schema, user)
            .await
            .map(|m| m.id)
            .map_err(|error| match error {
                AccessError::Pg(error) => operation_error(w.version, error),
                AccessError::Denied => EntryError::MembershipDenied,
                AccessError::InvalidPolicy(_) | AccessError::McpEgressDenied => {
                    EntryError::Internal
                }
            })
    }

    pub(crate) fn visible(w: &WorkspaceTx<'_>) -> String {
        format!(
            "WITH visible AS (
                   SELECT c.* FROM {chats} c
                   WHERE c.id=$1 AND c.kind='private' AND c.deleted_at IS NULL AND (
                     (c.project_id IS NULL AND c.owner_user_id=$2 AND c.owner_membership_id=$3)
                     OR EXISTS (SELECT 1 FROM {projects} p JOIN {members} pm ON pm.project_id=p.id
                       WHERE p.id=c.project_id AND pm.membership_id=$3 AND pm.removed_at IS NULL)
                   )
                 )",
            chats = w.table("tf_conversations"),
            projects = w.table("tf_projects"),
            members = w.table("tf_project_members"),
        )
    }
}

fn plans(w: &WorkspaceTx<'_>) -> String {
    if w.version < PLAN_SOURCE_CHECKS {
        return "SELECT json_build_object('plans',json_build_array()) FROM visible".into();
    }
    let revision = if w.version >= PLAN_CONTENT_REVISION {
        "p.content_revision"
    } else {
        "1"
    };
    format!(
        r#", recent AS (
          SELECT p.* FROM {plans} p JOIN visible c ON c.id=p.conversation_id
          ORDER BY p.created_at DESC,p.id DESC LIMIT 50
        ), states AS (
          SELECT t.plan_id, t.kind, unmet.required AND t.state IN ('pending','ready','blocked') AS prerequisite,
            CASE WHEN unmet.required AND t.state IN ('pending','ready','blocked') THEN 'blocked' ELSE t.state END AS state
          FROM recent p JOIN {tasks} t ON t.plan_id=p.id
          CROSS JOIN LATERAL (SELECT EXISTS (
            SELECT FROM jsonb_array_elements(p.planning->'prerequisites') check_item
            WHERE check_item->>'status'<>'verified' AND NOT coalesce((check_item->>'optional')::boolean,false)
              AND check_item->'tasks' ? t.key
          ) AS required) unmet
        ), summaries AS (
          SELECT p.id,p.created_at,json_build_object(
            'id',p.id,'title',p.title,'lifecycle',p.lifecycle,'version',p.version,
            'createdAt',p.created_at::text,'updatedAt',p.updated_at::text,
            'canControl',p.starter_user_id=$2 AND p.starter_membership_id=$3,
            'contentRevision',{revision},
            'counts',json_build_object('pending',n.pending,'ready',n.ready,'running',n.running,
              'verifying',n.verifying,'waiting-input',n.input,'waiting-approval',n.approval,
              'blocked',n.blocked,'completed',n.completed,'failed',n.failed,'cancelled',n.cancelled,'total',n.total),
            'outcome',CASE
              WHEN n.running+n.ready>0 THEN 'active'
              WHEN n.verifying+n.input+n.approval>0 THEN 'waiting'
              WHEN n.pending>0 THEN 'active'
              WHEN n.failed>0 THEN 'failed'
              WHEN n.blocked>0 OR (p.planning IS NOT NULL AND n.cancelled>0)
                THEN CASE WHEN n.prerequisite THEN 'waiting' ELSE 'failed' END
              WHEN n.total=0 THEN 'empty' ELSE 'completed' END
          ) AS item
          FROM recent p CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE state='pending') pending,
              count(*) FILTER (WHERE state='ready') ready,
              count(*) FILTER (WHERE state='running') running,
              count(*) FILTER (WHERE state='verifying') verifying,
              count(*) FILTER (WHERE state='waiting-input') input,
              count(*) FILTER (WHERE state='waiting-approval') approval,
              count(*) FILTER (WHERE state='blocked') blocked,
              count(*) FILTER (WHERE state='completed') completed,
              count(*) FILTER (WHERE state='failed') failed,
              count(*) FILTER (WHERE state='cancelled') cancelled,
              count(*) FILTER (WHERE state<>'cancelled') total,
              bool_or(prerequisite) prerequisite
            FROM states WHERE plan_id=p.id AND kind='work'
          ) n
        )
        SELECT json_build_object('plans',coalesce(
          (SELECT json_agg(item ORDER BY created_at DESC,id DESC) FROM summaries),'[]'))
        FROM visible"#,
        plans = w.table("tf_agent_plans"),
        tasks = w.table("tf_agent_plan_tasks"),
    )
}

fn detail(w: &WorkspaceTx<'_>) -> String {
    let pinned = if w.version >= CONVERSATION_PINS {
        format!(
            "EXISTS (SELECT 1 FROM {} WHERE conversation_id=c.id AND membership_id=$3)",
            w.table("tf_conversation_pins")
        )
    } else {
        "false".into()
    };
    format!(
        r#"SELECT json_build_object(
          'id',c.id,'title',c.title,'titleRevision',c.title_revision,
          'titleManual',c.title_manual,'archived',c.archived_at IS NOT NULL,
          'pinned',{pinned},'isClosed',coalesce((to_jsonb(c)->>'is_closed')::boolean,false),
          'activityAt',to_char(c.activity_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'createdAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'projectId',c.project_id,'agentId',(to_jsonb(c)->>'agent_id')::uuid,
          'model',(SELECT CASE WHEN status='completed' AND
            error_code ~ '^model-fallback:[a-z][a-z0-9-]*:(quota|model-unavailable|sign-in)(:|$)'
            THEN split_part(error_code,':',2) ELSE responder END
            FROM {turns} WHERE conversation_id=c.id AND responder NOT IN ('package-install-v1','schema-revert-v1')
            ORDER BY accepted_sequence DESC LIMIT 1))
          FROM visible c WHERE NOT EXISTS (SELECT 1 FROM {defaults} WHERE conversation_id=c.id)"#,
        turns = w.table("tf_conversation_turns"),
        defaults = w.table("tf_slack_default_turns"),
    )
}
