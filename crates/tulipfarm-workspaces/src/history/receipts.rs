use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Details {
    #[serde(skip_serializing_if = "Option::is_none")]
    file_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_ids: Option<Vec<Uuid>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    import_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_skill: Option<SavedSkill>,
    #[serde(skip_serializing_if = "Option::is_none")]
    follow_up_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory_change: Option<MemoryChange>,
}

#[derive(Serialize)]
struct SavedSkill {
    id: Uuid,
    name: String,
}

#[derive(Serialize)]
struct MemoryChange {
    store: &'static str,
    operation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

fn id(value: &Value) -> Option<Uuid> {
    value.as_str()?.parse().ok()
}

fn memory_change(tool: &str, change: &Value) -> Option<MemoryChange> {
    let store = if tool.starts_with("memory.") {
        "memory"
    } else {
        "knowledge"
    };
    let operation = change["operation"].as_str()?;
    if change["store"] != store
        || !matches!(operation, "edit" | "forget" | "add" | "update" | "remove")
    {
        return None;
    }
    let title = match change.get("title") {
        None => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|s| s.chars().count() <= 512)?
                .to_owned(),
        ),
    };
    Some(MemoryChange {
        store,
        operation: operation.into(),
        title,
    })
}

pub(super) fn details(tool: &str, result: &Value) -> Details {
    let mut details = Details::default();
    match tool {
        "memory.edit" | "memory.forget" | "knowledge.add" | "knowledge.update"
        | "knowledge.remove"
            if result["status"] == "applied" =>
        {
            details.memory_change = memory_change(tool, &result["change"]);
        }
        "files.create" => details.file_id = id(&result["file"]["id"]),
        "followups.notify" | "followups.schedule" => {
            details.follow_up_id = id(&result["followUp"]["id"])
        }
        "skills.execute" if result["status"] == "completed" => {
            details.file_ids = result["files"]
                .as_array()
                .filter(|files| files.len() <= 64)
                .and_then(|files| files.iter().map(|file| id(&file["id"])).collect());
        }
        "skills.draft" | "skills.import" | "skills.import.select" | "skills.import.status" => {
            if tool == "skills.draft"
                && result["status"] == "saved"
                && let Some(id) = id(&result["skillId"])
                && let Some(name) = result["skillName"].as_str().filter(|s| !s.is_empty())
            {
                details.saved_skill = Some(SavedSkill {
                    id,
                    name: name.into(),
                });
            } else {
                details.import_id = id(&result["importId"]);
            }
        }
        _ => (),
    }
    details
}
