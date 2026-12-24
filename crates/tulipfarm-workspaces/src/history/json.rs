use serde_json::Value;
use uuid::Uuid;

pub(super) fn text(value: &Value) -> Option<&str> {
    value.as_str()
}

pub(super) fn length(value: &str) -> usize {
    value.chars().count()
}

pub(super) fn id(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let id = text
        .parse::<Uuid>()
        .ok()
        .filter(|_| text.len() == 36 && text.bytes().filter(|&b| b == b'-').count() == 4)?;
    let bytes = id.as_bytes();
    (id.is_nil()
        || text == "ffffffff-ffff-ffff-ffff-ffffffffffff"
        || ((1..=8).contains(&(bytes[6] >> 4)) && bytes[8] >> 6 == 2))
        .then_some(text)
}

pub(super) fn optional<'a, T>(
    value: &'a Value,
    key: &str,
    read: impl Fn(&'a Value) -> Option<T>,
) -> Option<Option<T>> {
    match value.get(key) {
        None => Some(None),
        Some(value) => read(value).map(Some),
    }
}

pub(super) fn slice(value: &str, limit: usize) -> &str {
    let mut used = 0;
    for (index, c) in value.char_indices() {
        used += c.len_utf16();
        if used > limit {
            return &value[..index];
        }
    }
    value
}

fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub(super) fn trim(value: &str) -> &str {
    value.trim_matches(space)
}

pub(super) fn collapse(value: &str) -> String {
    value
        .split(space)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub(super) fn saved(output: &Value) -> &Value {
    output.get("result").unwrap_or(output)
}
