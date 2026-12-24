use super::json::{length, trim};
use chrono::NaiveDate;
use serde_json::Value;

type Check = fn(&Value) -> bool;
type Fields = &'static [(&'static str, Check)];

const READS: [(&str, &str); 6] = [
    ("gmail.", "Reading your Gmail data"),
    ("calendar.", "Reading your Google Calendar data"),
    ("drive.", "Reading your Google Drive data"),
    ("sheets.", "Reading your Google Sheets data"),
    ("docs.", "Reading your Google Docs data"),
    ("slides.", "Reading your Google Slides data"),
];
const LEGACY_ZONES: [&str; 39] = [
    "ACT",
    "AET",
    "AGT",
    "ART",
    "AST",
    "BET",
    "BST",
    "CAT",
    "CNT",
    "CST",
    "CTT",
    "EAT",
    "ECT",
    "IET",
    "IST",
    "JST",
    "MIT",
    "NET",
    "NST",
    "PLT",
    "PNT",
    "PRT",
    "PST",
    "SST",
    "VST",
    "US/Pacific-New",
    "SystemV/AST4",
    "SystemV/AST4ADT",
    "SystemV/CST6",
    "SystemV/CST6CDT",
    "SystemV/EST5",
    "SystemV/EST5EDT",
    "SystemV/HST10",
    "SystemV/MST7",
    "SystemV/MST7MDT",
    "SystemV/PST8",
    "SystemV/PST8PDT",
    "SystemV/YST9",
    "SystemV/YST9YDT",
];
const DOCUMENTS: [(&str, &str); 3] = [
    ("docx", "Create a Google Doc"),
    ("xlsx", "Create a Google Sheet"),
    ("pptx", "Create a Google Slides presentation"),
];
const LABELS: [(&str, &str); 59] = [
    ("gmail.messages.list", "Searching Gmail messages"),
    ("gmail.messages.get", "Reading a Gmail message"),
    ("gmail.messages.modify", "Change Gmail message labels"),
    ("gmail.messages.trash", "Move a Gmail message to trash"),
    ("gmail.messages.untrash", "Restore a Gmail message"),
    ("gmail.messages.send", "Send a Gmail message"),
    ("gmail.drafts.list", "Finding Gmail drafts"),
    ("gmail.drafts.get", "Reading a Gmail draft"),
    ("gmail.drafts.create", "Create a Gmail draft"),
    ("gmail.drafts.update", "Update a Gmail draft"),
    ("gmail.drafts.delete", "Delete a Gmail draft"),
    ("gmail.drafts.send", "Send a Gmail draft"),
    ("gmail.labels.list", "Listing Gmail labels"),
    ("gmail.labels.get", "Reading a Gmail label"),
    ("gmail.labels.create", "Create a Gmail label"),
    ("gmail.labels.update", "Update a Gmail label"),
    ("gmail.labels.delete", "Delete a Gmail label"),
    ("calendar.calendars.list", "Listing Google calendars"),
    ("calendar.calendars.get", "Reading Google calendar details"),
    ("calendar.calendars.create", "Create a Google calendar"),
    ("calendar.calendars.update", "Update a Google calendar"),
    ("calendar.calendars.delete", "Delete a Google calendar"),
    ("calendar.events.list", "Finding Google Calendar events"),
    ("calendar.events.get", "Reading a Google Calendar event"),
    ("calendar.events.create", "Create a Google Calendar event"),
    ("calendar.events.update", "Update a Google Calendar event"),
    ("calendar.events.delete", "Delete a Google Calendar event"),
    (
        "calendar.freebusy.query",
        "Checking Google Calendar availability",
    ),
    ("drive.files.list", "Searching Google Drive files"),
    ("drive.files.get", "Reading Google Drive file details"),
    ("drive.files.create", "Create a Google Drive file"),
    ("drive.files.update", "Update a Google Drive file"),
    ("drive.files.copy", "Copy a Google Drive file"),
    ("drive.files.trash", "Move a Google Drive file to trash"),
    ("drive.files.upload", "Upload a Google Drive file"),
    ("drive.files.download", "Downloading a Google Drive file"),
    ("drive.files.export", "Exporting a Google Drive file"),
    (
        "drive.permissions.list",
        "Listing Google Drive sharing permissions",
    ),
    (
        "drive.permissions.get",
        "Reading a Google Drive sharing permission",
    ),
    ("drive.permissions.create", "Share a Google Drive file"),
    (
        "drive.permissions.update",
        "Update a Google Drive sharing permission",
    ),
    (
        "drive.permissions.delete",
        "Remove a Google Drive sharing permission",
    ),
    (
        "sheets.spreadsheets.get",
        "Reading Google Sheets spreadsheet details",
    ),
    (
        "sheets.spreadsheets.create",
        "Create a Google Sheets spreadsheet",
    ),
    ("sheets.values.get", "Reading Google Sheets cells"),
    ("sheets.values.update", "Update Google Sheets cells"),
    ("sheets.values.append", "Append Google Sheets rows"),
    ("sheets.values.clear", "Clear Google Sheets cells"),
    ("sheets.values.batchGet", "Reading Google Sheets ranges"),
    ("sheets.values.batchUpdate", "Update Google Sheets ranges"),
    ("sheets.values.batchClear", "Clear Google Sheets ranges"),
    (
        "sheets.spreadsheets.batchUpdate",
        "Update Google Sheets structure and formatting",
    ),
    ("docs.documents.create", "Create a Google Docs document"),
    ("docs.documents.get", "Reading a Google Docs document"),
    (
        "docs.documents.batchUpdate",
        "Update a Google Docs document",
    ),
    (
        "slides.presentations.create",
        "Create a Google Slides presentation",
    ),
    (
        "slides.presentations.get",
        "Reading a Google Slides presentation",
    ),
    (
        "slides.presentations.pages.get",
        "Reading a Google Slides slide",
    ),
    (
        "slides.presentations.batchUpdate",
        "Update a Google Slides presentation",
    ),
];

pub(super) fn activity(tool: &str, call: &Value, stored: Option<&str>) -> Option<String> {
    let prefix = match tool {
        "google.read" => return Some(read(call, stored).into()),
        "google.propose" => "Preparing: ",
        "google.execute" => "Executing approved action: ",
        "google.status" => "Checking approval and outcome: ",
        _ => return None,
    };
    if tool == "google.propose" && call["tool"] == "google.propose" {
        let format = &call["document"]["format"];
        if let Some((_, label)) = DOCUMENTS.iter().find(|(name, _)| format == name) {
            return Some(format!("{prefix}{label}"));
        }
        let operation = &call["operation"];
        if valid(operation)
            && let Some((_, label)) = LABELS.iter().find(|(kind, _)| operation["kind"] == *kind)
        {
            return Some(format!("{prefix}{label}"));
        }
    }
    let stored = stored?;
    let label = stored.strip_prefix(prefix)?;
    LABELS
        .iter()
        .chain(&DOCUMENTS)
        .any(|(_, known)| *known == label)
        .then(|| stored.into())
}

fn read(call: &Value, stored: Option<&str>) -> &'static str {
    let service = if call["tool"] == "google.read"
        && let Some(kind) = call["operation"]["kind"].as_str()
    {
        READS.iter().find(|(service, _)| kind.starts_with(service))
    } else {
        READS.iter().find(|(service, label)| {
            stored == Some(*label)
                || LABELS
                    .iter()
                    .any(|(kind, old)| kind.starts_with(service) && stored == Some(*old))
        })
    };
    service.map_or("Reading your Google data", |(_, label)| label)
}

fn object(value: &Value, required: &[(&str, Check)], optional: &[(&str, Check)]) -> bool {
    fields_match(value, required, optional, "")
}

fn fields_match(
    value: &Value,
    required: &[(&str, Check)],
    optional: &[(&str, Check)],
    checked: &str,
) -> bool {
    value.as_object().is_some_and(|map| {
        required
            .iter()
            .all(|(key, check)| map.get(*key).is_some_and(check))
            && map.iter().all(|(key, value)| {
                (!checked.is_empty() && key == checked)
                    || required.iter().any(|(name, _)| name == key)
                    || optional
                        .iter()
                        .any(|(name, check)| name == key && check(value))
            })
    })
}

fn string(value: &Value, min: usize, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| (min..=max).contains(&length(s)))
}

fn chars(value: &Value, min: usize, max: usize, extra: &str) -> bool {
    string(value, min, max)
        && value.as_str().is_some_and(|s| {
            s.chars()
                .all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
        })
}

fn number(value: &Value, min: f64, max: f64) -> bool {
    value.as_f64().is_some_and(|n| (min..=max).contains(&n))
}

fn integer(value: &Value, min: u32, max: u32) -> bool {
    number(value, min.into(), max.into()) && value.as_f64().is_some_and(|n| n.fract() == 0.0)
}

fn list(value: &Value, min: usize, max: usize, check: Check) -> bool {
    value
        .as_array()
        .is_some_and(|items| (min..=max).contains(&items.len()) && items.iter().all(check))
}

fn choice(value: &Value, options: &[&str]) -> bool {
    value.as_str().is_some_and(|s| options.contains(&s))
}

fn any(_: &Value) -> bool {
    true
}
fn boolean(v: &Value) -> bool {
    v.is_boolean()
}
fn id(v: &Value) -> bool {
    chars(v, 1, 256, "_-")
}
fn calendar_id(v: &Value) -> bool {
    chars(v, 1, 320, "_@.-") && v != "." && v != ".."
}
fn text(v: &Value) -> bool {
    string(v, 0, 100_000)
}
fn title(v: &Value) -> bool {
    string(v, 1, 500)
}
fn query(v: &Value) -> bool {
    string(v, 0, 2000)
}
fn page_token(v: &Value) -> bool {
    string(v, 1, 2048)
}
fn page_size(v: &Value) -> bool {
    integer(v, 1, 100)
}
fn index(v: &Value) -> bool {
    integer(v, 0, 10_000_000)
}
fn sheet_id(v: &Value) -> bool {
    integer(v, 0, 2_147_483_647)
}
fn single_line(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.chars()
            .any(|c| c < ' ' || matches!(c, '\u{7f}' | '\u{2028}' | '\u{2029}'))
    })
}
fn range(v: &Value) -> bool {
    string(v, 1, 512) && v != "." && v != ".." && single_line(v)
}
fn email(v: &Value) -> bool {
    string(v, 1, 254)
        && v.as_str()
            .and_then(|s| s.split_once('@'))
            .is_some_and(|(local, domain)| {
                let mut labels: Vec<_> = domain.split('.').collect();
                let top = labels.pop().unwrap_or_default();
                !local.ends_with('\'')
                    && local.split('.').all(|part| {
                        !part.is_empty()
                            && part
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"_'+-".contains(&b))
                    })
                    && !labels.is_empty()
                    && labels.iter().all(|label| {
                        label.starts_with(|c: char| c.is_ascii_alphanumeric())
                            && label
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    })
                    && top.len() >= 2
                    && top.bytes().all(|b| b.is_ascii_alphabetic())
            })
}
fn mime(v: &Value) -> bool {
    let part = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
    };
    string(v, 1, 127)
        && v.as_str()
            .and_then(|s| s.split_once('/'))
            .is_some_and(|(kind, name)| part(kind) && part(name))
}
fn base64(v: &Value) -> bool {
    let Some(text) = v.as_str() else {
        return false;
    };
    let data = text
        .strip_suffix("==")
        .or_else(|| text.strip_suffix('='))
        .unwrap_or(text)
        .as_bytes();
    let padding = text.len() - data.len();
    let sextet = |b: u8| match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    text.len().is_multiple_of(4)
        && text.len() / 4 * 3 - padding.min(text.len()) <= 1_048_576
        && data.iter().all(|&b| sextet(b).is_some())
        && (padding == 0
            || data
                .last()
                .and_then(|&b| sextet(b))
                .is_some_and(|bits| bits.is_multiple_of(if padding == 2 { 16 } else { 4 })))
}
fn date(v: &str) -> Option<NaiveDate> {
    let b = v.as_bytes();
    let digits = |r: std::ops::Range<usize>| {
        b.get(r.clone())
            .filter(|s| s.iter().all(u8::is_ascii_digit))
            .and_then(|_| v[r].parse::<u32>().ok())
    };
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    NaiveDate::from_ymd_opt(
        i32::try_from(digits(0..4)?).ok()?,
        digits(5..7)?,
        digits(8..10)?,
    )
}
fn millis(v: &Value) -> Option<i64> {
    let s = v.as_str().filter(|s| s.is_ascii())?;
    let day = date(s.get(..10)?)?;
    let pair = |s: &str, max: i64| {
        (s.len() == 2 && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<i64>().ok())
            .flatten()
            .filter(|n| *n <= max)
    };
    let clock = s.get(10..)?.strip_prefix('T')?;
    if clock.len() < 9 || clock.get(2..3) != Some(":") || clock.get(5..6) != Some(":") {
        return None;
    }
    let seconds =
        pair(&clock[..2], 23)? * 3600 + pair(&clock[3..5], 59)? * 60 + pair(&clock[6..8], 59)?;
    let mut zone = &clock[8..];
    let mut fraction = 0;
    if let Some(rest) = zone.strip_prefix('.') {
        let end = rest.bytes().take_while(u8::is_ascii_digit).count();
        if end == 0 {
            return None;
        }
        fraction = format!("{:0<3.3}", &rest[..end]).parse().ok()?;
        zone = &rest[end..];
    }
    let offset = if zone == "Z" {
        0
    } else {
        let sign = match zone.as_bytes().first()? {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let (hours, minutes) = zone[1..].split_once(':')?;
        sign * (pair(hours, 23)? * 60 + pair(minutes, 59)?) * 60
    };
    let days = day.signed_duration_since(NaiveDate::default()).num_days();
    Some((days * 86400 + seconds - offset) * 1000 + fraction)
}
fn date_time(v: &Value) -> bool {
    millis(v).is_some()
}
fn day(v: &Value) -> bool {
    v.as_str().is_some_and(|s| date(s).is_some())
}
fn after(end: &Value, start: &Value) -> bool {
    millis(end) > millis(start)
}
fn zone(v: &Value) -> bool {
    string(v, 1, 100)
        && v.as_str().is_some_and(|s| {
            offset(s)
                || LEGACY_ZONES.iter().any(|zone| zone.eq_ignore_ascii_case(s))
                || (!s.eq_ignore_ascii_case("Factory")
                    && chrono_tz::Tz::from_str_insensitive(s).is_ok())
        })
}
fn offset(s: &str) -> bool {
    let Some(rest) = s.strip_prefix(['+', '-']) else {
        return false;
    };
    let digits = match rest.len() {
        5 if rest.as_bytes()[2] == b':' => rest.replacen(':', "", 1),
        2 | 4 => rest.into(),
        _ => return false,
    };
    digits.bytes().all(|b| b.is_ascii_digit())
        && digits.as_str() < "24"
        && digits.get(2..).is_none_or(|minutes| minutes < "60")
}
fn message(v: &Value) -> bool {
    fn recipients(v: &Value) -> bool {
        list(v, 0, 50, email)
    }
    object(
        v,
        &[
            ("to", |v| list(v, 1, 50, email)),
            ("subject", |v| string(v, 0, 500) && single_line(v)),
            ("body", text),
        ],
        &[
            ("cc", recipients),
            ("bcc", recipients),
            ("contentType", |v| choice(v, &["text/plain", "text/html"])),
            ("threadId", id),
            ("inReplyTo", |v| {
                string(v, 0, 254)
                    && v.as_str()
                        .and_then(|s| s.strip_prefix('<')?.strip_suffix('>')?.split_once('@'))
                        .is_some_and(|(local, domain)| {
                            !local.is_empty()
                                && local.bytes().all(|b| {
                                    b.is_ascii_alphanumeric()
                                        || b".!#$%&'*+-/=?^_`{|}~".contains(&b)
                                })
                                && !domain.is_empty()
                                && domain
                                    .bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
                        })
            }),
        ],
    )
}
fn label(v: &Value) -> bool {
    object(
        v,
        &[("name", title)],
        &[
            ("labelListVisibility", |v| {
                choice(v, &["labelShow", "labelShowIfUnread", "labelHide"])
            }),
            ("messageListVisibility", |v| choice(v, &["show", "hide"])),
        ],
    )
}
fn calendar(v: &Value) -> bool {
    object(
        v,
        &[("summary", title)],
        &[
            ("description", text),
            ("location", title),
            ("timeZone", |v| string(v, 1, 100)),
        ],
    )
}
fn event_time(v: &Value) -> bool {
    object(v, &[("date", day)], &[]) || object(v, &[("dateTime", date_time)], &[("timeZone", zone)])
}
fn event(v: &Value) -> bool {
    object(
        v,
        &[
            ("summary", title),
            ("start", event_time),
            ("end", event_time),
        ],
        &[
            ("description", text),
            ("location", title),
            ("attendees", |v| {
                list(v, 0, 100, |v| {
                    object(v, &[("email", email)], &[("displayName", title)])
                })
            }),
            ("recurrence", |v| {
                list(v, 0, 20, |v| {
                    string(v, 1, 1000)
                        && v.as_str()
                            .and_then(|s| s.split_once(':'))
                            .is_some_and(|(kind, rule)| {
                                matches!(kind, "RRULE" | "RDATE" | "EXDATE")
                                    && !rule.is_empty()
                                    && !rule.contains(['\r', '\n'])
                            })
                })
            }),
            ("visibility", |v| {
                choice(v, &["default", "public", "private", "confidential"])
            }),
            ("conferenceData", |v| {
                object(
                    v,
                    &[("createRequest", |v| {
                        object(
                            v,
                            &[("conferenceSolutionKey", |v| {
                                object(v, &[("type", |v| v == "hangoutsMeet")], &[])
                            })],
                            &[("requestId", |v| super::json::id(v).is_some())],
                        )
                    })],
                    &[],
                )
            }),
        ],
    ) && {
        let (start, end) = (&v["start"], &v["end"]);
        match (start["date"].as_str(), end["date"].as_str()) {
            (Some(start), Some(end)) => end > start,
            (None, None) => after(&end["dateTime"], &start["dateTime"]),
            _ => false,
        }
    }
}
fn updates(v: &Value) -> bool {
    choice(v, &["all", "externalOnly", "none"])
}
fn parent(v: &Value) -> bool {
    list(v, 0, 1, id)
}
fn file(v: &Value) -> bool {
    object(
        v,
        &[("name", title)],
        &[
            ("description", text),
            ("mimeType", mime),
            ("parents", parent),
        ],
    )
}
fn role(v: &Value) -> bool {
    choice(v, &["reader", "commenter", "writer"])
}
fn permission(v: &Value) -> bool {
    match v["type"].as_str() {
        Some("user" | "group") => object(
            v,
            &[("type", any), ("role", role), ("emailAddress", email)],
            &[],
        ),
        Some("domain") => object(
            v,
            &[
                ("type", any),
                ("role", role),
                ("domain", |v| chars(v, 1, 253, ".-")),
            ],
            &[("allowFileDiscovery", boolean)],
        ),
        Some("anyone") => object(
            v,
            &[("type", any), ("role", role)],
            &[("allowFileDiscovery", boolean)],
        ),
        _ => false,
    }
}
fn values(v: &Value) -> bool {
    list(v, 0, 1000, |v| {
        list(v, 0, 100, |v| {
            string(v, 0, 50_000) || v.is_number() || v.is_boolean() || v.is_null()
        })
    })
}
fn axis(v: &Value) -> bool {
    choice(v, &["ROWS", "COLUMNS"])
}
fn input_option(v: &Value) -> bool {
    choice(v, &["RAW", "USER_ENTERED"])
}
fn version(v: &Value) -> bool {
    string(v, 1, 19)
        && v.as_str()
            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_digit()))
}
fn ordered(v: &Value, start: &str, end: &str) -> bool {
    v.get(end)
        .is_none_or(|end| end.as_f64() > v.get(start).map_or(Some(0.0), Value::as_f64))
}
fn grid(v: &Value) -> bool {
    object(
        v,
        &[("sheetId", sheet_id)],
        &[
            ("startRowIndex", index),
            ("endRowIndex", index),
            ("startColumnIndex", index),
            ("endColumnIndex", index),
        ],
    ) && ordered(v, "startRowIndex", "endRowIndex")
        && ordered(v, "startColumnIndex", "endColumnIndex")
}
fn dimensions(v: &Value) -> bool {
    object(
        v,
        &[
            ("sheetId", sheet_id),
            ("dimension", axis),
            ("startIndex", index),
            ("endIndex", index),
        ],
        &[],
    ) && ordered(v, "startIndex", "endIndex")
}
fn sheet(v: &Value) -> bool {
    object(
        v,
        &[("title", title)],
        &[
            ("sheetId", sheet_id),
            ("gridProperties", |v| {
                object(
                    v,
                    &[],
                    &[
                        ("rowCount", |v| integer(v, 1, 100_000)),
                        ("columnCount", |v| integer(v, 1, 1000)),
                        ("frozenRowCount", index),
                        ("frozenColumnCount", index),
                    ],
                )
            }),
        ],
    )
}
fn cell_format(v: &Value) -> bool {
    fn shade(v: &Value) -> bool {
        number(v, 0.0, 1.0)
    }
    object(
        v,
        &[],
        &[
            ("backgroundColor", |v| {
                object(v, &[], &[("red", shade), ("green", shade), ("blue", shade)])
            }),
            ("horizontalAlignment", |v| {
                choice(v, &["LEFT", "CENTER", "RIGHT"])
            }),
            ("textFormat", |v| {
                object(
                    v,
                    &[],
                    &[
                        ("bold", boolean),
                        ("italic", boolean),
                        ("fontSize", |v| integer(v, 1, 100)),
                    ],
                )
            }),
        ],
    )
}
fn one(value: &Value, options: Fields) -> bool {
    options.iter().any(|option| object(value, &[*option], &[]))
}
fn sheet_request(v: &Value) -> bool {
    one(
        v,
        &[
            ("addSheet", |v| object(v, &[("properties", sheet)], &[])),
            ("deleteSheet", |v| object(v, &[("sheetId", sheet_id)], &[])),
            ("updateSheetProperties", |v| {
                object(
                    v,
                    &[
                        ("properties", |v| sheet(v) && v.get("sheetId").is_some()),
                        ("fields", |v| {
                            choice(v, &["title", "gridProperties", "title,gridProperties"])
                        }),
                    ],
                    &[],
                )
            }),
            ("repeatCell", |v| {
                object(
                    v,
                    &[
                        ("range", grid),
                        ("cell", |v| {
                            object(v, &[("userEnteredFormat", cell_format)], &[])
                        }),
                        ("fields", |v| v == "userEnteredFormat"),
                    ],
                    &[],
                )
            }),
            ("insertDimension", |v| {
                object(
                    v,
                    &[("range", dimensions)],
                    &[("inheritFromBefore", boolean)],
                )
            }),
            ("deleteDimension", |v| {
                object(v, &[("range", dimensions)], &[])
            }),
            ("autoResizeDimensions", |v| {
                object(v, &[("dimensions", dimensions)], &[])
            }),
            ("mergeCells", |v| {
                object(
                    v,
                    &[
                        ("range", grid),
                        ("mergeType", |v| {
                            choice(v, &["MERGE_ALL", "MERGE_COLUMNS", "MERGE_ROWS"])
                        }),
                    ],
                    &[],
                )
            }),
            ("unmergeCells", |v| object(v, &[("range", grid)], &[])),
        ],
    )
}
fn tab(v: &Value) -> bool {
    chars(v, 1, 256, "_.-")
}
fn revision(v: &Value) -> bool {
    string(v, 1, 512)
        && v.as_str()
            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_graphic()))
}
fn new_slide(v: &Value) -> bool {
    chars(v, 5, 50, "_:-") && v.as_str().is_some_and(|s| !s.starts_with([':', '-']))
}
fn slide_id(v: &Value) -> bool {
    chars(v, 1, 256, "_:-")
}
fn location(v: &Value) -> bool {
    object(
        v,
        &[("index", index)],
        &[("tabId", tab), ("segmentId", tab)],
    )
}
fn doc_range(v: &Value) -> bool {
    object(
        v,
        &[("startIndex", index), ("endIndex", index)],
        &[("tabId", tab), ("segmentId", tab)],
    ) && ordered(v, "startIndex", "endIndex")
}
fn points(v: &Value) -> bool {
    object(
        v,
        &[
            ("magnitude", |v| number(v, 0.0, 1000.0)),
            ("unit", |v| v == "PT"),
        ],
        &[],
    )
}
fn text_style(v: &Value) -> bool {
    object(
        v,
        &[],
        &[
            ("bold", boolean),
            ("italic", boolean),
            ("underline", boolean),
            ("strikethrough", boolean),
            ("fontSize", |v| {
                points(v)
                    && v["magnitude"]
                        .as_f64()
                        .is_some_and(|n| n > 0.0 && n <= 400.0)
            }),
        ],
    )
}
fn fields(v: &Value, names: &[&str]) -> bool {
    string(v, 1, 100)
        && v.as_str()
            .is_some_and(|s| s.split(',').all(|name| names.contains(&name)))
}
fn style_fields(v: &Value) -> bool {
    fields(
        v,
        &["bold", "italic", "underline", "strikethrough", "fontSize"],
    )
}
fn contains_text(v: &Value) -> bool {
    object(
        v,
        &[("text", |v| string(v, 1, 1000)), ("matchCase", boolean)],
        &[],
    )
}
fn paragraph_style(v: &Value) -> bool {
    object(
        v,
        &[],
        &[
            ("namedStyleType", |v| {
                choice(
                    v,
                    &[
                        "NORMAL_TEXT",
                        "TITLE",
                        "SUBTITLE",
                        "HEADING_1",
                        "HEADING_2",
                        "HEADING_3",
                        "HEADING_4",
                        "HEADING_5",
                        "HEADING_6",
                    ],
                )
            }),
            ("alignment", |v| {
                choice(v, &["START", "CENTER", "END", "JUSTIFIED"])
            }),
            ("lineSpacing", |v| number(v, 1.0, 1000.0)),
            ("spaceAbove", points),
            ("spaceBelow", points),
        ],
    )
}
fn doc_request(v: &Value) -> bool {
    one(
        v,
        &[
            ("insertText", |v| {
                object(v, &[("text", text), ("location", location)], &[])
            }),
            ("replaceAllText", |v| {
                object(
                    v,
                    &[("containsText", contains_text), ("replaceText", text)],
                    &[],
                )
            }),
            ("deleteContentRange", |v| {
                object(v, &[("range", doc_range)], &[])
            }),
            ("updateTextStyle", |v| {
                object(
                    v,
                    &[
                        ("range", doc_range),
                        ("textStyle", text_style),
                        ("fields", style_fields),
                    ],
                    &[],
                )
            }),
            ("updateParagraphStyle", |v| {
                object(
                    v,
                    &[
                        ("range", doc_range),
                        ("paragraphStyle", paragraph_style),
                        ("fields", |v| {
                            fields(
                                v,
                                &[
                                    "namedStyleType",
                                    "alignment",
                                    "lineSpacing",
                                    "spaceAbove",
                                    "spaceBelow",
                                ],
                            )
                        }),
                    ],
                    &[],
                )
            }),
            ("createParagraphBullets", |v| {
                object(
                    v,
                    &[
                        ("range", doc_range),
                        ("bulletPreset", |v| {
                            choice(
                                v,
                                &[
                                    "BULLET_DISC_CIRCLE_SQUARE",
                                    "BULLET_CHECKBOX",
                                    "NUMBERED_DECIMAL_ALPHA_ROMAN",
                                    "NUMBERED_DECIMAL_NESTED",
                                ],
                            )
                        }),
                    ],
                    &[],
                )
            }),
            ("insertTable", |v| {
                object(
                    v,
                    &[
                        ("rows", |v| integer(v, 1, 100)),
                        ("columns", |v| integer(v, 1, 20)),
                        ("location", location),
                    ],
                    &[],
                )
            }),
            ("insertPageBreak", |v| {
                object(v, &[("location", location)], &[])
            }),
        ],
    )
}
fn slide_range(v: &Value) -> bool {
    match v["type"].as_str() {
        Some("ALL") => object(v, &[("type", any)], &[]),
        Some("FIXED_RANGE") => {
            object(
                v,
                &[("type", any), ("startIndex", index), ("endIndex", index)],
                &[],
            ) && ordered(v, "startIndex", "endIndex")
        }
        _ => false,
    }
}
fn cell(v: &Value) -> bool {
    object(v, &[("rowIndex", index), ("columnIndex", index)], &[])
}
fn read_range(v: &Value) -> bool {
    object(v, &[("startIndex", index), ("endIndex", index)], &[])
        && matches!((v["startIndex"].as_f64(), v["endIndex"].as_f64()),
            (Some(start), Some(end)) if end > start && end - start <= 10_000.0)
}
fn slide_request(v: &Value) -> bool {
    one(
        v,
        &[
            ("createSlide", |v| {
                object(
                    v,
                    &[],
                    &[
                        ("objectId", new_slide),
                        ("insertionIndex", index),
                        ("slideLayoutReference", |v| {
                            object(
                                v,
                                &[("predefinedLayout", |v| {
                                    choice(
                                        v,
                                        &[
                                            "BLANK",
                                            "TITLE",
                                            "TITLE_AND_BODY",
                                            "TITLE_ONLY",
                                            "SECTION_HEADER",
                                            "TWO_COLUMNS",
                                        ],
                                    )
                                })],
                                &[],
                            )
                        }),
                    ],
                )
            }),
            ("deleteObject", |v| {
                object(v, &[("objectId", slide_id)], &[])
            }),
            ("duplicateObject", |v| {
                object(v, &[("objectId", slide_id)], &[])
            }),
            ("insertText", |v| {
                object(
                    v,
                    &[("objectId", slide_id), ("text", text)],
                    &[("insertionIndex", index), ("cellLocation", cell)],
                )
            }),
            ("deleteText", |v| {
                object(
                    v,
                    &[("objectId", slide_id), ("textRange", slide_range)],
                    &[("cellLocation", cell)],
                )
            }),
            ("replaceAllText", |v| {
                object(
                    v,
                    &[("containsText", contains_text), ("replaceText", text)],
                    &[("pageObjectIds", |v| list(v, 0, 100, slide_id))],
                )
            }),
            ("updateTextStyle", |v| {
                object(
                    v,
                    &[
                        ("objectId", slide_id),
                        ("textRange", slide_range),
                        ("style", text_style),
                        ("fields", style_fields),
                    ],
                    &[("cellLocation", cell)],
                )
            }),
            ("updateSlidesPosition", |v| {
                object(
                    v,
                    &[
                        ("slideObjectIds", |v| {
                            list(v, 1, 100, slide_id)
                                && v.as_array().is_some_and(|ids| {
                                    ids.iter()
                                        .enumerate()
                                        .all(|(index, id)| !ids[..index].contains(id))
                                })
                        }),
                        ("insertionIndex", index),
                    ],
                    &[],
                )
            }),
            ("updatePageElementTransform", |v| {
                object(
                    v,
                    &[
                        ("objectId", slide_id),
                        ("applyMode", |v| choice(v, &["RELATIVE", "ABSOLUTE"])),
                        ("transform", |v| {
                            object(
                                v,
                                &[
                                    ("scaleX", Value::is_number),
                                    ("scaleY", Value::is_number),
                                    ("shearX", Value::is_number),
                                    ("shearY", Value::is_number),
                                    ("translateX", Value::is_number),
                                    ("translateY", Value::is_number),
                                    ("unit", |v| choice(v, &["PT", "EMU"])),
                                ],
                                &[],
                            )
                        }),
                    ],
                    &[],
                )
            }),
            ("createShape", |v| {
                object(
                    v,
                    &[
                        ("shapeType", |v| {
                            choice(v, &["TEXT_BOX", "RECTANGLE", "ELLIPSE"])
                        }),
                        ("elementProperties", |v| {
                            object(v, &[("pageObjectId", slide_id)], &[])
                        }),
                    ],
                    &[("objectId", new_slide)],
                )
            }),
        ],
    )
}
fn mail_format(v: &Value) -> bool {
    choice(v, &["minimal", "full", "metadata", "raw"])
}
fn ranges(v: &Value) -> bool {
    list(v, 1, 20, range)
}
fn label_ids(v: &Value) -> bool {
    list(v, 0, 100, id)
}

pub(super) fn valid(v: &Value) -> bool {
    let Some(kind) = v["kind"].as_str() else {
        return false;
    };
    let (required, optional): (Fields, Fields) = match kind {
        "gmail.messages.list" => (
            &[],
            &[
                ("q", query),
                ("labelIds", |v| list(v, 0, 20, id)),
                ("pageToken", page_token),
                ("maxResults", page_size),
                ("includeSpamTrash", boolean),
            ],
        ),
        "gmail.messages.get" => (&[("messageId", id)], &[("format", mail_format)]),
        "gmail.messages.modify" => (
            &[("messageId", id)],
            &[("addLabelIds", label_ids), ("removeLabelIds", label_ids)],
        ),
        "gmail.messages.trash" | "gmail.messages.untrash" => (&[("messageId", id)], &[]),
        "gmail.messages.send" | "gmail.drafts.create" => (&[("message", message)], &[]),
        "gmail.drafts.list" => (
            &[],
            &[
                ("q", query),
                ("pageToken", page_token),
                ("maxResults", page_size),
            ],
        ),
        "gmail.drafts.get" => (&[("draftId", id)], &[("format", mail_format)]),
        "gmail.drafts.update" | "gmail.drafts.send" => {
            (&[("draftId", id), ("message", message)], &[])
        }
        "gmail.drafts.delete" => (&[("draftId", id)], &[]),
        "gmail.labels.list" => (&[], &[]),
        "gmail.labels.get" | "gmail.labels.delete" => (&[("labelId", id)], &[]),
        "gmail.labels.create" => (&[("label", label)], &[]),
        "gmail.labels.update" => (&[("labelId", id), ("label", label)], &[]),
        "calendar.calendars.list" => (&[], &[("pageToken", page_token), ("maxResults", page_size)]),
        "calendar.calendars.get" | "calendar.calendars.delete" => {
            (&[("calendarId", calendar_id)], &[])
        }
        "calendar.calendars.create" => (&[("calendar", calendar)], &[]),
        "calendar.calendars.update" => {
            (&[("calendarId", calendar_id), ("calendar", calendar)], &[])
        }
        "calendar.events.list" => (
            &[("calendarId", calendar_id)],
            &[
                ("q", query),
                ("timeMin", date_time),
                ("timeMax", date_time),
                ("singleEvents", boolean),
                ("orderBy", |v| v == "startTime"),
                ("pageToken", page_token),
                ("maxResults", page_size),
            ],
        ),
        "calendar.events.get" => (&[("calendarId", calendar_id), ("eventId", id)], &[]),
        "calendar.events.create" => (
            &[("calendarId", calendar_id), ("event", event)],
            &[("sendUpdates", updates)],
        ),
        "calendar.events.update" => (
            &[
                ("calendarId", calendar_id),
                ("eventId", id),
                ("event", event),
            ],
            &[("sendUpdates", updates)],
        ),
        "calendar.events.delete" => (
            &[("calendarId", calendar_id), ("eventId", id)],
            &[("sendUpdates", updates)],
        ),
        "calendar.freebusy.query" => (
            &[
                ("timeMin", date_time),
                ("timeMax", date_time),
                ("items", |v| {
                    list(v, 1, 50, |v| object(v, &[("id", calendar_id)], &[]))
                }),
            ],
            &[("timeZone", |v| {
                v.as_str()
                    .is_some_and(|s| (1..=100).contains(&length(trim(s))))
            })],
        ),
        "drive.files.list" => (
            &[],
            &[
                ("q", query),
                ("pageToken", page_token),
                ("pageSize", page_size),
                ("orderBy", |v| {
                    choice(v, &["name", "modifiedTime desc", "createdTime desc"])
                }),
            ],
        ),
        "drive.files.get" | "drive.files.trash" | "drive.files.download" => {
            (&[("fileId", id)], &[])
        }
        "drive.files.create" => (&[("file", file)], &[]),
        "drive.files.update" => (
            &[
                ("fileId", id),
                ("file", |v| {
                    object(
                        v,
                        &[],
                        &[
                            ("name", title),
                            ("description", text),
                            ("starred", boolean),
                            ("trashed", boolean),
                        ],
                    ) && v.as_object().is_some_and(|map| !map.is_empty())
                }),
            ],
            &[("addParents", parent), ("removeParents", parent)],
        ),
        "drive.files.copy" => (&[("fileId", id), ("file", file)], &[]),
        "drive.files.upload" => (
            &[("mimeType", mime), ("contentBase64", base64)],
            &[("fileId", id), ("file", file)],
        ),
        "drive.files.export" => (
            &[
                ("fileId", id),
                ("mimeType", |v| {
                    choice(
                        v,
                        &[
                            "application/pdf",
                            "text/plain",
                            "text/csv",
                            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                        ],
                    )
                }),
            ],
            &[],
        ),
        "drive.permissions.list" => (
            &[("fileId", id)],
            &[("pageToken", page_token), ("pageSize", page_size)],
        ),
        "drive.permissions.get" | "drive.permissions.delete" => {
            (&[("fileId", id), ("permissionId", id)], &[])
        }
        "drive.permissions.create" => (
            &[("fileId", id), ("permission", permission)],
            &[("sendNotificationEmail", boolean)],
        ),
        "drive.permissions.update" => {
            (&[("fileId", id), ("permissionId", id), ("role", role)], &[])
        }
        "sheets.spreadsheets.get" => (
            &[("spreadsheetId", id)],
            &[
                ("ranges", |v| list(v, 0, 20, range)),
                ("includeGridData", boolean),
            ],
        ),
        "sheets.spreadsheets.create" => (
            &[("title", title)],
            &[("sheets", |v| list(v, 0, 20, sheet))],
        ),
        "sheets.values.get" => (
            &[("spreadsheetId", id), ("range", range)],
            &[("valueRenderOption", |v| {
                choice(v, &["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"])
            })],
        ),
        "sheets.values.update" => (
            &[
                ("spreadsheetId", id),
                ("range", range),
                ("values", values),
                ("valueInputOption", input_option),
            ],
            &[("requiredVersion", version)],
        ),
        "sheets.values.append" => (
            &[
                ("spreadsheetId", id),
                ("range", range),
                ("values", values),
                ("valueInputOption", input_option),
            ],
            &[("insertDataOption", |v| {
                choice(v, &["INSERT_ROWS", "OVERWRITE"])
            })],
        ),
        "sheets.values.clear" => (
            &[("spreadsheetId", id), ("range", range)],
            &[("requiredVersion", version)],
        ),
        "sheets.values.batchGet" | "sheets.values.batchClear" => {
            (&[("spreadsheetId", id), ("ranges", ranges)], &[])
        }
        "sheets.values.batchUpdate" => (
            &[
                ("spreadsheetId", id),
                ("valueInputOption", input_option),
                ("data", |v| {
                    list(v, 1, 20, |v| {
                        object(
                            v,
                            &[("range", range), ("values", values)],
                            &[("majorDimension", axis)],
                        )
                    })
                }),
            ],
            &[("requiredVersion", version)],
        ),
        "sheets.spreadsheets.batchUpdate" => (
            &[
                ("spreadsheetId", id),
                ("requests", |v| list(v, 1, 100, sheet_request)),
            ],
            &[("requiredVersion", version)],
        ),
        "docs.documents.create" | "slides.presentations.create" => (&[("title", title)], &[]),
        "docs.documents.get" => (
            &[("documentId", id)],
            &[("selection", |v| match v["view"].as_str() {
                Some("outline") => object(v, &[("view", any)], &[]),
                Some("range") => object(
                    v,
                    &[("view", any), ("tabId", tab), ("range", read_range)],
                    &[("segmentId", tab)],
                ),
                _ => false,
            })],
        ),
        "docs.documents.batchUpdate" => (
            &[
                ("documentId", id),
                ("requests", |v| list(v, 1, 100, doc_request)),
            ],
            &[("requiredRevisionId", revision)],
        ),
        "slides.presentations.get" => (
            &[("presentationId", id)],
            &[("view", |v| choice(v, &["content", "outline"]))],
        ),
        "slides.presentations.pages.get" => (
            &[("presentationId", id), ("pageObjectId", slide_id)],
            &[("detail", |v| {
                object(
                    v,
                    &[],
                    &[
                        ("elementId", slide_id),
                        ("cellLocation", cell),
                        ("range", read_range),
                    ],
                ) && (v.get("elementId").is_some()
                    || (v.get("cellLocation").is_none() && v.get("range").is_none()))
            })],
        ),
        "slides.presentations.batchUpdate" => (
            &[
                ("presentationId", id),
                ("requests", |v| list(v, 1, 100, slide_request)),
            ],
            &[("requiredRevisionId", revision)],
        ),
        _ => return false,
    };
    let refined = match kind {
        "calendar.events.list" => {
            (v.get("orderBy").is_none() || v["singleEvents"] == true)
                && (v.get("timeMin").is_none()
                    || v.get("timeMax").is_none()
                    || after(&v["timeMax"], &v["timeMin"]))
        }
        "calendar.freebusy.query" => after(&v["timeMax"], &v["timeMin"]),
        _ => true,
    };
    refined && fields_match(v, required, optional, "kind")
}
