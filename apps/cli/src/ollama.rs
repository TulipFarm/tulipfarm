use std::time::Duration;

use reqwest::{Client, StatusCode};
use serde_json::{Value, json};

const SHOW: &str = "http://127.0.0.1:11434/api/show";
const CREATE: &str = "http://127.0.0.1:11434/api/create";
const CONTEXT: u64 = 24576 + 4096;

pub async fn setup(args: &[String]) -> Result<String, Box<dyn std::error::Error>> {
    let [model] = args else {
        return Err("Usage: tulipfarm ollama-setup <model>".into());
    };
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()?;
    let show = |name: &str| client.post(SHOW).json(&json!({"model": name})).send();
    let source: Value = show(model).await?.error_for_status()?.json().await?;
    let info = &source["model_info"];
    let arch = info["general.architecture"].as_str().unwrap_or_default();
    if source["remote_model"].is_string()
        || !source["capabilities"]
            .as_array()
            .is_some_and(|caps| caps.iter().any(|c| c == "tools"))
        || info[format!("{arch}.context_length")]
            .as_u64()
            .unwrap_or_default()
            < CONTEXT
    {
        return Err(format!(
            "Choose an installed local model with tools and at least {CONTEXT} context tokens."
        )
        .into());
    }
    let alias = format!("tulipfarm-{}", model.replace('/', "-"));
    let existing = show(&alias).await?;
    if existing.status() != StatusCode::NOT_FOUND {
        existing.error_for_status()?;
        return Err(format!("{alias} already exists. No models were changed.").into());
    }
    let result: Value = client
        .post(CREATE)
        .json(
            &json!({"model":alias, "from":model, "parameters":{"num_ctx":CONTEXT}, "stream":false}),
        )
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if result["status"] != "success" {
        return Err("Ollama did not confirm model creation.".into());
    }
    Ok(alias)
}
