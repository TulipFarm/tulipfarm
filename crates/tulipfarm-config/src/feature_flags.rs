//! Typed feature flag registry and evaluator.
//!
//! Exact parity with `packages/config/src/feature-flags.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeatureFlagDefault {
    Bool(bool),
    Development,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeatureFlagScope {
    User,
    Workspace,
    Global,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FeatureFlagDefinition {
    pub key: &'static str,
    pub default: FeatureFlagDefault,
    pub scope: FeatureFlagScope,
    pub env: &'static str,
}

/// Complete registry matching `packages/config/src/feature-flags.ts`.
pub const FEATURE_FLAGS: &[FeatureFlagDefinition] = &[
    FeatureFlagDefinition {
        key: "external-access",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_EXTERNAL_ACCESS",
    },
    FeatureFlagDefinition {
        key: "openai-models",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_OPENAI_MODELS",
    },
    FeatureFlagDefinition {
        key: "anthropic-models",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_ANTHROPIC_MODELS",
    },
    FeatureFlagDefinition {
        key: "openai-image-models",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_OPENAI_IMAGE_MODELS",
    },
    FeatureFlagDefinition {
        key: "code-sessions",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_CODE_SESSIONS",
    },
    FeatureFlagDefinition {
        key: "decisions-tool-preload",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_TOOL_PRELOAD",
    },
    FeatureFlagDefinition {
        key: "decisions-completion-check",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_COMPLETION_CHECK",
    },
    FeatureFlagDefinition {
        key: "decisions-creation-review",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_CREATION_REVIEW",
    },
    FeatureFlagDefinition {
        key: "decisions-learning-gate",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_LEARNING_GATE",
    },
    FeatureFlagDefinition {
        key: "decisions-heartbeat-filter",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_HEARTBEAT_FILTER",
    },
    FeatureFlagDefinition {
        key: "decisions-drift-audit",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_DRIFT_AUDIT",
    },
    FeatureFlagDefinition {
        key: "decisions-skill-preload",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_SKILL_PRELOAD",
    },
    FeatureFlagDefinition {
        key: "decisions-row-and-calendar",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_ROW_AND_CALENDAR",
    },
    FeatureFlagDefinition {
        key: "decisions-model-routing",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_MODEL_ROUTING",
    },
    FeatureFlagDefinition {
        key: "decisions-task-completion",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_TASK_COMPLETION",
    },
    FeatureFlagDefinition {
        key: "decisions-tool-gate",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_TOOL_GATE",
    },
    FeatureFlagDefinition {
        key: "decisions-security-guardrails",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_SECURITY_GUARDRAILS",
    },
    FeatureFlagDefinition {
        key: "decisions-goal-loops",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_GOAL_LOOPS",
    },
    FeatureFlagDefinition {
        key: "decisions-worker-gates",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_WORKER_GATES",
    },
    FeatureFlagDefinition {
        key: "decisions-compaction-filter",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_COMPACTION_FILTER",
    },
    FeatureFlagDefinition {
        key: "decisions-context-rerank",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_CONTEXT_RERANK",
    },
    FeatureFlagDefinition {
        key: "decisions-table-query-filter",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_TABLE_QUERY_FILTER",
    },
    FeatureFlagDefinition {
        key: "decisions-eval-judge",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_DECISIONS_EVAL_JUDGE",
    },
    FeatureFlagDefinition {
        key: "chat-onboarding",
        default: FeatureFlagDefault::Development,
        scope: FeatureFlagScope::Global,
        env: "FEATURE_FLAG_CHAT_ONBOARDING",
    },
    FeatureFlagDefinition {
        key: "knowledge-retention-purge",
        default: FeatureFlagDefault::Bool(true),
        scope: FeatureFlagScope::Workspace,
        env: "FEATURE_FLAG_KNOWLEDGE_RETENTION_PURGE",
    },
];

pub fn find_feature_flag(key: &str) -> Option<&'static FeatureFlagDefinition> {
    FEATURE_FLAGS.iter().find(|f| f.key == key)
}

pub fn parse_flags_off(value: Option<&str>) -> HashSet<String> {
    value
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

pub fn parse_flag_override(value: Option<&str>) -> Option<bool> {
    match value?.trim().to_ascii_lowercase().as_str() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// Evaluates a flag without an external provider: env override -> `FEATURE_FLAGS_OFF` -> default.
pub fn configured_feature_flag(key: &str, env: &HashMap<String, String>) -> bool {
    let Some(def) = find_feature_flag(key) else {
        return false;
    };
    if let Some(ov) = parse_flag_override(env.get(def.env).map(String::as_str)) {
        return ov;
    }
    if parse_flags_off(env.get("FEATURE_FLAGS_OFF").map(String::as_str)).contains(key) {
        return false;
    }
    match def.default {
        FeatureFlagDefault::Bool(v) => v,
        FeatureFlagDefault::Development => {
            env.get("NODE_ENV").map(String::as_str) != Some("production")
        }
    }
}

pub fn configured_feature_flags(env: &HashMap<String, String>) -> BTreeMap<String, bool> {
    FEATURE_FLAGS
        .iter()
        .map(|f| (f.key.to_owned(), configured_feature_flag(f.key, env)))
        .collect()
}

/// Subject context passed to an external feature-flag provider (e.g., PostHog in `tulipfarm-private`).
#[derive(Debug, Clone, Default)]
pub struct FlagUserSubject {
    pub id: String,
    pub email: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct FlagWorkspaceSubject {
    pub id: String,
    pub name: Option<String>,
    pub slug: Option<String>,
    pub created_at: Option<String>,
}

/// Extension point for external feature flag evaluation (e.g., PostHog).
#[async_trait]
pub trait FeatureFlagProvider: Send + Sync {
    async fn evaluate(
        &self,
        flag: &str,
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> Option<bool>;

    /// Batch evaluation used for `snapshot`. Default falls back to per-flag `evaluate`.
    async fn evaluate_many(
        &self,
        flags: &[&str],
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> HashMap<String, Option<bool>> {
        let mut out = HashMap::with_capacity(flags.len());
        for &flag in flags {
            out.insert(flag.to_owned(), self.evaluate(flag, user, workspace).await);
        }
        out
    }
}

/// Evaluates flags using an optional external provider with env/default fallback.
#[derive(Clone)]
pub struct FeatureFlagEvaluator {
    env: Arc<HashMap<String, String>>,
    provider: Option<Arc<dyn FeatureFlagProvider>>,
}

impl FeatureFlagEvaluator {
    pub fn from_env_map(env: HashMap<String, String>) -> Self {
        Self {
            env: Arc::new(env),
            provider: None,
        }
    }

    pub fn with_provider(mut self, provider: Arc<dyn FeatureFlagProvider>) -> Self {
        self.provider = Some(provider);
        self
    }

    pub async fn is_enabled(
        &self,
        flag: &str,
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> bool {
        let Some(def) = find_feature_flag(flag) else {
            return false;
        };
        if let Some(provider) = &self.provider {
            let (u, w) = match def.scope {
                FeatureFlagScope::Global => (None, None),
                FeatureFlagScope::Workspace => (None, workspace),
                FeatureFlagScope::User => (user, workspace),
            };
            if let Some(answer) = provider.evaluate(flag, u, w).await {
                return answer;
            }
        }
        configured_feature_flag(flag, &self.env)
    }

    pub async fn snapshot(
        &self,
        user: Option<&FlagUserSubject>,
        workspace: Option<&FlagWorkspaceSubject>,
    ) -> BTreeMap<String, bool> {
        let mut out = BTreeMap::new();
        let provider_values = if let Some(provider) = &self.provider {
            let keys: Vec<&str> = FEATURE_FLAGS.iter().map(|f| f.key).collect();
            Some(provider.evaluate_many(&keys, user, workspace).await)
        } else {
            None
        };
        for def in FEATURE_FLAGS {
            let val = provider_values
                .as_ref()
                .and_then(|m| m.get(def.key))
                .and_then(|v| *v)
                .unwrap_or_else(|| configured_feature_flag(def.key, &self.env));
            out.insert(def.key.to_owned(), val);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn development_defaults_off_in_production_and_on_in_dev() {
        let mut dev = HashMap::new();
        dev.insert("NODE_ENV".into(), "development".into());
        assert!(configured_feature_flag("external-access", &dev));
        assert!(configured_feature_flag("knowledge-retention-purge", &dev));

        let mut prod = HashMap::new();
        prod.insert("NODE_ENV".into(), "production".into());
        assert!(!configured_feature_flag("external-access", &prod));
        assert!(configured_feature_flag("knowledge-retention-purge", &prod));

        prod.insert("FEATURE_FLAG_EXTERNAL_ACCESS".into(), "true".into());
        assert!(configured_feature_flag("external-access", &prod));

        dev.insert(
            "FEATURE_FLAGS_OFF".into(),
            "external-access, chat-onboarding".into(),
        );
        assert!(!configured_feature_flag("external-access", &dev));
        assert!(!configured_feature_flag("chat-onboarding", &dev));
        assert!(!configured_feature_flag("nonexistent-flag", &dev));
    }
}
