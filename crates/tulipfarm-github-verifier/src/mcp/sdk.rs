use super::super::{RateLimited, rate_limited};
use super::{Check, Unavailable, Value};
use base64::{
    Engine, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use indexmap::IndexMap;
use serde::Deserialize;

type Object = IndexMap<String, Json>;

pub(super) fn tool_schema(schema: &Value) -> bool {
    schema["type"] == "object"
        && schema.get("properties").is_none_or(|v| {
            v.as_object()
                .is_some_and(|props| props.values().all(|s| s.is_object() || s.is_array()))
        })
        && schema.get("required").is_none_or(|v| {
            v.as_array()
                .is_some_and(|keys| keys.iter().all(Value::is_string))
        })
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Json {
    Object(Object),
    Array(Vec<Json>),
    String(String),
    Number(f64),
    Bool(bool),
    Null,
}

fn index(key: &str) -> u32 {
    if key.starts_with('+') || (key.starts_with('0') && key.len() > 1) {
        return u32::MAX;
    }
    key.parse().unwrap_or(u32::MAX)
}

pub(super) fn contract(value: Value) -> Check<String> {
    let value: Json = serde_json::from_value(value).map_err(|_| Unavailable)?;
    let mut text = String::new();
    value.write(&mut text, true, 0)?;
    Ok(text)
}

impl Json {
    fn write(&self, text: &mut String, sorted: bool, depth: usize) -> Check<()> {
        if depth >= 64 && matches!(self, Self::Array(_) | Self::Object(_)) {
            return Err(Unavailable);
        }
        match self {
            Self::Null => text.push_str("null"),
            Self::Bool(v) => text.push_str(if *v { "true" } else { "false" }),
            Self::String(s) => text.push_str(&serde_json::to_string(s).map_err(|_| Unavailable)?),
            Self::Number(n) => text.push_str(ryu_js::Buffer::new().format_finite(*n)),
            Self::Array(items) => {
                text.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i != 0 {
                        text.push(',');
                    }
                    item.write(text, sorted, depth + 1)?;
                }
                text.push(']');
            }
            Self::Object(fields) => {
                text.push('{');
                let mut entries: Vec<_> = fields.iter().collect();
                if sorted {
                    entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                }
                entries.sort_by_key(|(key, _)| index(key));
                for (i, (key, value)) in entries.into_iter().enumerate() {
                    if i != 0 {
                        text.push(',');
                    }
                    text.push_str(&serde_json::to_string(key).map_err(|_| Unavailable)?);
                    text.push(':');
                    value.write(text, sorted, depth + 1)?;
                }
                text.push('}');
            }
        }
        Ok(())
    }

    fn object(&mut self) -> Check<&mut Object> {
        match self {
            Self::Object(obj) => Ok(obj),
            _ => Err(Unavailable),
        }
    }

    pub(super) fn checked(mut self, output: Option<&jsonschema::Validator>) -> Check<String> {
        let mut failed = String::new();
        if matches!(&self, Self::Object(obj) if matches!(obj.get("isError"), Some(Self::Bool(true))))
        {
            self.write(&mut failed, false, 0)?;
            return Err(if rate_limited(&failed) {
                RateLimited
            } else {
                Unavailable
            });
        }
        let obj = self.object()?;
        if !matches!(obj.get("isError"), None | Some(Self::Bool(false)))
            || !matches!(obj.get("structuredContent"), None | Some(Self::Object(_)))
        {
            return Err(Unavailable);
        }
        if let Some(meta) = obj.get_mut("_meta") {
            let meta = meta.object()?;
            const TASK: &str = "io.modelcontextprotocol/related-task";
            match meta.get("progressToken") {
                None | Some(Self::String(_)) => {}
                Some(Self::Number(n)) if n.fract() == 0.0 && n.abs() <= 9007199254740991.0 => {}
                _ => return Err(Unavailable),
            }
            if let Some(task) = meta.get_mut(TASK) {
                let task = task.object()?;
                string(task, "taskId")?;
                project(task, &["taskId"], false);
            }
            project(meta, &["progressToken", TASK], true);
        }
        let Self::Array(blocks) = obj
            .entry("content".to_owned())
            .or_insert_with(|| Self::Array(vec![]))
        else {
            return Err(Unavailable);
        };
        for block in blocks {
            content(block.object()?)?;
        }
        project(
            obj,
            &["_meta", "content", "structuredContent", "isError"],
            true,
        );
        let mut text = String::new();
        self.write(&mut text, false, 0)?;
        if text.len() > 131072 {
            return Err(Unavailable);
        }
        if let Some(schema) = output {
            let value: Value = serde_json::from_str(&text).map_err(|_| Unavailable)?;
            if !schema.is_valid(value.get("structuredContent").ok_or(Unavailable)?) {
                return Err(Unavailable);
            }
        }
        Ok(text)
    }
}

fn project(obj: &mut Object, keys: &[&str], loose: bool) {
    if !loose {
        obj.retain(|k, _| keys.contains(&k.as_str()));
    }
    obj.sort_by_cached_key(|k, _| keys.iter().position(|s| s == k).unwrap_or(keys.len()));
}

fn string<'a>(obj: &'a Object, key: &str) -> Check<&'a str> {
    match obj.get(key) {
        Some(Json::String(s)) => Ok(s),
        _ => Err(Unavailable),
    }
}

fn optional_strings(obj: &Object, keys: &[&str]) -> Check<()> {
    for key in keys {
        if obj.contains_key(*key) {
            string(obj, key)?;
        }
    }
    Ok(())
}

fn base64(data: &str) -> Check<()> {
    const DECODER: GeneralPurpose = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    let clean: Vec<_> = data.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.ends_with(b"=") && !clean.len().is_multiple_of(4) {
        return Err(Unavailable);
    }
    DECODER.decode(clean).map(|_| ()).map_err(|_| Unavailable)
}

fn timestamp(s: &str) -> bool {
    static ISO: std::sync::LazyLock<Option<regex::Regex>> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$").ok()
    });
    ISO.as_ref().is_some_and(|re| re.is_match(s))
        && s.get(..10)
            .is_some_and(|date| date.parse::<chrono::NaiveDate>().is_ok())
}

fn annotations(obj: &mut Object) -> Check<()> {
    if let Some(audience) = obj.get("audience")
        && !matches!(audience, Json::Array(a) if a.iter().all(|v| matches!(v, Json::String(s) if matches!(s.as_str(),"user"|"assistant"))))
    {
        return Err(Unavailable);
    }
    if let Some(priority) = obj.get("priority")
        && !matches!(priority, Json::Number(n) if (0.0..=1.0).contains(n))
    {
        return Err(Unavailable);
    }
    if obj.contains_key("lastModified") && !timestamp(string(obj, "lastModified")?) {
        return Err(Unavailable);
    }
    project(obj, &["audience", "priority", "lastModified"], false);
    Ok(())
}

fn icons(value: &mut Json) -> Check<()> {
    let Json::Array(items) = value else {
        return Err(Unavailable);
    };
    for item in items {
        let icon = item.object()?;
        string(icon, "src")?;
        optional_strings(icon, &["mimeType"])?;
        if icon.contains_key("theme") && !matches!(string(icon, "theme")?, "light" | "dark") {
            return Err(Unavailable);
        }
        if let Some(sizes) = icon.get("sizes")
            && !matches!(sizes, Json::Array(a) if a.iter().all(|s| matches!(s,Json::String(_))))
        {
            return Err(Unavailable);
        }
        project(icon, &["src", "mimeType", "sizes", "theme"], false);
    }
    Ok(())
}

fn content(obj: &mut Object) -> Check<()> {
    if let Some(meta) = obj.get_mut("_meta") {
        meta.object()?;
    }
    if let Some(a) = obj.get_mut("annotations") {
        annotations(a.object()?)?;
    }
    match string(obj, "type")? {
        "text" => {
            string(obj, "text")?;
            project(obj, &["type", "text", "annotations", "_meta"], false);
        }
        "image" | "audio" => {
            base64(string(obj, "data")?)?;
            string(obj, "mimeType")?;
            project(
                obj,
                &["type", "data", "mimeType", "annotations", "_meta"],
                false,
            );
        }
        "resource" => {
            let resource = obj.get_mut("resource").ok_or(Unavailable)?.object()?;
            string(resource, "uri")?;
            optional_strings(resource, &["mimeType"])?;
            if let Some(meta) = resource.get_mut("_meta") {
                meta.object()?;
            }
            let key = if string(resource, "text").is_ok() {
                "text"
            } else {
                base64(string(resource, "blob")?)?;
                "blob"
            };
            project(resource, &["uri", "mimeType", "_meta", key], false);
            project(obj, &["type", "resource", "annotations", "_meta"], false);
        }
        "resource_link" => {
            string(obj, "name")?;
            string(obj, "uri")?;
            optional_strings(obj, &["title", "description", "mimeType"])?;
            if !matches!(obj.get("size"), None | Some(Json::Number(_))) {
                return Err(Unavailable);
            }
            if let Some(value) = obj.get_mut("icons") {
                icons(value)?;
            }
            project(
                obj,
                &[
                    "name",
                    "title",
                    "icons",
                    "uri",
                    "description",
                    "mimeType",
                    "size",
                    "annotations",
                    "_meta",
                    "type",
                ],
                false,
            );
        }
        _ => return Err(Unavailable),
    }
    Ok(())
}
