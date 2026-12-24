use chrono::NaiveDateTime;
use serde::Serialize;
use serde_json::Value;
use url::Url;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Web {
    status: &'static str,
    urls: Vec<String>,
    failed_urls: Vec<String>,
    widened: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sources: Option<Vec<Source>>,
}

#[derive(Serialize)]
struct Source {
    url: String,
    title: String,
}

fn bounded(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|s| s.chars().count() <= max)
}

fn array(value: &Value, max: usize) -> Option<&[Value]> {
    let items = value.as_array()?;
    (items.len() <= max).then_some(items)
}

fn choice(value: &Value, choices: &[&'static str]) -> Option<&'static str> {
    choices.iter().copied().find(|s| value == *s)
}

fn running(call: &Value) -> bool {
    call["hasOutput"] != true && call["status"] == "running"
}

fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn public_url(value: &Value) -> Option<String> {
    let raw = trim(value.as_str()?).replace(['\t', '\n', '\r'], "");
    if raw.chars().count() > 2048 {
        return None;
    }
    let url = Url::parse(&raw).ok()?;
    let host = url.domain()?.trim_end_matches('.');
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !host.contains('.')
        || ["internal", "localhost", "local", "azurecontainerapps.io"]
            .into_iter()
            .any(|suffix| {
                host.strip_suffix(suffix)
                    .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('.'))
            })
    {
        return None;
    }
    Some(raw)
}

fn source(value: &Value) -> Option<Source> {
    bounded(&value["description"], 2000)?;
    let published = value.get("publishedAt")?;
    if !published.is_null() {
        bounded(published, 100)?;
    }
    Some(Source {
        url: public_url(&value["url"])?,
        title: trim(bounded(&value["title"], 500)?).to_owned(),
    })
}

fn retrieved_at(value: &Value) -> Option<()> {
    let time = value.as_str()?.strip_suffix('Z')?;
    let whole = match time.split_once('.') {
        Some((whole, fraction)) => {
            if fraction.is_empty() || !fraction.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            whole
        }
        None => time,
    };
    if whole.len() != 19 || whole.get(17..)? >= "60" {
        return None;
    }
    let parsed = NaiveDateTime::parse_from_str(whole, "%Y-%m-%dT%H:%M:%S").ok()?;
    (parsed.format("%Y-%m-%dT%H:%M:%S").to_string() == whole).then_some(())
}

fn web_result(result: &Value, requested: Option<&str>) -> Option<Web> {
    if result["kind"] != "public-web" || result["untrusted"] != true {
        return None;
    }
    let status = choice(
        &result["status"],
        &["success", "partial", "empty", "failed"],
    )?;
    let widened = result["widened"].as_bool()?;
    choice(&result["window"], &["day", "week", "any"])?;
    retrieved_at(&result["retrievedAt"])?;
    if let Some(instruction) = result.get("instruction") {
        bounded(instruction, 500)?;
    }
    let mut sources: Vec<Source> = Vec::new();
    for item in array(&result["sources"], 10)? {
        let item = source(item)?;
        if let Some(existing) = sources.iter_mut().find(|s| s.url == item.url) {
            existing.title = item.title;
        } else {
            sources.push(item);
        }
    }
    let mut failed_urls = Vec::new();
    for page in array(&result["pages"], 5)? {
        match page["status"].as_str()? {
            "read" => {
                page["text"].as_str()?;
                let item = source(page)?;
                if !item.title.is_empty() {
                    if let Some(existing) = sources.iter_mut().find(|s| s.url == item.url) {
                        existing.title = item.title;
                    } else if requested == Some(item.url.as_str()) {
                        sources.push(item);
                    }
                }
            }
            "failed" if page["error"] == "Page unavailable. Retry or paste the text." => {
                if let Some(reason) = page.get("reason") {
                    choice(
                        reason,
                        &[
                            "not-public",
                            "dns",
                            "upstream-4xx",
                            "upstream-5xx",
                            "empty",
                            "timeout",
                            "load-failed",
                            "scraper-error",
                        ],
                    )?;
                }
                failed_urls.push(public_url(&page["url"])?);
            }
            _ => return None,
        }
    }
    let mut urls: Vec<_> = requested.into_iter().map(str::to_owned).collect();
    urls.extend(
        sources
            .iter()
            .filter(|s| Some(s.url.as_str()) != requested)
            .map(|s| s.url.clone()),
    );
    Some(Web {
        status,
        urls,
        failed_urls,
        widened,
        query: None,
        sources: Some(sources),
    })
}

pub(super) fn web(call: &Value) -> Option<Web> {
    let tool = choice(&call["tool"], &["web.fetch", "web.search"])?;
    let requested = public_url(&call["input"]["url"]);
    let mut receipt =
        web_result(&call["output"]["result"], requested.as_deref()).unwrap_or_else(|| {
            let running = running(call);
            Web {
                status: if running { "running" } else { "failed" },
                urls: requested.iter().cloned().collect(),
                failed_urls: requested.filter(|_| !running).into_iter().collect(),
                widened: false,
                query: None,
                sources: None,
            }
        });
    if tool == "web.search" {
        receipt.query = bounded(&call["input"]["query"], 2000).map(str::to_owned);
    }
    Some(receipt)
}

#[derive(Serialize)]
pub(super) struct Knowledge {
    action: Option<&'static str>,
    status: &'static str,
    branches: Vec<Branch>,
}

#[derive(Serialize)]
struct Branch {
    index: u8,
    status: &'static str,
    reason: Option<String>,
    documents: Vec<Document>,
}

#[derive(Serialize)]
struct Document {
    title: String,
    passages: usize,
    partial: bool,
}

fn document(value: &Value) -> Option<Document> {
    let title = bounded(&value["title"], 512)?.to_owned();
    let completeness = choice(&value["completeness"], &["complete", "partial"])?;
    let mut partial = value["omitted"].as_bool()? || completeness == "partial";
    let passages = array(&value["passages"], 32)?;
    for passage in passages {
        partial |= passage["truncated"].as_bool()?;
    }
    Some(Document {
        title,
        passages: passages.len(),
        partial,
    })
}

fn branch(value: &Value) -> Option<Branch> {
    let index = value["index"].as_f64()?;
    if !(0.0..=2.0).contains(&index) || index.fract() != 0.0 {
        return None;
    }
    Some(Branch {
        index: index as u8,
        status: choice(
            &value["status"],
            &["evidence", "no-match", "unavailable", "failed"],
        )?,
        reason: match value.get("reason")? {
            Value::Null => None,
            reason => Some(reason.as_str()?.to_owned()),
        },
        documents: array(&value["documents"], 8)?
            .iter()
            .map(document)
            .collect::<Option<_>>()?,
    })
}

fn knowledge_result(result: &Value) -> Option<Knowledge> {
    let action = choice(&result["action"], &["search", "expand"])?;
    let branches: Vec<_> = array(&result["branches"], 3)?
        .iter()
        .map(branch)
        .collect::<Option<_>>()?;
    if branches.is_empty() {
        return None;
    }
    let failed = branches.iter().any(|b| b.status == "failed");
    let unavailable = branches.iter().any(|b| b.status == "unavailable");
    let mut documents = branches.iter().flat_map(|b| &b.documents);
    let status = if documents.clone().any(|d| d.passages > 0) {
        if failed || unavailable || documents.any(|d| d.partial) {
            "partial"
        } else {
            "success"
        }
    } else if failed {
        "failed"
    } else if unavailable {
        "unavailable"
    } else {
        "empty"
    };
    Some(Knowledge {
        action: Some(action),
        status,
        branches,
    })
}

pub(super) fn knowledge(call: &Value) -> Option<Knowledge> {
    if call["tool"] != "knowledge.retrieve" {
        return None;
    }
    let result = &call["output"]["result"];
    let status = if running(call) {
        "running"
    } else if result["provider"] != "knowledge" {
        "failed"
    } else if let Some(error) = result["error"].as_str() {
        match error {
            "knowledge-budget-exhausted" => "exhausted",
            "knowledge-round-pending" => "waiting",
            "knowledge-unavailable" => "unavailable",
            _ => "failed",
        }
    } else if let Some(activity) = knowledge_result(result) {
        return Some(activity);
    } else {
        "failed"
    };
    Some(Knowledge {
        action: choice(&call["input"]["action"], &["search", "expand"]),
        status,
        branches: Vec::new(),
    })
}
