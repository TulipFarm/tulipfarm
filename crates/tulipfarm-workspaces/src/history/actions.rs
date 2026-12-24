use serde::Serialize;
use serde_json::Value;
use url::Url;
use uuid::Uuid;

#[derive(Serialize)]
#[serde(
    tag = "action",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub(super) enum Integration {
    Connect {
        app: String,
    },
    Disconnect {
        connection_id: String,
    },
    Mcp {
        name: String,
        endpoint: String,
        authentication: String,
    },
    McpPackage {
        name: String,
        package: Package,
        settings: Vec<Setting>,
        egress: Vec<String>,
    },
}

#[derive(Serialize)]
pub(super) struct Package {
    registry: String,
    name: String,
    version: String,
}

#[derive(Serialize)]
pub(super) struct Setting {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    secret: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    required: Option<bool>,
}

fn string(value: &Value, min: usize, max: usize) -> Option<String> {
    let text = value.as_str()?;
    (min..=max)
        .contains(&text.chars().count())
        .then(|| text.to_owned())
}

fn setting(value: &Value) -> Option<Setting> {
    let name = value["name"].as_str()?;
    if !(1..=128).contains(&name.len())
        || name.starts_with(|c: char| c.is_ascii_digit())
        || !name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        || value
            .as_object()?
            .keys()
            .any(|key| !matches!(key.as_str(), "name" | "description" | "secret" | "required"))
    {
        return None;
    }
    Some(Setting {
        name: name.to_owned(),
        description: match value.get("description") {
            Some(description) => Some(string(description, 0, 300)?),
            None => None,
        },
        secret: value["secret"].as_bool()?,
        required: match value.get("required") {
            Some(required) => Some(required.as_bool()?),
            None => None,
        },
    })
}

fn mcp(result: &Value) -> Option<Integration> {
    let name = string(&result["name"], 1, 120)?;
    if let (Some(endpoint), Some(authentication)) = (
        result["endpoint"].as_str(),
        result["authentication"].as_str(),
    ) {
        let endpoint = endpoint
            .trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
        if !matches!(authentication, "oauth" | "secrets" | "none")
            || Url::parse(endpoint).ok()?.scheme() != "https"
        {
            return None;
        }
        let endpoint = endpoint.replace(['\t', '\n', '\r'], "");
        return (endpoint.chars().count() <= 2048).then(|| Integration::Mcp {
            name,
            endpoint,
            authentication: authentication.to_owned(),
        });
    }
    let package = &result["package"];
    let registry = package["registry"].as_str()?;
    let settings = result["settings"].as_array()?;
    let egress = result["egress"].as_array()?;
    if package.as_object()?.len() != 3
        || !matches!(registry, "npm" | "pypi")
        || settings.len() > 20
        || egress.len() > 20
    {
        return None;
    }
    Some(Integration::McpPackage {
        name,
        package: Package {
            registry: registry.to_owned(),
            name: string(&package["name"], 1, 214)?,
            version: string(&package["version"], 1, 128)?,
        },
        settings: settings.iter().map(setting).collect::<Option<_>>()?,
        egress: egress
            .iter()
            .map(|host| string(host, 0, 253))
            .collect::<Option<_>>()?,
    })
}

pub(super) fn integration(call: &Value) -> Option<Integration> {
    if call["status"] != "completed" {
        return None;
    }
    let result = &call["output"]["result"];
    match (call["tool"].as_str()?, result["status"].as_str()?) {
        ("integrations.connect", "connect-card") => {
            let app = result["app"].as_str()?;
            (app.len() <= 40
                && app.starts_with(|c: char| c.is_ascii_lowercase())
                && app.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'))
            .then(|| Integration::Connect {
                app: app.to_owned(),
            })
        }
        ("integrations.disconnect", "review-required") => {
            let id = result["connection"]["connectionId"].as_str()?;
            if id != "google" {
                let (provider, suffix) = id.split_once(':')?;
                if !matches!(provider, "github" | "atlassian")
                    || Uuid::parse_str(suffix).ok()?.to_string() != suffix
                {
                    return None;
                }
            }
            Some(Integration::Disconnect {
                connection_id: id.to_owned(),
            })
        }
        ("integrations.mcp.connect", "mcp-connect-card") => mcp(result),
        _ => None,
    }
}

fn integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Api {
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    review: Option<bool>,
}

pub(super) fn api(call: &Value) -> Option<Api> {
    if call["tool"] != "api.request" {
        return None;
    }
    let result = &call["output"]["result"];
    let review = call["review"].as_bool().filter(|marked| *marked);
    let (http_status, error) = match result["status"].as_str() {
        Some("sent") => (
            integer(&result["response"]["status"]).filter(|n| (100..=599).contains(n)),
            None,
        ),
        Some("failed") => (None, string(&result["code"], 0, 64)),
        _ => (None, None),
    };
    (http_status.is_some() || error.is_some() || review.is_some()).then_some(Api {
        http_status,
        error,
        review,
    })
}

#[derive(Serialize)]
pub(super) struct Execution {
    language: String,
    code: String,
    result: Option<ExecutionResult>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecutionResult {
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i64>,
    stdout: String,
    stderr: String,
    truncated: bool,
}

fn execution_result(result: &Value) -> Option<ExecutionResult> {
    Some(ExecutionResult {
        state: string(&result["state"], 0, 32)?,
        exit_code: match result.get("exitCode") {
            Some(code) => Some(integer(code)?),
            None => None,
        },
        stdout: result["stdout"].as_str()?.to_owned(),
        stderr: result["stderr"].as_str()?.to_owned(),
        truncated: result["truncated"].as_bool()?,
    })
}

pub(super) fn execution(call: &Value) -> Option<Execution> {
    if call["tool"] != "execution.run" {
        return None;
    }
    let input = &call["input"];
    let language = input["language"].as_str()?;
    if !matches!(language, "python" | "javascript" | "typescript" | "bash") {
        return None;
    }
    Some(Execution {
        language: language.to_owned(),
        code: input["code"].as_str()?.to_owned(),
        result: execution_result(&call["output"]["result"]),
    })
}
