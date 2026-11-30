//! Knowledge Keep sync feed (`due`, `sync`, `forget`, `recordFailure`).
//!
//! Mirrors `packages/knowledge/src/internal/keep.ts` and
//! `apps/worker/src/knowledge-keep-activities.ts`.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracing::{info, warn};
use tulipfarm_keep::{
    Episode, ErrorCode, KeepClient, KeepError, KnowledgeIngestRequest, UnavailableReason,
    keep_workspace_knowledge_scope,
};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

/// Common migration adding `tf_keep_knowledge`.
pub const KEEP_KNOWLEDGE_VERSION: i32 = 93;
/// Common migration adding batch-resume columns on `tf_keep_knowledge`.
pub const KEEP_KNOWLEDGE_RESUME_VERSION: i32 = 116;
/// Transient failures before a publication is pinned failed until it changes.
pub const KEEP_KNOWLEDGE_MAX_ATTEMPTS: i32 = 8;
/// Consecutive Keep timeouts before a document backs off as a document failure.
pub const KEEP_KNOWLEDGE_MAX_TIMEOUTS: i32 = 3;
/// Document lease duration in seconds.
pub const KEEP_LEASE_SECONDS: i32 = 180;
/// Maximum payload bytes per Keep ingest batch (128 KiB).
pub const KEEP_BATCH_BYTES: usize = 128 * 1024;
/// Maximum episodes per Keep ingest batch.
pub const KEEP_BATCH_EPISODES: usize = 32;
/// Maximum metadata value length in bytes.
pub const KEEP_METADATA_VALUE_BYTES: usize = 1024;

pub const FAILURE_KEEP: &str = "KnowledgeKeepUnavailable";
pub const FAILURE_BUSY: &str = "KnowledgeKeepBusy";
pub const FAILURE_DOCUMENT: &str = "KnowledgeKeepDocumentFailed";
pub const FAILURE_PERMANENT: &str = "KnowledgeKeepPermanent";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KnowledgeKeepAction {
    Deliver,
    Forget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeKeepWork {
    pub document_id: String,
    pub action: KnowledgeKeepAction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KnowledgeKeepFailureKind {
    Keep,
    Busy,
    Document,
    Permanent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum KnowledgeKeepOutcome {
    Delivered {
        #[serde(rename = "publicationId")]
        publication_id: String,
    },
    Current,
    Forgotten,
    Skipped,
    Busy,
    Disabled,
    Rejected {
        error: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum KnowledgeKeepBatchOutcome {
    Forgotten {
        #[serde(rename = "documentIds")]
        document_ids: Vec<String>,
    },
    Unsupported,
    Disabled,
}

#[derive(Debug, Error)]
pub enum KnowledgeKeepError {
    #[error("invalid uuid: {0}")]
    InvalidUuid(String),
    #[error("Keep unavailable ({scope:?}): {message}")]
    Unavailable {
        scope: KnowledgeKeepFailureKind,
        message: String,
    },
    #[error("storage error: {0}")]
    Storage(String),
}

impl KnowledgeKeepError {
    pub fn failure_type(&self) -> &'static str {
        match self {
            Self::InvalidUuid(_) => FAILURE_PERMANENT,
            Self::Unavailable { scope, .. } => match scope {
                KnowledgeKeepFailureKind::Keep => FAILURE_KEEP,
                KnowledgeKeepFailureKind::Busy => FAILURE_BUSY,
                KnowledgeKeepFailureKind::Document => FAILURE_DOCUMENT,
                KnowledgeKeepFailureKind::Permanent => FAILURE_PERMANENT,
            },
            Self::Storage(_) => FAILURE_DOCUMENT,
        }
    }
}

pub fn failure_scope_from_keep_reason(reason: UnavailableReason) -> KnowledgeKeepFailureKind {
    match reason {
        UnavailableReason::Unreachable | UnavailableReason::NotReady => {
            KnowledgeKeepFailureKind::Keep
        }
        UnavailableReason::Timeout => KnowledgeKeepFailureKind::Busy,
        UnavailableReason::InvalidResponse => KnowledgeKeepFailureKind::Document,
        _ => KnowledgeKeepFailureKind::Keep,
    }
}

pub fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].to_string()
}

pub fn batch_keep_episodes(episodes: Vec<Episode>) -> Vec<Vec<Episode>> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut current_bytes = 0usize;
    for ep in episodes {
        let ep_bytes = ep.text.len() + ep.id.as_deref().map_or(0, str::len) + 64;
        if !current.is_empty()
            && (current.len() >= KEEP_BATCH_EPISODES || current_bytes + ep_bytes > KEEP_BATCH_BYTES)
        {
            batches.push(std::mem::take(&mut current));
            current_bytes = 0;
        }
        current_bytes += ep_bytes;
        current.push(ep);
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

/// Lists the next due documents to deliver or forget for a workspace.
pub async fn due_knowledge_keep(
    runtime: &Arc<WorkspaceRuntime>,
    keep: Option<&KeepClient>,
    workspace_id: &str,
    after: Option<&str>,
    limit: i64,
) -> Result<Vec<KnowledgeKeepWork>, KnowledgeKeepError> {
    if keep.is_none() {
        return Ok(Vec::new());
    }
    let ws = Uuid::parse_str(workspace_id)
        .map_err(|_| KnowledgeKeepError::InvalidUuid(workspace_id.to_string()))?;
    let after_uuid = match after {
        Some(a) => {
            Some(Uuid::parse_str(a).map_err(|_| KnowledgeKeepError::InvalidUuid(a.to_string()))?)
        }
        None => None,
    };
    let clamped_limit = limit.clamp(1, 500);

    let ws_str = ws.to_string();
    runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    if tx.common_version < KEEP_KNOWLEDGE_VERSION {
                        return Ok(Vec::new());
                    }
                    let docs = qualified(&tx.schema, "tf_knowledge_documents");
                    let sources = qualified(&tx.schema, "tf_knowledge_sources");
                    let pubs = qualified(&tx.schema, "tf_knowledge_publications");
                    let revs = qualified(&tx.schema, "tf_knowledge_revisions");
                    let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");

                    let deliverable =
                        "d.tombstoned_at IS NULL AND s.state IN ('active','paused') AND r.sources='[]'::jsonb";
                    let searchable =
                        format!("d.id IS NOT NULL AND p.id IS NOT NULL AND {deliverable}");
                    let ready =
                        "(k.next_attempt_at IS NULL OR k.next_attempt_at <= clock_timestamp())";

                    let sql = format!(
                        "(SELECT d.id AS document_id, 'deliver' AS action \
                          FROM {docs} d \
                          JOIN {sources} s ON s.id=d.source_id \
                          JOIN {pubs} p ON p.id=d.lexical_publication_id AND p.document_id=d.id \
                          JOIN {revs} r ON r.id=p.revision_id \
                          LEFT JOIN {keep_tbl} k ON k.document_id=d.id \
                          WHERE {deliverable} AND ($1::uuid IS NULL OR d.id > $1::uuid) AND {ready} \
                            AND k.publication_id IS DISTINCT FROM p.id AND k.failed_publication_id IS DISTINCT FROM p.id \
                          ORDER BY d.id LIMIT $2) \
                         UNION ALL \
                         (SELECT k.document_id, 'forget' AS action \
                          FROM {keep_tbl} k \
                          LEFT JOIN {docs} d ON d.id=k.document_id \
                          LEFT JOIN {sources} s ON s.id=d.source_id \
                          LEFT JOIN {pubs} p ON p.id=d.lexical_publication_id AND p.document_id=d.id \
                          LEFT JOIN {revs} r ON r.id=p.revision_id \
                          WHERE k.held AND NOT coalesce({searchable}, false) AND {ready} \
                            AND ($1::uuid IS NULL OR k.document_id > $1::uuid) \
                          ORDER BY k.document_id LIMIT $2) \
                         ORDER BY document_id LIMIT $2"
                    );
                    let rows = tx.tx.query(&sql, &[&after_uuid, &clamped_limit]).await?;
                    let mut out = Vec::with_capacity(rows.len());
                    for row in rows {
                        let doc_id: Uuid = row.get(0);
                        let action_str: String = row.get(1);
                        let action = if action_str == "forget" {
                            KnowledgeKeepAction::Forget
                        } else {
                            KnowledgeKeepAction::Deliver
                        };
                        out.push(KnowledgeKeepWork {
                            document_id: doc_id.to_string(),
                            action,
                        });
                    }
                    Ok(out)
                })
            },
        )
        .await
        .map_err(|e| KnowledgeKeepError::Storage(e.to_string()))
}

/// Syncs one document to Keep (deliver or forget) while holding a document lease.
pub async fn sync_knowledge_keep(
    runtime: &Arc<WorkspaceRuntime>,
    keep: Option<&KeepClient>,
    workspace_id: &str,
    document_id: &str,
    heartbeat: impl Fn() + Send + Sync,
) -> Result<KnowledgeKeepOutcome, KnowledgeKeepError> {
    let Some(keep) = keep else {
        return Ok(KnowledgeKeepOutcome::Disabled);
    };
    let ws = Uuid::parse_str(workspace_id)
        .map_err(|_| KnowledgeKeepError::InvalidUuid(workspace_id.to_string()))?;
    let doc = Uuid::parse_str(document_id)
        .map_err(|_| KnowledgeKeepError::InvalidUuid(document_id.to_string()))?;
    let lease_token = Uuid::new_v4();

    let ws_str = ws.to_string();
    // Acquire lease
    let acquired = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    if tx.common_version < KEEP_KNOWLEDGE_VERSION {
                        return Ok(false);
                    }
                    let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");
                    let sql = format!(
                        "INSERT INTO {keep_tbl} AS k (document_id, lease_token, lease_until) \
                         VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) \
                         ON CONFLICT (document_id) DO UPDATE \
                           SET lease_token=excluded.lease_token, lease_until=excluded.lease_until \
                         WHERE k.lease_until IS NULL OR k.lease_until < clock_timestamp()"
                    );
                    let count = tx
                        .tx
                        .execute(&sql, &[&doc, &lease_token, &KEEP_LEASE_SECONDS])
                        .await?;
                    Ok(count > 0)
                })
            },
        )
        .await
        .map_err(|e| KnowledgeKeepError::Storage(e.to_string()))?;

    if !acquired {
        return Ok(KnowledgeKeepOutcome::Busy);
    }

    // Load document state & chunks
    #[derive(Debug)]
    struct DocState {
        deliverable: bool,
        publication_id: Option<Uuid>,
        title: Option<String>,
        canonical_url: Option<String>,
        held: bool,
        delivered_publication_id: Option<Uuid>,
        chunks: Vec<(i32, String, String)>,
    }

    let state = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let docs = qualified(&tx.schema, "tf_knowledge_documents");
                    let sources = qualified(&tx.schema, "tf_knowledge_sources");
                    let pubs = qualified(&tx.schema, "tf_knowledge_publications");
                    let revs = qualified(&tx.schema, "tf_knowledge_revisions");
                    let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");
                    let chunks_tbl = qualified(&tx.schema, "tf_knowledge_chunks");

                    let deliverable =
                        "d.tombstoned_at IS NULL AND s.state IN ('active','paused') AND r.sources='[]'::jsonb";
                    let searchable =
                        format!("d.id IS NOT NULL AND p.id IS NOT NULL AND {deliverable}");
                    let sql = format!(
                        "SELECT coalesce({searchable}, false) AS deliverable, \
                            p.id AS publication_id, r.title, r.canonical_url, \
                            coalesce(k.held, false) AS held, k.publication_id AS delivered_publication_id \
                         FROM (SELECT 1) one \
                         LEFT JOIN {docs} d ON d.id=$1 \
                         LEFT JOIN {sources} s ON s.id=d.source_id \
                         LEFT JOIN {pubs} p ON p.id=d.lexical_publication_id AND p.document_id=d.id \
                         LEFT JOIN {revs} r ON r.id=p.revision_id \
                         LEFT JOIN {keep_tbl} k ON k.document_id=$1"
                    );
                    let row = tx.tx.query_one(&sql, &[&doc]).await?;

                    let deliverable: bool = row.get(0);
                    let publication_id: Option<Uuid> = row.get(1);
                    let title: Option<String> = row.get(2);
                    let canonical_url: Option<String> = row.get(3);
                    let held: bool = row.get(4);
                    let delivered_publication_id: Option<Uuid> = row.get(5);

                    let chunks = if deliverable && let Some(pub_id) = publication_id {
                        let chunk_sql = format!(
                            "SELECT ordinal, heading, passage FROM {chunks_tbl} \
                             WHERE publication_id=$1 ORDER BY ordinal ASC"
                        );
                        tx.tx
                            .query(&chunk_sql, &[&pub_id])
                            .await?
                            .into_iter()
                            .map(|r| (r.get(0), r.get(1), r.get(2)))
                            .collect()
                    } else {
                        Vec::new()
                    };

                    Ok(DocState {
                        deliverable,
                        publication_id,
                        title,
                        canonical_url,
                        held,
                        delivered_publication_id,
                        chunks,
                    })
                })
            },
        )
        .await
        .map_err(|e| KnowledgeKeepError::Storage(e.to_string()))?;

    let scope = keep_workspace_knowledge_scope(ws);

    let outcome = if !state.deliverable {
        if !state.held {
            Ok(KnowledgeKeepOutcome::Skipped)
        } else {
            heartbeat();
            match keep
                .scope(scope.clone())
                .knowledge()
                .forget_source(document_id)
                .await
            {
                Ok(_) => {
                    let _ = runtime
                        .transaction(
                            &ws_str,
                            COMMON_COMPATIBILITY,
                            WorkspaceAccess::Shared,
                            move |tx| {
                                Box::pin(async move {
                                    let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");
                                    let sql = format!(
                                        "UPDATE {keep_tbl} SET held=false, publication_id=NULL, \
                                         lease_token=NULL, lease_until=NULL, attempts=0, last_error=NULL, \
                                         next_attempt_at=NULL WHERE document_id=$1 AND lease_token=$2"
                                    );
                                    tx.tx.execute(&sql, &[&doc, &lease_token]).await?;
                                    Ok(())
                                })
                            },
                        )
                        .await;
                    Ok(KnowledgeKeepOutcome::Forgotten)
                }
                Err(err) if err.is_not_found() => {
                    let _ = runtime
                        .transaction(
                            &ws_str,
                            COMMON_COMPATIBILITY,
                            WorkspaceAccess::Shared,
                            move |tx| {
                                Box::pin(async move {
                                    let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");
                                    let sql = format!(
                                        "UPDATE {keep_tbl} SET held=false, publication_id=NULL, \
                                         lease_token=NULL, lease_until=NULL, attempts=0, last_error=NULL, \
                                         next_attempt_at=NULL WHERE document_id=$1 AND lease_token=$2"
                                    );
                                    tx.tx.execute(&sql, &[&doc, &lease_token]).await?;
                                    Ok(())
                                })
                            },
                        )
                        .await;
                    Ok(KnowledgeKeepOutcome::Forgotten)
                }
                Err(KeepError::Unavailable { reason, .. }) => {
                    Err(KnowledgeKeepError::Unavailable {
                        scope: failure_scope_from_keep_reason(reason),
                        message: format!("Keep forget unavailable: {reason:?}"),
                    })
                }
                Err(KeepError::Api {
                    code: ErrorCode::Conflict,
                    reason,
                    message,
                    ..
                }) => Err(KnowledgeKeepError::Unavailable {
                    scope: KnowledgeKeepFailureKind::Document,
                    message: format!(
                        "Keep forget conflict: {}",
                        reason.as_deref().unwrap_or(&message)
                    ),
                }),
                Err(KeepError::Api {
                    code: ErrorCode::Unavailable | ErrorCode::Internal | ErrorCode::Unknown,
                    message,
                    ..
                }) => Err(KnowledgeKeepError::Unavailable {
                    scope: KnowledgeKeepFailureKind::Keep,
                    message: format!("Keep forget unavailable: {message}"),
                }),
                Err(KeepError::Api {
                    code,
                    reason,
                    message,
                    ..
                }) => Ok(KnowledgeKeepOutcome::Rejected {
                    error: format!(
                        "rejected:{code:?}:{}",
                        reason.as_deref().unwrap_or(&message)
                    ),
                }),
                Err(other) => Err(KnowledgeKeepError::Unavailable {
                    scope: KnowledgeKeepFailureKind::Keep,
                    message: format!("Keep forget failed: {other}"),
                }),
            }
        }
    } else if state.held && state.publication_id == state.delivered_publication_id {
        Ok(KnowledgeKeepOutcome::Current)
    } else if let Some(pub_id) = state.publication_id {
        let pub_id_str = pub_id.to_string();
        let title = state.title.unwrap_or_else(|| document_id.to_string());
        let mut metadata = BTreeMap::new();
        metadata.insert("documentId".to_string(), document_id.to_string());
        metadata.insert("publicationId".to_string(), pub_id_str.clone());
        if let Some(url) = state.canonical_url {
            metadata.insert(
                "canonicalUrl".to_string(),
                truncate_utf8_bytes(&url, KEEP_METADATA_VALUE_BYTES),
            );
        }

        let episodes: Vec<Episode> = state
            .chunks
            .into_iter()
            .map(|(ordinal, heading, passage)| {
                let text = if heading.trim().is_empty() {
                    passage
                } else {
                    format!("{heading}\n\n{passage}")
                };
                Episode::new(text).id(format!("{pub_id_str}#{ordinal}"))
            })
            .collect();

        let batches = batch_keep_episodes(episodes);
        let mut delivered = Ok(KnowledgeKeepOutcome::Delivered {
            publication_id: pub_id_str.clone(),
        });

        for (idx, batch) in batches.into_iter().enumerate() {
            heartbeat();
            let req = KnowledgeIngestRequest::episodes(batch)
                .source_id(document_id)
                .title(&title)
                .collection("knowledge")
                .kind("document")
                .metadata(metadata.clone())
                .replace(idx == 0);
            match keep.scope(scope.clone()).knowledge().ingest(req).await {
                Ok(_) => {}
                Err(KeepError::Unavailable { reason, .. }) => {
                    delivered = Err(KnowledgeKeepError::Unavailable {
                        scope: failure_scope_from_keep_reason(reason),
                        message: format!("Keep ingest unavailable: {reason:?}"),
                    });
                    break;
                }
                Err(KeepError::Api {
                    code: ErrorCode::NotFound,
                    ..
                }) => {
                    delivered = Err(KnowledgeKeepError::Unavailable {
                        scope: KnowledgeKeepFailureKind::Keep,
                        message: "Keep ingest endpoint not found".to_string(),
                    });
                    break;
                }
                Err(KeepError::Api {
                    code: ErrorCode::Conflict,
                    reason,
                    message,
                    ..
                }) => {
                    delivered = Err(KnowledgeKeepError::Unavailable {
                        scope: KnowledgeKeepFailureKind::Document,
                        message: format!(
                            "Keep ingest conflict: {}",
                            reason.as_deref().unwrap_or(&message)
                        ),
                    });
                    break;
                }
                Err(KeepError::Api {
                    code: ErrorCode::Unavailable | ErrorCode::Internal | ErrorCode::Unknown,
                    message,
                    ..
                }) => {
                    delivered = Err(KnowledgeKeepError::Unavailable {
                        scope: KnowledgeKeepFailureKind::Keep,
                        message: format!("Keep ingest unavailable: {message}"),
                    });
                    break;
                }
                Err(KeepError::Api {
                    code,
                    reason,
                    message,
                    ..
                }) => {
                    delivered = Ok(KnowledgeKeepOutcome::Rejected {
                        error: format!(
                            "rejected:{code:?}:{}",
                            reason.as_deref().unwrap_or(&message)
                        ),
                    });
                    break;
                }
                Err(other) => {
                    delivered = Err(KnowledgeKeepError::Unavailable {
                        scope: KnowledgeKeepFailureKind::Keep,
                        message: format!("Keep ingest failed: {other}"),
                    });
                    break;
                }
            }
        }

        if let Ok(KnowledgeKeepOutcome::Delivered { .. }) = &delivered {
            let _ = runtime
                .transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");
                            let sql = format!(
                                "UPDATE {keep_tbl} SET held=true, publication_id=$3, \
                                 delivered_at=clock_timestamp(), lease_token=NULL, lease_until=NULL, \
                                 attempts=0, last_error=NULL, next_attempt_at=NULL, failed_publication_id=NULL \
                                 WHERE document_id=$1 AND lease_token=$2"
                            );
                            tx.tx.execute(&sql, &[&doc, &lease_token, &pub_id]).await?;
                            Ok(())
                        })
                    },
                )
                .await;
            info!(workspace_id = %ws, document_id = %doc, publication_id = %pub_id, "synced knowledge document to Keep");
        }
        delivered
    } else {
        Ok(KnowledgeKeepOutcome::Skipped)
    };

    // Always release lease on non-success paths
    if !matches!(
        outcome,
        Ok(KnowledgeKeepOutcome::Delivered { .. } | KnowledgeKeepOutcome::Forgotten)
    ) {
        let _ = runtime
            .transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");
                        let sql = format!(
                            "UPDATE {keep_tbl} SET lease_token=NULL, lease_until=NULL \
                             WHERE document_id=$1 AND lease_token=$2"
                        );
                        let _ = tx.tx.execute(&sql, &[&doc, &lease_token]).await;
                        Ok::<_, StorageError>(())
                    })
                },
            )
            .await;
    }

    outcome
}

/// Forgets a batch of removed documents in a single Keep call.
pub async fn forget_knowledge_keep_batch(
    runtime: &Arc<WorkspaceRuntime>,
    keep: Option<&KeepClient>,
    workspace_id: &str,
    documents: &[String],
    heartbeat: impl Fn() + Send + Sync,
) -> Result<KnowledgeKeepBatchOutcome, KnowledgeKeepError> {
    let Some(keep) = keep else {
        return Ok(KnowledgeKeepBatchOutcome::Disabled);
    };
    let ws = Uuid::parse_str(workspace_id)
        .map_err(|_| KnowledgeKeepError::InvalidUuid(workspace_id.to_string()))?;
    let ws_str = ws.to_string();
    let mut doc_uuids = Vec::with_capacity(documents.len());
    for d in documents {
        doc_uuids
            .push(Uuid::parse_str(d).map_err(|_| KnowledgeKeepError::InvalidUuid(d.to_string()))?);
    }
    if doc_uuids.is_empty() {
        return Ok(KnowledgeKeepBatchOutcome::Forgotten {
            document_ids: Vec::new(),
        });
    }

    heartbeat();
    let scope = keep_workspace_knowledge_scope(ws);
    match keep
        .scope(scope)
        .knowledge()
        .forget_sources(documents.to_vec())
        .await
    {
        Ok(_) => {
            let _ = runtime
                .transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");
                            let sql = format!(
                                "UPDATE {keep_tbl} SET held=false, publication_id=NULL, \
                                 attempts=0, last_error=NULL, next_attempt_at=NULL \
                                 WHERE document_id = ANY($1::uuid[])"
                            );
                            tx.tx.execute(&sql, &[&doc_uuids]).await?;
                            Ok(())
                        })
                    },
                )
                .await;
            Ok(KnowledgeKeepBatchOutcome::Forgotten {
                document_ids: documents.to_vec(),
            })
        }
        Err(KeepError::Api {
            code: ErrorCode::NotFound,
            ..
        }) => Ok(KnowledgeKeepBatchOutcome::Unsupported),
        Err(KeepError::Unavailable { reason, .. }) => Err(KnowledgeKeepError::Unavailable {
            scope: failure_scope_from_keep_reason(reason),
            message: format!("Keep batch forget unavailable: {reason:?}"),
        }),
        Err(KeepError::Api {
            code: ErrorCode::Conflict,
            reason,
            message,
            ..
        }) => Err(KnowledgeKeepError::Unavailable {
            scope: KnowledgeKeepFailureKind::Document,
            message: format!(
                "Keep batch forget conflict: {}",
                reason.as_deref().unwrap_or(&message)
            ),
        }),
        Err(KeepError::Api {
            code: ErrorCode::Unavailable | ErrorCode::Internal | ErrorCode::Unknown,
            message,
            ..
        }) => Err(KnowledgeKeepError::Unavailable {
            scope: KnowledgeKeepFailureKind::Keep,
            message: format!("Keep batch forget unavailable: {message}"),
        }),
        Err(KeepError::Api {
            code,
            reason,
            message,
            ..
        }) => Err(KnowledgeKeepError::Unavailable {
            scope: KnowledgeKeepFailureKind::Permanent,
            message: format!(
                "Keep batch forget rejected ({code:?}): {}",
                reason.as_deref().unwrap_or(&message)
            ),
        }),
        Err(other) => Err(KnowledgeKeepError::Unavailable {
            scope: KnowledgeKeepFailureKind::Keep,
            message: format!("Keep batch forget failed: {other}"),
        }),
    }
}

/// Records a Keep sync failure and returns the effective recorded failure kind.
pub async fn record_knowledge_keep_failure(
    runtime: &Arc<WorkspaceRuntime>,
    workspace_id: &str,
    document_id: &str,
    error_message: &str,
    kind: KnowledgeKeepFailureKind,
) -> Result<KnowledgeKeepFailureKind, KnowledgeKeepError> {
    let ws = Uuid::parse_str(workspace_id)
        .map_err(|_| KnowledgeKeepError::InvalidUuid(workspace_id.to_string()))?;
    let doc = Uuid::parse_str(document_id)
        .map_err(|_| KnowledgeKeepError::InvalidUuid(document_id.to_string()))?;
    let err_owned = truncate_utf8_bytes(error_message, 500);

    let effective = if kind == KnowledgeKeepFailureKind::Busy {
        KnowledgeKeepFailureKind::Keep
    } else {
        kind
    };

    let ws_str = ws.to_string();
    let _ = runtime
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    if tx.common_version < KEEP_KNOWLEDGE_VERSION {
                        return Ok(());
                    }
                    let keep_tbl = qualified(&tx.schema, "tf_keep_knowledge");
                    let backoff_secs: i32 = match effective {
                        KnowledgeKeepFailureKind::Keep => 60,
                        KnowledgeKeepFailureKind::Permanent => 86_400,
                        _ => 300,
                    };
                    let sql = format!(
                        "INSERT INTO {keep_tbl} (document_id, attempts, last_error, next_attempt_at) \
                         VALUES ($1, 1, $2, clock_timestamp() + make_interval(secs => $3)) \
                         ON CONFLICT (document_id) DO UPDATE SET \
                           attempts = {keep_tbl}.attempts + 1, \
                           last_error = excluded.last_error, \
                           next_attempt_at = excluded.next_attempt_at, \
                           lease_token = NULL, lease_until = NULL"
                    );
                    if let Err(err) = tx.tx.execute(&sql, &[&doc, &err_owned, &backoff_secs]).await
                    {
                        warn!(workspace_id = %ws, document_id = %doc, error = %err, "failed to record Keep sync failure");
                    }
                    Ok::<_, StorageError>(())
                })
            },
        )
        .await;

    Ok(effective)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_keep_episodes_respects_count_and_byte_limits() {
        let eps: Vec<Episode> = (0..70)
            .map(|i| Episode::new("x".repeat(100)).id(format!("pub#{i}")))
            .collect();
        let batches = batch_keep_episodes(eps);
        assert_eq!(batches.len(), 3);
        assert_eq!(batches[0].len(), 32);
        assert_eq!(batches[1].len(), 32);
        assert_eq!(batches[2].len(), 6);
    }

    #[test]
    fn failure_scope_maps_keep_reasons_accurately() {
        assert_eq!(
            failure_scope_from_keep_reason(UnavailableReason::Unreachable),
            KnowledgeKeepFailureKind::Keep
        );
        assert_eq!(
            failure_scope_from_keep_reason(UnavailableReason::NotReady),
            KnowledgeKeepFailureKind::Keep
        );
        assert_eq!(
            failure_scope_from_keep_reason(UnavailableReason::Timeout),
            KnowledgeKeepFailureKind::Busy
        );
        assert_eq!(
            failure_scope_from_keep_reason(UnavailableReason::InvalidResponse),
            KnowledgeKeepFailureKind::Document
        );
    }

    #[test]
    fn truncate_utf8_bytes_preserves_char_boundaries() {
        let s = "hello 🌷 world";
        let truncated = truncate_utf8_bytes(s, 8);
        assert!(truncated.len() <= 8);
        assert_eq!(truncated, "hello ");
    }
}
