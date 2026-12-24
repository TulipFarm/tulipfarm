use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::{Uuid, Variant};

#[derive(Serialize)]
pub(super) struct Image {
    index: u8,
    id: Uuid,
    state: String,
}

pub(super) fn receipt(
    call: &Value,
    turn: Uuid,
    running: bool,
    saved: &Value,
) -> Option<Vec<Image>> {
    let (count, hash) = call_hash(call)?;
    let mut images = Vec::new();
    for index in 0..count {
        let key = serde_json::to_vec(&("images.generate", "turn", turn, &hash, index)).ok()?;
        let mut bytes: [u8; 16] = Sha256::digest(key)[..16].try_into().ok()?;
        bytes[6] = (bytes[6] & 0x0f) | 0x80;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        let id = Uuid::from_bytes(bytes);
        let state = match saved.get(id.to_string()) {
            Some(value) => match value.as_str()? {
                state @ ("pending" | "saved" | "refused" | "failed" | "cancelled") => state,
                _ => return None,
            },
            None if running => "pending",
            None => continue,
        };
        images.push(Image {
            index,
            id,
            state: state.to_owned(),
        });
    }
    (!images.is_empty()).then_some(images)
}

fn call_hash(call: &Value) -> Option<(u8, String)> {
    if call["tool"] != "images.generate" || call["prompt"].as_str()?.is_empty() {
        return None;
    }
    let mut count = 1;
    for (key, value) in call.as_object()? {
        match key.as_str() {
            "tool" | "prompt" => {}
            "count" => {
                let number = value.as_f64()?;
                if !(1.0..=4.0).contains(&number) || number.fract() != 0.0 {
                    return None;
                }
                count = number as u8;
            }
            "aspect" if matches!(value.as_str()?, "square" | "portrait" | "landscape") => {}
            "preset"
                if matches!(
                    value.as_str()?,
                    "instagram-feed"
                        | "instagram-square"
                        | "instagram-story"
                        | "facebook-post"
                        | "linkedin-post"
                        | "x-post"
                        | "threads-post"
                        | "pinterest-pin"
                        | "tiktok-photo"
                        | "reddit-post"
                        | "youtube-thumbnail"
                        | "presentation-slide"
                ) => {}
            "channel"
                if matches!(
                    value.as_str()?,
                    "linkedin"
                        | "youtube"
                        | "facebook"
                        | "instagram"
                        | "threads"
                        | "pinterest"
                        | "tiktok"
                        | "x"
                        | "reddit"
                ) => {}
            "quality" if matches!(value.as_str()?, "standard" | "high") => {}
            "name" if (1..=120).contains(&value.as_str()?.chars().count()) => {}
            "folderId" if valid_uuid(value) => {}
            "sources" => {
                let sources = value.as_array()?;
                if sources.len() > 4 || !sources.iter().all(valid_uuid) {
                    return None;
                }
            }
            _ => return None,
        }
    }
    let count_value = Value::from(count);
    let standard = Value::from("standard");
    let empty = Value::Array(Vec::new());
    let mut fields = vec![
        &call["tool"],
        &call["prompt"],
        &count_value,
        &call["aspect"],
        &call["preset"],
        call.get("quality").unwrap_or(&standard),
        &call["name"],
        &call["folderId"],
        call.get("sources").unwrap_or(&empty),
    ];
    fields.extend(call.get("channel"));
    let bytes = serde_json::to_vec(&fields).ok()?;
    Some((count, hex::encode(Sha256::digest(bytes))))
}

fn valid_uuid(value: &Value) -> bool {
    let Some(text) = value.as_str().filter(|text| text.len() == 36) else {
        return false;
    };
    Uuid::parse_str(text).is_ok_and(|id| {
        id.is_nil()
            || text == "ffffffff-ffff-ffff-ffff-ffffffffffff"
            || (id.get_variant() == Variant::RFC4122 && (1..=8).contains(&id.get_version_num()))
    })
}
