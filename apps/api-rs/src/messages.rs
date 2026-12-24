#![forbid(unsafe_code)]

pub fn cursor(query: Option<&str>) -> Option<Option<i32>> {
    let mut before = None;
    for (key, v) in url::form_urlencoded::parse(query.unwrap_or_default().as_bytes()) {
        if key != "before"
            || before.is_some()
            || v.starts_with('0')
            || !v.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        before = Some(v.parse().ok()?);
    }
    Some(before)
}
