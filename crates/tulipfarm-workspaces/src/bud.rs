use std::{collections::HashMap, sync::LazyLock};

use chrono::{DateTime, SecondsFormat, Utc};
use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio_postgres::types::Type;
use tulipfarm_db::WorkspaceTx;
use uuid::Uuid;

use crate::{
    EntryError, Store,
    conversation::authorization::member_id,
    entry::{operation_error, stored_data_error},
};

const COOLDOWN_MS: i64 = 30 * 60_000;
const DEFAULT_NAME: &str = "Bud";
const FILLERS: [&str; 5] = ["follow-ups", "support", "week", "standup", "process"];
static NAME: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}][\p{L}\p{M}\p{N} '’-]*$").ok());
static SUGGESTED_NAME: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\p{L}[\p{L}\p{M}]{0,5}$").ok());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudState {
    conversation_id: Option<Uuid>,
    onboarding: String,
    bubbles_enabled: bool,
    snoozed_until: Option<String>,
    nudge: Option<Nudge>,
    preferences: Vec<Preference>,
    name: String,
    naming: String,
    name_suggestions: Option<Vec<String>>,
    output_style: String,
    output_style_custom: Option<String>,
}

impl BudState {
    pub fn needs_name_ideas(&self) -> bool {
        matches!(self.naming.as_str(), "pending" | "asked") && self.name_suggestions.is_none()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preference {
    id: Uuid,
    conversation_id: Uuid,
    topic: String,
    question: String,
    value: Option<String>,
    status: String,
    expected_revision: i32,
    saved_revision: Option<i32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Nudge {
    fingerprint: String,
    suggestion_id: String,
    question: String,
    presented: bool,
    action: Action,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Action {
    Prompt {
        prompt: String,
    },
    Open {
        destination: Destination,
        #[serde(
            default,
            rename = "sourcePicker",
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        source_picker: Option<SourcePicker>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Destination {
    Integrations,
    Files,
    Members,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum SourcePicker {
    Github,
    Slack,
    Google,
}

#[derive(Deserialize)]
struct Item {
    id: String,
    label: String,
    action: Action,
    #[serde(default, deserialize_with = "present")]
    facts: Option<String>,
}

#[derive(Deserialize)]
struct Pending {
    id: Uuid,
    question: String,
}

struct Presentation {
    active: Option<String>,
    last: Option<DateTime<Utc>>,
}

fn stored<T: DeserializeOwned>(value: Value, field: &'static str) -> Result<T, EntryError> {
    serde_json::from_value(value).map_err(|_| stored_data_error(field))
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn text(value: &str, field: &'static str) -> Result<String, EntryError> {
    let value =
        value.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
    if value.is_empty() {
        return Err(stored_data_error(field));
    }
    Ok(value.into())
}

fn name(value: &str, pattern: &Option<Regex>, field: &'static str) -> Result<String, EntryError> {
    let value = text(value, field)?;
    if !pattern
        .as_ref()
        .is_some_and(|pattern| pattern.is_match(&value))
    {
        return Err(stored_data_error(field));
    }
    Ok(value)
}

fn fingerprint(item: &Item) -> Result<String, EntryError> {
    #[derive(Serialize)]
    struct Identity<'a> {
        label: &'a str,
        action: &'a Action,
        #[serde(skip_serializing_if = "Option::is_none")]
        facts: Option<&'a str>,
    }
    let bytes = serde_json::to_vec(&Identity {
        label: &item.label,
        action: &item.action,
        facts: item.facts.as_deref(),
    })
    .map_err(|_| EntryError::Internal)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn suggestion(label: &str) -> Result<String, EntryError> {
    let mut rest = label.chars();
    let first = rest
        .next()
        .ok_or_else(|| stored_data_error("recommendation.label"))?;
    let first = if first.len_utf16() == 1 {
        first.to_lowercase().to_string()
    } else {
        first.to_string()
    };
    Ok(format!("Would you like to {first}{}?", rest.as_str()))
}

fn choose(
    items: Vec<(Item, String)>,
    seen: &HashMap<String, String>,
    shown: &Presentation,
    question: Option<String>,
    now: DateTime<Utc>,
) -> Result<Option<Nudge>, EntryError> {
    let active = shown
        .active
        .as_deref()
        .filter(|active| items.iter().any(|(_, fingerprint)| fingerprint == active));
    let busy = active
        .and_then(|active| seen.get(active))
        .is_some_and(|status| matches!(status.as_str(), "presented" | "opened"));
    let rested = shown
        .last
        .is_none_or(|last| now.timestamp_millis() - last.timestamp_millis() >= COOLDOWN_MS);
    for (item, fingerprint) in items {
        if FILLERS.contains(&item.id.as_str()) {
            continue;
        }
        let current = active == Some(fingerprint.as_str());
        let presented = match seen.get(&fingerprint) {
            Some(status) if status == "presented" && current => true,
            Some(_) => continue,
            None => false,
        };
        if (busy && !current) || (!presented && !rested) {
            continue;
        }
        return Ok(Some(Nudge {
            question: match question {
                Some(question) => question,
                None => suggestion(&item.label)?,
            },
            fingerprint,
            suggestion_id: item.id,
            presented,
            action: item.action,
        }));
    }
    Ok(None)
}

async fn nudge(
    w: &WorkspaceTx<'_>,
    member: Uuid,
    shown: Presentation,
    pending: Option<Value>,
    items: Option<Value>,
) -> Result<Option<Nudge>, EntryError> {
    let saved: Option<Vec<Item>> = items
        .map(|items| stored(items, "recommendation.items"))
        .transpose()?;
    if saved.as_ref().is_some_and(|items| items.len() > 5) {
        return Err(stored_data_error("recommendation.items"));
    }
    let pending: Option<Pending> = pending
        .map(|pending| stored(pending, "bud.pending"))
        .transpose()?;
    let question = pending.as_ref().map(|pending| pending.question.clone());
    let items = match pending {
        Some(pending) => vec![Item {
            id: format!("preference-{}", pending.id),
            label: pending.question.clone(),
            action: Action::Prompt {
                prompt: pending.question,
            },
            facts: None,
        }],
        None => saved.unwrap_or_default(),
    };
    if items.is_empty() {
        return Ok(None);
    }
    let items = items
        .into_iter()
        .map(|item| fingerprint(&item).map(|fingerprint| (item, fingerprint)))
        .collect::<Result<Vec<_>, _>>()?;
    let fingerprints: Vec<_> = items.iter().map(|(_, value)| value.as_str()).collect();
    let sql = format!(
        "SELECT fingerprint,status FROM {} WHERE membership_id=$1 AND fingerprint=ANY($2)",
        w.table("tf_bud_nudges")
    );
    let seen =
        w.tx.query_typed(
            &sql,
            &[(&member, Type::UUID), (&fingerprints, Type::TEXT_ARRAY)],
        )
        .await
        .map_err(|error| operation_error(w.version, error))?
        .iter()
        .map(|row| Ok((row.try_get(0)?, row.try_get(1)?)))
        .collect::<Result<_, tokio_postgres::Error>>()?;
    choose(items, &seen, &shown, question, Utc::now())
}

impl Store {
    pub async fn read_bud(
        &self,
        user: Uuid,
        workspace: Uuid,
    ) -> Result<Option<BudState>, EntryError> {
        self.runtime
            .transaction_with_error(workspace, move |w| {
                Box::pin(async move {
                    let member = member_id(&w, &user.to_string()).await?;
                    let sql = format!(
                        "SELECT b.conversation_id,b.onboarding,b.bubbles_enabled,b.snoozed_until,
                           b.last_presented_at,b.active_nudge,
                           to_jsonb(b)->>'assistant_name' AS assistant_name,
                           coalesce(to_jsonb(b)->>'naming','skipped') AS naming,
                           to_jsonb(b)->'name_suggestions' AS name_suggestions,
                           coalesce(to_jsonb(b)->>'output_style','plain') AS output_style,
                           to_jsonb(b)->>'output_style_custom' AS output_style_custom,
                           (SELECT coalesce(jsonb_agg(jsonb_build_object(
                               'id',p.id,'conversationId',p.conversation_id,'topic',p.topic,
                               'question',p.question,'value',p.value,'status',p.status,
                               'expectedRevision',p.expected_revision,'savedRevision',p.saved_revision
                             ) ORDER BY p.created_at DESC,p.id),'[]')
                            FROM (SELECT * FROM {preferences}
                              WHERE membership_id=$1 AND status IN ('asking','proposed','saved')
                              ORDER BY created_at DESC,id LIMIT 20) p) AS preferences,
                           (SELECT jsonb_build_object('id',id,'question',question) FROM {preferences}
                            WHERE membership_id=$1 AND status IN ('asking','proposed')) AS pending,
                           (SELECT s.items FROM {snapshots} s JOIN {refresh} r USING(membership_id)
                            WHERE s.membership_id=$1 AND r.status='ready' AND s.generation=r.generation
                              AND s.policy='event-driven-v1') AS items
                         FROM {state} b WHERE b.membership_id=$1",
                        preferences = w.table("tf_bud_preferences"),
                        snapshots = w.table("tf_recommendation_snapshots"),
                        refresh = w.table("tf_recommendation_refresh"),
                        state = w.table("tf_bud_state"),
                    );
                    let Some(row) =
                        w.tx.query_typed_opt(&sql, &[(&member, Type::UUID)])
                            .await
                            .map_err(|error| operation_error(w.version, error))?
                    else {
                        return Ok(None);
                    };
                    let onboarding: String = row.try_get("onboarding")?;
                    let bubbles_enabled: bool = row.try_get("bubbles_enabled")?;
                    let snoozed: Option<DateTime<Utc>> = row.try_get("snoozed_until")?;
                    let quiet = !bubbles_enabled
                        || onboarding == "active"
                        || snoozed.is_some_and(|until| {
                            until.timestamp_millis() > Utc::now().timestamp_millis()
                        });
                    let nudge = if quiet {
                        None
                    } else {
                        let shown = Presentation {
                            active: row.try_get("active_nudge")?,
                            last: row.try_get("last_presented_at")?,
                        };
                        nudge(
                            &w,
                            member,
                            shown,
                            row.try_get("pending")?,
                            row.try_get("items")?,
                        )
                        .await?
                    };
                    let assistant_name = row
                        .try_get::<_, Option<&str>>("assistant_name")?
                        .map(|value| name(value, &NAME, "bud.assistant_name"))
                        .transpose()?;
                    let names: Option<Vec<String>> = stored(
                        row.try_get::<_, Option<Value>>("name_suggestions")?
                            .unwrap_or_default(),
                        "bud.name_suggestions",
                    )?;
                    let name_suggestions = names
                        .map(|names| {
                            names
                                .iter()
                                .map(|value| {
                                    name(value, &SUGGESTED_NAME, "bud.name_suggestions")
                                })
                                .collect::<Result<_, _>>()
                        })
                        .transpose()?;
                    let mut preferences: Vec<Preference> =
                        stored(row.try_get("preferences")?, "bud.preferences")?;
                    for item in &mut preferences {
                        item.question = text(&item.question, "bud.preferences")?;
                        item.value = item
                            .value
                            .as_deref()
                            .map(|value| text(value, "bud.preferences"))
                            .transpose()?;
                    }
                    Ok(Some(BudState {
                        conversation_id: row.try_get("conversation_id")?,
                        onboarding,
                        bubbles_enabled,
                        name: assistant_name.unwrap_or_else(|| DEFAULT_NAME.into()),
                        naming: row.try_get("naming")?,
                        name_suggestions,
                        output_style: row.try_get("output_style")?,
                        output_style_custom: row.try_get("output_style_custom")?,
                        snoozed_until: snoozed
                            .map(|until| until.to_rfc3339_opts(SecondsFormat::Millis, true)),
                        nudge,
                        preferences,
                    }))
                })
            })
            .await
    }
}
