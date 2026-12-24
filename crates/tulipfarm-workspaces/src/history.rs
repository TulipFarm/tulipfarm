use crate::{
    EntryError, Store,
    conversation::authorization::{member_id, visible},
    entry::{operation_error, stored_data_error},
    history_sources::{Authority, Checks, Context, HIDDEN, HistoryError, MCP, Policy},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio_postgres::types::Type;

const FOLLOW_UPS: i32 = 27;
const FOLLOW_UP_SOURCES: i32 = 54;
const PLAN_SWITCH: i32 = 89;
use tulipfarm_db::WorkspaceTx;
use uuid::Uuid;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct FollowUp {
    id: Uuid,
    instruction: String,
    requested_at: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    id: Uuid,
    status: String,
    generation: i32,
    epoch: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan_switch: Option<Switch>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stats: Option<Stats>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Stats {
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_text_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trace_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Switch {
    from_connection_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    from_account: Option<String>,
    to_connection_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    to_account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    version: u8,
    doc: DocumentRoot,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DocumentRoot {
    #[serde(rename = "type")]
    kind: String,
    content: Vec<Block>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Block {
    Paragraph {
        #[serde(skip_serializing_if = "Option::is_none")]
        content: Option<Vec<Inline>>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Inline {
    Text {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        marks: Option<Vec<Mark>>,
    },
    HardBreak,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Mark {
    Bold,
    Italic,
    Strike,
    Code,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillReference {
    skill_id: String,
    revision: String,
    name: String,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum Part {
    Text {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        content: Option<Document>,
    },
    Attachment {
        attachment_id: Uuid,
    },
    File {
        file_id: Uuid,
    },
    GoogleFile {
        file_id: String,
        name: String,
        mime_type: String,
    },
    Request {
        request_id: Uuid,
    },
    Response {
        response_id: Uuid,
    },
    Approval {
        approval_id: Uuid,
    },
    ApprovalResolution {
        approval_id: Uuid,
    },
    Skill(SkillReference),
    SkillUse(SkillReference),
    Compact {
        prompt: Option<String>,
        compaction_id: Option<Uuid>,
    },
    Compaction {
        compaction_id: Uuid,
        trigger: String,
        state: String,
        before_tokens: Option<i32>,
        after_tokens: Option<i32>,
        window_tokens: Option<i32>,
        error_code: Option<String>,
        handoff_status: Option<String>,
    },
    CodeSession {
        session_id: Uuid,
    },
}

fn clean(text: String) -> String {
    let Some(head) = text
        .trim_end_matches(|c: char| c != '\u{85}' && (c.is_whitespace() || c == '\u{feff}'))
        .strip_suffix("TULIPMEM")
    else {
        return text;
    };
    if head.is_empty() {
        return String::new();
    }
    if let Some(prefix) = head.strip_suffix('\n') {
        return prefix.strip_suffix('\r').unwrap_or(prefix).into();
    }
    text
}

fn part(p: &Value, assistant: bool) -> Option<Part> {
    let text = || p["text"].as_str().map(String::from);
    let id = |k: &str| Uuid::parse_str(p[k].as_str()?).ok();
    let string = |k: &str| p[k].as_str().map(String::from);
    Some(match p["kind"].as_str()? {
        "text" => Part::Text {
            text: if assistant { clean(text()?) } else { text()? },
            content: if p["rich_content"].is_null() {
                None
            } else {
                let doc: Document = serde_json::from_value(p["rich_content"].clone()).ok()?;
                if doc.version != 1
                    || doc.doc.kind != "doc"
                    || !(1..=128).contains(&doc.doc.content.len())
                {
                    return None;
                }
                Some(doc)
            },
        },
        "attachment" => Part::Attachment {
            attachment_id: id("attachment_id")?,
        },
        "file" => Part::File {
            file_id: id("file_id")?,
        },
        "google-file" => Part::GoogleFile {
            file_id: p["google_file"]["fileId"].as_str()?.into(),
            name: p["google_file"]["name"].as_str()?.into(),
            mime_type: p["google_file"]["mimeType"].as_str()?.into(),
        },
        "request" => Part::Request {
            request_id: id("request_id")?,
        },
        "response" => Part::Response {
            response_id: id("response_id")?,
        },
        "approval" => Part::Approval {
            approval_id: id("approval_id")?,
        },
        "approval-resolution" => Part::ApprovalResolution {
            approval_id: id("approval_id")?,
        },
        kind @ ("skill" | "skill-use") => {
            let reference = SkillReference {
                skill_id: string("skill_id")?,
                revision: string("skill_revision")?,
                name: string("skill_name")?,
            };
            if kind == "skill" {
                Part::Skill(reference)
            } else {
                Part::SkillUse(reference)
            }
        }
        "compact" => Part::Compact {
            prompt: text(),
            compaction_id: id("compaction_id"),
        },
        "compaction" => Part::Compaction {
            compaction_id: id("compaction_id")?,
            trigger: string("trigger")?,
            state: string("state")?,
            before_tokens: serde_json::from_value(p["before_tokens"].clone()).ok()?,
            after_tokens: serde_json::from_value(p["after_tokens"].clone()).ok()?,
            window_tokens: serde_json::from_value(p["window_tokens"].clone()).ok()?,
            error_code: string("error_code"),
            handoff_status: string("handoff_status"),
        },
        "code-session" => Part::CodeSession {
            session_id: id("code_session_id")?,
        },
        _ => return None,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    id: Uuid,
    sources: Value,
    origins: Vec<Value>,
    #[serde(skip)]
    replacement: Option<&'static str>,
    #[serde(skip)]
    concealed: bool,
    calls: Vec<Value>,
    sequence: i32,
    author: String,
    created_at: String,
    parts: Vec<Value>,
    turn: Option<Turn>,
    follow_up: Option<FollowUp>,
    stopped_turn_id: Option<Uuid>,
    turn_sequence: Option<i32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    id: Uuid,
    sequence: i32,
    author: String,
    created_at: String,
    parts: Vec<Part>,
    turn: Option<Turn>,
    tools: Vec<Receipt>,
    calendar_results: Vec<Calendar>,
    #[serde(skip_serializing_if = "Option::is_none")]
    follow_up: Option<Option<FollowUp>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stopped_turn_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_sequence: Option<i32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Transcript {
    messages: Vec<Message>,
    next_before: Option<i32>,
    #[serde(rename = "hasGitHubProposals")]
    proposals: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    id: Uuid,
    tool: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    activity_status: Option<&'static str>,
    activity: Option<&'static str>,
    narration: (),
    presentation: Presentation,
    web: (),
    #[serde(skip_serializing_if = "Option::is_none")]
    api: Option<()>,
    #[serde(skip_serializing_if = "Option::is_none")]
    execution: Option<()>,
    #[serde(skip_serializing_if = "Option::is_none")]
    knowledge: Option<()>,
}

#[derive(Serialize)]
struct Presentation {
    label: &'static str,
    brand: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Calendar {
    Unavailable {
        call_id: Uuid,
    },
    Events {
        call_id: Uuid,
        requested_at: String,
        events: Vec<Event>,
        continuation: &'static str,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    calendar_id: String,
    event_id: String,
    title: Option<String>,
    time: EventTime,
    join_url: (),
    event_url: (),
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum EventTime {
    Timed {
        starts_at: String,
        ends_at: String,
    },
    AllDay {
        starts_on: String,
        ends_before: String,
    },
}

fn calendar(call: &Value, call_id: Uuid) -> Option<Calendar> {
    let result = &call["result"];
    let page = &result["data"]["data"];
    if call["authorized"] != true
        || result["provider"] != "google-workspace"
        || result["untrusted"] != true
        || result["data"]["untrusted"] != true
        || result.get("error").is_some()
        || result["data"].get("error").is_some()
        || page.get("error").is_some()
    {
        return None;
    }
    let operation = &call["operation"];
    let calendar_id = operation["calendarId"].as_str().filter(|v| !v.is_empty())?;
    let list = operation["kind"] == "calendar.events.list";
    if calendar_id.len() > 320
        || matches!(calendar_id, "." | "..")
        || !calendar_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_@.-".contains(&b))
        || operation.as_object()?.len() != if list { 2 } else { 3 }
    {
        return None;
    }
    if !list {
        let id = operation["eventId"].as_str()?;
        if !(1..=256).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return None;
        }
    }
    let items = if list {
        page["items"].as_array()?.as_slice()
    } else {
        std::slice::from_ref(page)
    };
    let mut events = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in items {
        if item["status"] == "cancelled" {
            continue;
        }
        let id = item["id"].as_str().filter(|s| !s.is_empty())?;
        if (!list && operation["eventId"] != id) || item.get("error").is_some() {
            return None;
        }
        let start = &item["start"];
        let end = &item["end"];
        let time =
            if let (Some(a), Some(b)) = (start["dateTime"].as_str(), end["dateTime"].as_str()) {
                if chrono::DateTime::parse_from_rfc3339(a).ok()?
                    >= chrono::DateTime::parse_from_rfc3339(b).ok()?
                {
                    return None;
                }
                EventTime::Timed {
                    starts_at: a.into(),
                    ends_at: b.into(),
                }
            } else {
                let a = start["date"].as_str()?;
                let b = end["date"].as_str()?;
                if a.parse::<chrono::NaiveDate>().ok()? >= b.parse().ok()? {
                    return None;
                }
                EventTime::AllDay {
                    starts_on: a.into(),
                    ends_before: b.into(),
                }
            };
        if seen.insert(id) {
            events.push(Event {
                calendar_id: calendar_id.into(),
                event_id: id.into(),
                time,
                title: item["summary"]
                    .as_str()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned),
                join_url: (),
                event_url: (),
            });
        }
    }
    Some(Calendar::Events {
        call_id,
        requested_at: call["requestedAt"].as_str()?.into(),
        events,
        continuation: if page["nextPageToken"]
            .as_str()
            .is_some_and(|v| !v.is_empty())
        {
            "more-available"
        } else {
            "complete"
        },
    })
}

struct HistoryPage {
    rows: Vec<Row>,
    version: i32,
    next_before: Option<i32>,
    proposals: bool,
}

impl HistoryPage {
    fn assemble(self) -> Result<Vec<u8>, EntryError> {
        let concealed = self.rows.iter().any(|row| row.concealed);
        let mut messages = Vec::with_capacity(self.rows.len());
        for row in self.rows {
            let mut tools = Vec::new();
            let mut calendar_results = Vec::new();
            for call in row.calls {
                let id = serde_json::from_value(call["id"].clone())
                    .map_err(|_| stored_data_error("tool_call.id"))?;
                let detailed = call["calendar"] == true && call["detailed"] == true;
                let (label, brand) = if concealed {
                    ("Reading your Google data", "google")
                } else {
                    ("Reading your Google Calendar data", "google-calendar")
                };
                tools.push(Receipt {
                    id,
                    tool: call["tool"]
                        .as_str()
                        .ok_or_else(|| stored_data_error("tool_call.tool"))?
                        .into(),
                    status: call["status"]
                        .as_str()
                        .ok_or_else(|| stored_data_error("tool_call.status"))?
                        .into(),
                    activity_status: detailed.then_some("completed"),
                    activity: (detailed && !concealed).then_some(label),
                    narration: (),
                    presentation: Presentation {
                        label: if detailed { label } else { "Used a tool" },
                        brand: detailed.then_some(brand),
                    },
                    web: (),
                    api: detailed.then_some(()),
                    execution: detailed.then_some(()),
                    knowledge: detailed.then_some(()),
                });
                if call["calendar"] == true {
                    calendar_results
                        .push(calendar(&call, id).unwrap_or(Calendar::Unavailable { call_id: id }));
                }
            }
            let parts = if let Some(text) = row.replacement {
                vec![Part::Text {
                    text: text.into(),
                    content: None,
                }]
            } else {
                row.parts
                    .iter()
                    .map(|p| {
                        part(p, row.author == "assistant")
                            .ok_or_else(|| stored_data_error("message.part"))
                    })
                    .collect::<Result<_, _>>()?
            };
            messages.push(Message {
                id: row.id,
                sequence: row.sequence,
                author: row.author,
                created_at: row.created_at,
                parts,
                turn: row.turn,
                tools,
                calendar_results,
                follow_up: (self.version >= FOLLOW_UPS).then_some(row.follow_up),
                stopped_turn_id: row.stopped_turn_id,
                turn_sequence: row.turn_sequence,
            });
        }
        let mut bytes = serde_json::to_vec(&Transcript {
            messages,
            next_before: self.next_before,
            proposals: self.proposals,
        })
        .map_err(|_| EntryError::Internal)?;
        let digest = hex::encode(Sha256::digest(&bytes));
        bytes.pop();
        bytes.extend_from_slice(format!(",\"digest\":\"{digest}\"}}").as_bytes());
        Ok(bytes)
    }
}

impl Row {
    async fn authorize(
        &mut self,
        w: &WorkspaceTx<'_>,
        policy: &mut Policy,
    ) -> Result<(), EntryError> {
        let mut generated = None;
        for sources in &self.origins {
            generated = generated.or(policy.authorize(w, sources, Context::Receipt).await?);
        }
        if self.follow_up.is_some() && self.origins.is_empty() {
            generated = Some(HIDDEN);
        }
        if generated.is_some() {
            self.replacement = Some(if let Some(follow) = &mut self.follow_up {
                follow.instruction = "Follow-up unavailable".into();
                "This follow-up is unavailable because a source it used is no longer available."
            } else {
                HIDDEN
            });
        }
        if !self.sources.is_null() {
            let denial = policy.authorize(w, &self.sources, Context::Reply).await?;
            self.concealed = matches!(denial, Some(HIDDEN | MCP));
            self.replacement = denial.or(generated);
        }
        for call in &mut self.calls {
            let retained = policy
                .authorize(w, &call["retained"], Context::Receipt)
                .await?;
            let output = policy
                .authorize(w, &call["outputSources"], Context::Receipt)
                .await?;
            let detailed = generated.is_none() && retained.is_none() && output.is_none();
            let calendar = detailed
                && call["outputSources"].as_array().is_some_and(|items| {
                    items.iter().any(|s| {
                        s["kind"] == "google-integration"
                            && s["requiredScopes"].as_array().is_some_and(|v| {
                                v.iter()
                                    .any(|x| x == "https://www.googleapis.com/auth/calendar")
                            })
                    })
                });
            call["detailed"] = detailed.into();
            call["authorized"] = calendar.into();
        }
        Ok(())
    }
}

impl Store {
    pub async fn history_page(
        &self,
        user: &str,
        workspace: Uuid,
        chat: Uuid,
        before: Option<i32>,
        authority: &impl Authority,
    ) -> Result<Vec<u8>, HistoryError> {
        let mut checks = Checks::default();
        for attempt in 0..3 {
            let user = user.to_owned();
            let (page, next) = self
                .runtime
                .transaction_with_error(workspace, move |w| {
                    Box::pin(async move {
                        let member = member_id(&w, &user).await?;
                        let record =
                            w.tx.query_typed_opt(
                                &page_sql(&w),
                                &[
                                    (&chat, Type::UUID),
                                    (&user, Type::TEXT),
                                    (&member, Type::UUID),
                                    (&before, Type::INT4),
                                ],
                            )
                            .await
                            .map_err(|e| operation_error(w.version, e))?
                            .ok_or(EntryError::NotFound)?;
                        let mut rows: Vec<Row> = serde_json::from_value(record.try_get(2)?)
                            .map_err(|error| {
                                tracing::error!(category = ?error.classify(), version = w.version, "invalid history projection");
                                EntryError::Internal
                            })?;
                        let next_before = if rows.len() > 50 {
                            Some(rows[49].sequence)
                        } else {
                            None
                        };
                        rows.truncate(50);
                        rows.sort_unstable_by_key(|r| {
                            (r.turn_sequence.unwrap_or(r.sequence), r.sequence)
                        });
                        let mut policy = Policy::new(
                            workspace,
                            user,
                            member,
                            chat,
                            record.try_get::<_, Option<Uuid>>(0)?.is_some(),
                            checks,
                        );
                        for row in &mut rows {
                            row.authorize(&w, &mut policy).await?;
                        }
                        Ok::<_, EntryError>((
                            HistoryPage {
                                rows,
                                next_before,
                                version: w.version,
                                proposals: record.try_get(1)?,
                            },
                            policy.checks,
                        ))
                    })
                })
                .await?;
            if next.complete()? {
                return Ok(page.assemble()?);
            }
            if attempt == 2 {
                break;
            }
            drop(page);
            checks = next.resolve(authority).await?;
        }
        Err(HistoryError::Unavailable)
    }
}

fn page_sql(w: &WorkspaceTx<'_>) -> String {
    let (follow_join, follow) = if w.version >= FOLLOW_UPS {
        (
            format!(
                "LEFT JOIN {} f ON f.fired_message_id=m.id",
                w.table("tf_follow_ups")
            ),
            r#"CASE WHEN f.id IS NOT NULL THEN jsonb_build_object('id',f.id,'instruction',f.instruction,'requestedAt',to_char(f.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END"#,
        )
    } else {
        (String::new(), "NULL")
    };
    let origins = if w.version < FOLLOW_UPS {
        "'[]'::json".to_owned()
    } else {
        let sources = if w.version >= FOLLOW_UP_SOURCES {
            "ofu.sources"
        } else {
            "NULL::jsonb"
        };
        format!(
            r#"coalesce((SELECT json_agg(coalesce(nullif({sources},'null'),
             CASE WHEN ofu.origin='slack-reaction' THEN '[]'::jsonb END, os.sources))
          FROM {followups} ofu LEFT JOIN {steps} os ON os.turn_id=ofu.origin_turn_id
            AND os.call->>'tool' IN ('followups.schedule','followups.notify')
            AND os.output->'result'->'followUp'->>'id'=ofu.id::text
          WHERE ofu.id=f.id OR EXISTS(SELECT FROM {turns} ot
            WHERE ot.conversation_id=c.id AND (ot.source_message_id=m.id OR ot.response_message_id=m.id OR ot.id=r.turn_id)
            AND ((ofu.conversation_id=ot.conversation_id AND (ofu.id=ot.source_message_id OR ofu.fired_message_id=ot.source_message_id))
             OR ofu.fired_event_id IN (SELECT event_id FROM {dm} WHERE turn_id=ot.id AND conversation_id=ot.conversation_id
                UNION ALL SELECT event_id FROM {defaults} WHERE turn_id=ot.id AND conversation_id=ot.conversation_id)))), '[]'::json)"#,
            followups = w.table("tf_follow_ups"),
            steps = w.table("tf_conversation_execution_steps"),
            turns = w.table("tf_conversation_turns"),
            dm = w.table("tf_slack_dm_events"),
            defaults = w.table("tf_slack_default_turns"),
        )
    };
    let label = |column: &str| {
        format!(
            "CASE WHEN m.membership_id=$3 THEN (SELECT coalesce(a.identity->>'login',s.email) FROM {} s LEFT JOIN {} a ON a.id=s.github_account_id WHERE s.id=t.{column}) END",
            w.table("tf_subscription_connections"),
            w.table("tf_github_accounts")
        )
    };
    let switch = if w.version >= PLAN_SWITCH {
        format!(
            "CASE WHEN t.plan_switched_from IS NOT NULL AND t.plan_connection_used IS NOT NULL THEN jsonb_build_object('fromConnectionId',t.plan_switched_from,'fromAccount',{},'toConnectionId',t.plan_connection_used,'toAccount',{},'reason',t.plan_switch_reason) END",
            label("plan_switched_from"),
            label("plan_connection_used")
        )
    } else {
        "NULL".into()
    };
    let start = "coalesce((to_jsonb(t)->>'timing_requested_at')::timestamptz,t.timing_started_at)";
    format!(
        r#"{visible}
    SELECT c.project_id, EXISTS(SELECT FROM {calls} g JOIN {turns} gt ON gt.id=g.turn_id
        WHERE gt.conversation_id=c.id AND g.tool='github.personal.propose'),
      coalesce((SELECT json_agg(json_build_object(
        'id',m.id,'sequence',m.sequence,'author',m.author_kind,
        'createdAt',to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'sources',CASE WHEN r.message_id IS NOT NULL THEN coalesce(nullif(r.sources,'null'), 'false'::jsonb) END,
        'origins',{origins},
        'calls',coalesce((SELECT json_agg(json_build_object('id',g.id,'tool',g.tool,'status',g.status,
          'calendar',g.tool='google.read' AND s.call=jsonb_build_object('tool','google.read','operation',s.call->'operation') AND g.status='completed' AND s.output IS NOT NULL AND
             s.call->'operation'->>'kind' IN ('calendar.events.list','calendar.events.get'))
          ::jsonb || jsonb_build_object('operation',s.call->'operation',
          'requestedAt',to_char(g.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'retained',s.sources,'outputSources',CASE WHEN s.output IS NULL THEN '[]'::jsonb ELSE s.output->'sources' END,
          'result',CASE WHEN g.tool='google.read' THEN s.output->'result' END)
          ORDER BY g.created_at,g.sequence,g.id)
          FROM {calls} g LEFT JOIN {steps} s ON s.call_id=g.id AND s.turn_id=g.turn_id
          WHERE g.turn_id=t.id AND g.conversation_id=c.id),'[]'::json),
        'parts',parts.items,'followUp',{follow},
        'turn',CASE WHEN t.id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
          'id',t.id,'status',t.status,'generation',t.generation,'epoch',t.attempt_epoch,'errorCode',t.error_code,
          'mode',CASE WHEN (to_jsonb(t)->>'planning_mode')::boolean THEN 'plan' END,'planSwitch',{switch},
          'stats',CASE WHEN t.timing_finished_at IS NOT NULL THEN jsonb_build_object('model',t.responder,
            'firstTextMs',round(extract(epoch FROM t.timing_first_text_at-{start})*1000)::bigint,
            'durationMs',round(extract(epoch FROM t.timing_finished_at-{start})*1000)::bigint,
            'traceId',CASE WHEN (to_jsonb(t)->>'trace_sampled')::boolean THEN to_jsonb(t)->>'trace_id' END) END)) END,
        'stoppedTurnId',CASE WHEN st.status='cancelled' AND m.author_kind='assistant' THEN st.id END,
        'turnSequence',coalesce(t.accepted_sequence,
          (SELECT min(rt.accepted_sequence) FROM {turns} rt WHERE rt.conversation_id=m.conversation_id AND rt.response_message_id=m.id),
          st.accepted_sequence,parts.request_sequence,parts.approval_sequence,parts.compaction_sequence)
      ) ORDER BY m.sequence DESC)
      FROM (SELECT x.* FROM {messages} x WHERE x.conversation_id=c.id AND ($4 IS NULL OR x.sequence<$4)
            ORDER BY x.sequence DESC LIMIT 51) m
      LEFT JOIN {turns} t ON t.source_message_id=m.id
      LEFT JOIN {results} r ON r.message_id=m.id
      LEFT JOIN {turns} st ON st.id=r.turn_id
      {follow_join}
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(to_jsonb(p) ||
            CASE WHEN p.kind='compaction' THEN jsonb_build_object('trigger',k.trigger,'state',k.state,
            'before_tokens',k.before_tokens,'after_tokens',k.after_tokens,'window_tokens',k.window_tokens,
            'error_code',k.error_code,'handoff_status',h.status) ELSE '{{}}'::jsonb END ORDER BY p.ordinal) items,
          min(qt.accepted_sequence) request_sequence,min(aturn.accepted_sequence) approval_sequence,
          min(kt.accepted_sequence) compaction_sequence
        FROM {parts} p LEFT JOIN {responses} a ON a.id=p.response_id
        LEFT JOIN {requests} q ON q.conversation_id=p.conversation_id AND q.id=coalesce(p.request_id,a.request_id)
        LEFT JOIN {turns} qt ON qt.id=q.turn_id
        LEFT JOIN {approvals} ar ON ar.conversation_id=p.conversation_id AND ar.id=p.approval_id
        LEFT JOIN {turns} aturn ON aturn.id=ar.turn_id
        LEFT JOIN {compactions} k ON p.kind='compaction' AND k.id=(to_jsonb(p)->>'compaction_id')::uuid
        LEFT JOIN {handoffs} h ON h.compaction_id=k.id
        LEFT JOIN {turns} kt ON kt.id=k.turn_id
        WHERE p.message_id=m.id
      ) parts),'[]'::json)
    FROM visible c WHERE NOT EXISTS(SELECT FROM {defaults} WHERE conversation_id=c.id)"#,
        visible = visible(w),
        messages = w.table("tf_conversation_messages"),
        parts = w.table("tf_conversation_parts"),
        results = w.table("tf_conversation_results"),
        turns = w.table("tf_conversation_turns"),
        calls = w.table("tf_conversation_tool_calls"),
        steps = w.table("tf_conversation_execution_steps"),
        requests = w.table("tf_conversation_requests"),
        responses = w.table("tf_conversation_responses"),
        approvals = w.table("tf_conversation_approval_requests"),
        compactions = w.table("tf_conversation_compactions"),
        handoffs = w.table("tf_conversation_handoffs"),
        defaults = w.table("tf_slack_default_turns")
    )
}
