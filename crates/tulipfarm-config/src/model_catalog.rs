//! Shipped and overrideable model catalog loader & projection for `GET /v1/workspaces/:id/model-catalog`.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

const SHIPPED_CATALOG_JSON: &str = include_str!("../../../packages/config/catalog/models.json");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawModelCatalog {
    #[serde(default)]
    pub providers: HashMap<String, RawProvider>,
    #[serde(default)]
    pub models: Vec<RawModel>,
    #[serde(default)]
    pub image_models: Vec<RawImageModel>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawProvider {
    #[serde(rename = "type")]
    pub provider_type: String,
    pub api_key_env: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawModelRoute {
    pub provider: String,
    pub model: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawCapabilities {
    #[serde(default)]
    pub image_input: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawUsdRates {
    pub input: f64,
    pub output: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawPricePeriod {
    #[serde(default)]
    pub prompt_tokens_above: Option<u64>,
    #[serde(default)]
    pub valid_from: Option<String>,
    #[serde(default)]
    pub valid_until_exclusive: Option<String>,
    pub usd_per_million_tokens: RawUsdRates,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawModel {
    pub id: String,
    pub name: String,
    pub vendor: String,
    #[serde(default)]
    pub speed: Option<f64>,
    #[serde(default)]
    pub quality: Option<f64>,
    #[serde(default)]
    pub default: bool,
    #[serde(default = "default_true")]
    pub selectable: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub image_model: Option<String>,
    #[serde(default)]
    pub routes: Vec<RawModelRoute>,
    #[serde(default)]
    pub capabilities: Option<RawCapabilities>,
    #[serde(default)]
    pub pricing: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawImageModel {
    pub id: String,
    pub name: String,
    pub vendor: String,
    #[serde(default)]
    pub edits: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub routes: Vec<RawModelRoute>,
    #[serde(default)]
    pub pricing: Value,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedCatalog {
    pub families: Vec<Value>,
    pub image_models: Vec<Value>,
    pub default_chat_family_id: String,
}

/// Loads the model catalog from `MODEL_CATALOG_FILE` when set, otherwise the shipped catalog.
pub fn load_model_catalog() -> RawModelCatalog {
    if let Ok(path) = std::env::var("MODEL_CATALOG_FILE") {
        let trimmed = path.trim();
        if !trimmed.is_empty()
            && let Ok(raw) = std::fs::read_to_string(Path::new(trimmed))
            && let Ok(parsed) = serde_json::from_str::<RawModelCatalog>(&raw)
        {
            return parsed;
        }
    }
    serde_json::from_str(SHIPPED_CATALOG_JSON).expect("shipped models.json must parse")
}

/// Default provider API key environment variable names matching `@tulipfarm/config`.
fn provider_api_key_env(provider_key: &str, catalog: &RawModelCatalog) -> Option<String> {
    if let Some(p) = catalog.providers.get(provider_key)
        && let Some(ref env_name) = p.api_key_env
    {
        return Some(env_name.clone());
    }
    let ptype = catalog
        .providers
        .get(provider_key)
        .map(|p| p.provider_type.as_str())
        .unwrap_or(provider_key);
    let default_var = match ptype {
        "anthropic" => "ANTHROPIC_API_KEY",
        "openai" => "OPENAI_API_KEY",
        "google" => "GEMINI_API_KEY",
        "xai" => "XAI_API_KEY",
        "azure" => "AZURE_FOUNDRY_API_KEY",
        "openrouter" => "OPENROUTER_API_KEY",
        "bedrock" => "AWS_REGION",
        _ => return None,
    };
    Some(default_var.to_string())
}

fn provider_type_of<'a>(provider_key: &'a str, catalog: &'a RawModelCatalog) -> &'a str {
    catalog
        .providers
        .get(provider_key)
        .map(|p| p.provider_type.as_str())
        .unwrap_or(provider_key)
}

fn is_plan_provider(ptype: &str) -> bool {
    matches!(
        ptype,
        "chatgpt"
            | "claude"
            | "copilot"
            | "codex"
            | "claude-code"
            | "byok-openai-compatible"
            | "openai-codex"
    )
}

fn route_has_key(route: &RawModelRoute, catalog: &RawModelCatalog) -> bool {
    let ptype = provider_type_of(&route.provider, catalog);
    if is_plan_provider(ptype) {
        return false;
    }
    let Some(env_name) = provider_api_key_env(&route.provider, catalog) else {
        return false;
    };
    if std::env::var(&env_name)
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
    {
        return true;
    }
    // Google also accepts GOOGLE_GENERATIVE_AI_API_KEY in local setups.
    if ptype == "google"
        && std::env::var("GOOGLE_GENERATIVE_AI_API_KEY")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
    {
        return true;
    }
    // Azure also accepts AZURE_API_KEY in legacy local setups.
    if ptype == "azure"
        && std::env::var("AZURE_API_KEY")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
    {
        return true;
    }
    false
}

/// Projects the catalog for a workspace matching `apps/api/src/model-catalog.ts` (`modelCatalogSchema`).
pub fn project_model_catalog(
    catalog: &RawModelCatalog,
    today_iso_date: &str,
    disabled_families: &HashSet<String>,
    credits_per_usd: f64,
) -> ProjectedCatalog {
    let selectable: Vec<&RawModel> = catalog
        .models
        .iter()
        .filter(|m| {
            m.selectable
                && m.routes
                    .first()
                    .map(|r| !is_plan_provider(provider_type_of(&r.provider, catalog)))
                    .unwrap_or(true)
        })
        .collect();

    // First check which families have an active configured provider route.
    let active_routes: HashMap<&str, &RawModelRoute> = selectable
        .iter()
        .filter_map(|m| {
            m.routes
                .iter()
                .find(|r| route_has_key(r, catalog))
                .map(|r| (m.id.as_str(), r))
        })
        .collect();

    let families: Vec<Value> = selectable
        .iter()
        .map(|m| {
            let active_route = active_routes.get(m.id.as_str()).copied();
            let fallback_route = m.routes.first();
            let route = active_route.or(fallback_route);
            let provider = route
                .map(|r| provider_type_of(&r.provider, catalog))
                .unwrap_or(m.vendor.as_str());
            let current_version = route.map(|r| r.model.as_str()).unwrap_or(m.id.as_str());

            let (input_credits, output_credits) = match &m.pricing {
                Value::String(s) if s == "unmetered" => (None, None),
                Value::Array(_) => {
                    let periods: Vec<RawPricePeriod> =
                        serde_json::from_value(m.pricing.clone()).unwrap_or_default();
                    let matching: Vec<&RawPricePeriod> = periods
                        .iter()
                        .filter(|p| {
                            p.prompt_tokens_above.is_none()
                                && p.valid_from
                                    .as_deref()
                                    .is_none_or(|vf| today_iso_date >= vf)
                                && p.valid_until_exclusive
                                    .as_deref()
                                    .is_none_or(|vu| today_iso_date < vu)
                        })
                        .collect();
                    if matching.len() == 1 {
                        let r = &matching[0].usd_per_million_tokens;
                        (
                            Some(r.input * credits_per_usd),
                            Some(r.output * credits_per_usd),
                        )
                    } else {
                        (None, None)
                    }
                }
                _ => (None, None),
            };

            let is_disabled = disabled_families.contains(&m.id);
            let available = active_route.is_some() && !m.paused && !is_disabled;
            let unavailable_reason: Option<&str> = if available {
                None
            } else if active_route.is_none() {
                Some("model-family-unavailable")
            } else if m.paused {
                Some("model-family-paused")
            } else {
                Some("workspace-disabled")
            };

            let fallback_for: Vec<&str> = if available {
                selectable
                    .iter()
                    .filter(|src| {
                        src.id != m.id
                            && !disabled_families.contains(&src.id)
                            && active_routes.contains_key(src.id.as_str())
                    })
                    .map(|src| src.id.as_str())
                    .collect()
            } else {
                Vec::new()
            };

            json!({
                "id": m.id,
                "displayName": m.name,
                "vendor": m.vendor,
                "currentVersion": current_version,
                "provider": provider,
                "inputCreditsPerMillionTokens": input_credits,
                "outputCreditsPerMillionTokens": output_credits,
                "speed": m.speed,
                "quality": m.quality,
                "imageInput": m.capabilities.as_ref().and_then(|c| c.image_input).unwrap_or(false),
                "imageModelId": m.image_model,
                "available": available,
                "unavailableReason": unavailable_reason,
                "mappingRevision": if available { Some("catalog-v1") } else { None },
                "pricingRevision": if available { Some("catalog-v1") } else { None },
                "fallbackFor": fallback_for,
            })
        })
        .collect();

    let image_models: Vec<Value> = catalog
        .image_models
        .iter()
        .map(|img| {
            let active_route = img.routes.iter().find(|r| route_has_key(r, catalog));
            let route = active_route.or_else(|| img.routes.first());
            let provider = route
                .map(|r| provider_type_of(&r.provider, catalog))
                .unwrap_or(img.vendor.as_str());
            let is_disabled = disabled_families.contains(&img.id);
            let available = active_route.is_some() && !img.paused && !is_disabled;
            let unavailable_reason: Option<&str> = if available {
                None
            } else if active_route.is_none() {
                Some("image-model-unavailable")
            } else if img.paused {
                Some("image-model-paused")
            } else {
                Some("workspace-disabled")
            };
            json!({
                "id": img.id,
                "displayName": img.name,
                "vendor": img.vendor,
                "provider": provider,
                "edits": img.edits,
                "available": available,
                "unavailableReason": unavailable_reason,
                "creditsPerImage": Value::Null,
                "outputCreditsPerMillionTokens": Value::Null,
            })
        })
        .collect();

    let default_chat_family_id = selectable
        .iter()
        .find(|m| m.default && active_routes.contains_key(m.id.as_str()))
        .or_else(|| {
            selectable
                .iter()
                .find(|m| active_routes.contains_key(m.id.as_str()))
        })
        .or_else(|| selectable.iter().find(|m| m.default))
        .or_else(|| selectable.first())
        .map(|m| m.id.clone())
        .unwrap_or_else(|| "claude-sonnet".to_string());

    ProjectedCatalog {
        families,
        image_models,
        default_chat_family_id,
    }
}

/// Returns true if `family_id` exists in the catalog, is selectable, and is not paused.
pub fn is_valid_selectable_model_family(family_id: &str) -> bool {
    let catalog = load_model_catalog();
    catalog
        .models
        .iter()
        .any(|m| m.id == family_id && m.selectable && !m.paused)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_shipped_catalog_and_projects_families() {
        let catalog = load_model_catalog();
        assert!(!catalog.models.is_empty(), "shipped catalog has models");
        let projected = project_model_catalog(&catalog, "2026-11-29", &HashSet::new(), 100.0);
        assert!(!projected.families.is_empty());
        assert!(!projected.default_chat_family_id.is_empty());
        assert!(is_valid_selectable_model_family("claude-sonnet"));
        assert!(!is_valid_selectable_model_family("nonexistent-model-xyz"));
    }
}
