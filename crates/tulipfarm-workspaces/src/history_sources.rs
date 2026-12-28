use crate::{EntryError, entry::operation_error};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};
use tokio_postgres::{Row, types::Type};
use tulipfarm_access::{
    AccessError, HumanActor, SkillAccess, SourceAccess, SourceRevision, TableAccess,
    TablePermission, chat_erased, require_table_sources, source_access, table_access,
};
use tulipfarm_db::WorkspaceTx;
use uuid::Uuid;
mod batches;
pub use batches::WriteTarget;

pub(crate) const HIDDEN: &str =
    "This reply is hidden because it uses information you cannot access.";
const GOOGLE: &str = "This reply is unavailable because its Google account or access changed. Reconnect Google and make a new request.";
const REVOKED: &str = "This reply is unavailable because its selected GitHub account or access changed. Select an active account to start fresh context.";
const CHANGED: &str = "This reply is unavailable because a GitHub source it used changed. Make a new request to use current GitHub data.";
pub(crate) const MCP: &str = "This reply is hidden because an app or source it used was removed or you can no longer access it.";
const KNOWLEDGE: &str = "This reply is unavailable because a knowledge source it cited changed or your access to it ended. Search knowledge again to make a new request.";
const UNCHECKED: &str = "This reply can't be shown right now because your access to a knowledge source it used couldn't be checked. Reload this chat to try again.";
const REMOVED: &str = "This reply is unavailable because a Knowledge source it used was removed or replaced by you. Make a new request to use current Knowledge.";

#[derive(Debug, thiserror::Error)]
pub enum HistoryError {
    #[error(transparent)]
    Entry(#[from] EntryError),
    #[error("source authorization unavailable: {0}")]
    Unavailable(&'static str),
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Decision {
    Granted,
    Changed,
    Revoked,
    Unavailable,
    RateLimited,
    TimedOut,
    Failed,
    Busy,
    Credential,
    Storage,
    Refused(&'static str),
}

impl Decision {
    fn reason(self) -> Option<&'static str> {
        match self {
            Self::Granted | Self::Changed | Self::Revoked => None,
            Self::Unavailable => Some("unconfirmed"),
            Self::RateLimited => Some("github-rate-limited"),
            Self::TimedOut => Some("github-timeout"),
            Self::Failed => Some("github-error"),
            Self::Busy => Some("checks-busy"),
            Self::Credential => Some("credential-unusable"),
            Self::Storage => Some("check-storage"),
            Self::Refused(reason) => Some(reason),
        }
    }
}

pub trait Authority: Sync {
    fn check(&self, request: &GitHubCheck) -> impl Future<Output = Decision> + Send;
    fn renew(
        &self,
        request: &KnowledgeRenewal,
    ) -> impl Future<Output = Option<HashSet<Uuid>>> + Send;
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeRenewal {
    pub workspace_id: Uuid,
    pub user_id: String,
    pub membership_id: Uuid,
    pub document_ids: Vec<Uuid>,
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GitHubCheck {
    pub workspace: Uuid,
    pub user: String,
    pub membership: Uuid,
    pub origin: Origin,
    pub generation: i32,
    pub selection_version: i32,
    revision: String,
    pub binding: Binding,
}

pub struct WorkerSnapshot {
    pub personal_id: Option<String>,
    pub dependencies: Vec<GitHubCheck>,
    pub envelope: Value,
    pub repository: Option<(String, String)>,
}

impl GitHubCheck {
    pub async fn snapshot(
        &self,
        store: &crate::Store,
        config_hash: &str,
    ) -> Result<Result<WorkerSnapshot, Decision>, EntryError> {
        let request = self.clone();
        let config_hash = config_hash.to_owned();
        store
            .runtime
            .transaction_with_error(self.workspace, move |w| {
                Box::pin(async move { request.load(&w, &config_hash).await })
            })
            .await
    }

    async fn load(
        self,
        w: &WorkspaceTx<'_>,
        config_hash: &str,
    ) -> Result<Result<WorkerSnapshot, Decision>, EntryError> {
        let mut policy = Policy::new(
            self.workspace,
            self.user,
            self.membership,
            Uuid::nil(),
            false,
            Checks::default(),
        );
        let member = tulipfarm_access::current_member(w.tx, w.schema, &policy.actor).await;
        if !allowed(member.map(|_| ()), w.version)? {
            return Ok(Err(Decision::Revoked));
        }
        let revision = policy
            .github_selection(
                w,
                &self.origin,
                self.generation,
                self.selection_version,
                &self.binding,
            )
            .await?;
        if revision.as_ref() != Some(&self.revision) {
            return Ok(Err(Decision::Revoked));
        }
        if let Binding::Batch {
            account_id,
            batch_id,
            ..
        } = &self.binding
        {
            let Some(batch) = policy
                .issue_batch(
                    w,
                    &self.origin,
                    *batch_id,
                    *account_id,
                    self.generation,
                    self.selection_version,
                )
                .await?
            else {
                return Ok(Err(Decision::Revoked));
            };
            let allowed = policy.dependencies(w, batch).await;
            if let Some(reason) = policy.checks.unavailable {
                return Ok(Err(Decision::Refused(reason)));
            }
            if !allowed? {
                return Ok(Err(Decision::Revoked));
            }
        }
        match self.binding {
            Binding::Personal { account_id, .. } | Binding::Batch { account_id, .. } => {
                if matches!(&self.binding,Binding::Personal {proof,..} if !proof.supported()) {
                    return Ok(Err(Decision::Revoked));
                }
                let sql=format!("SELECT credential,identity->>'id' FROM {} WHERE id=$1 AND owner_membership_id=$2 AND generation=$3
                    AND config_hash=$4 AND credential IS NOT NULL AND xmin::text=split_part($5,':',2)",w.table("tf_github_accounts"));
                let Some(row) =
                    w.tx.query_opt(
                        &sql,
                        &[
                            &account_id,
                            &self.membership,
                            &self.generation,
                            &config_hash,
                            &self.revision,
                        ],
                    )
                    .await?
                else {
                    return Ok(Err(Decision::Revoked));
                };
                Ok(Ok(WorkerSnapshot {
                    personal_id: row.try_get(1)?,
                    dependencies: policy.checks.pending,
                    envelope: row.try_get(0)?,
                    repository: None,
                }))
            }
            Binding::Team {
                integration_id,
                source_id,
                proof,
                ..
            } => {
                if !proof
                    .operation
                    .supports(proof.access_targets.as_deref(), true)
                {
                    return Ok(Err(Decision::Revoked));
                }
                let sql=format!("SELECT i.credential,r.owner,r.repo FROM {} i JOIN {} r ON r.integration_id=i.id
                    WHERE i.id=$1 AND r.id=$2 AND i.generation=$3 AND i.credential IS NOT NULL
                    AND i.xmin::text=split_part($4,':',2) AND r.xmin::text=split_part($4,':',3)",w.table("tf_integrations"),w.table("tf_integration_sources"));
                let Some(row) =
                    w.tx.query_opt(
                        &sql,
                        &[
                            &integration_id,
                            &source_id,
                            &self.generation,
                            &self.revision,
                        ],
                    )
                    .await?
                else {
                    return Ok(Err(Decision::Revoked));
                };
                Ok(Ok(WorkerSnapshot {
                    personal_id: None,
                    dependencies: Vec::new(),
                    envelope: row.try_get(0)?,
                    repository: Some((row.try_get(1)?, row.try_get(2)?)),
                }))
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Origin {
    Chat { conversation_id: Uuid },
    Task { task_id: Uuid, generation: u32 },
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum Binding {
    Batch {
        account_id: Uuid,
        batch_id: Uuid,
        targets: Vec<WriteTarget>,
    },
    Personal {
        account_id: Uuid,
        proof: Box<Proof>,
    },
    Team {
        integration_id: Uuid,
        source_id: Uuid,
        grants_version: i32,
        permissions: Vec<String>,
        proof: Box<TeamProof>,
    },
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Proof {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub project_identity: Option<ProjectIdentity>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub project_list: Option<ProjectList>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub discussion_identity: Option<DiscussionIdentity>,
    pub operation: Read,
    pub transport: Transport,
    pub digest: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub access_targets: Option<Vec<Read>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub download: Option<Download>,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiscussionIdentity {
    pub discussion_id: String,
    pub repository_node_id: String,
    pub repository_id: u64,
    pub owner_node_id: String,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectList {
    pub owner_node_id: String,
    pub projects: Vec<ProjectIdentity>,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectIdentity {
    pub project_id: String,
    pub project_number: u64,
    pub owner_node_id: String,
    pub owner: String,
    pub owner_type: String,
    pub repositories: Vec<ProjectRepository>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub deleted: Option<bool>,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectRepository {
    pub id: String,
    pub database_id: u64,
    pub name_with_owner: String,
    pub owner: RepositoryOwner,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RepositoryOwner {
    pub id: String,
    pub login: String,
}

fn segment(s: &str) -> bool {
    !matches!(s, "" | "." | "..")
        && s.len() <= 100
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

impl ProjectIdentity {
    fn valid(&self) -> bool {
        segment(&self.owner)
            && matches!(self.owner_type.as_str(), "organization" | "user")
            && (1..=9007199254740991).contains(&self.project_number)
            && self.deleted != Some(false)
            && self.repositories.len() <= 30
            && self.repositories.iter().all(|r| {
                r.name_with_owner
                    .split_once('/')
                    .is_some_and(|(o, n)| segment(o) && segment(n))
            })
    }
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Download {
    pub id: Uuid,
    pub operation: DownloadOperation,
    pub filename: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DownloadOperation {
    pub kind: DownloadKind,
    pub owner: String,
    pub repo: String,
    pub id: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
pub enum DownloadKind {
    #[serde(rename = "release.download")]
    Release,
    #[serde(rename = "actions.artifact-download")]
    Artifact,
    #[serde(rename = "actions.run-logs-download")]
    Logs,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamProof {
    pub operation: Read,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub access_targets: Option<Vec<Read>>,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Transport {
    Rest,
    Graphql,
    OfficialMcp,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Read {
    #[serde(rename = "file.list")]
    FileList {
        owner: String,
        repo: String,
        path: String,
        #[serde(
            rename = "ref",
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        reference: Option<String>,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "branch.read")]
    Branch {
        owner: String,
        repo: String,
        branch: String,
    },
    #[serde(rename = "pull.list")]
    PullList {
        owner: String,
        repo: String,
        state: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "pull.review-comments")]
    ReviewComments {
        owner: String,
        repo: String,
        number: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "commit.checks")]
    CommitChecks {
        owner: String,
        repo: String,
        #[serde(rename = "ref")]
        reference: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "commit.status")]
    CommitStatus {
        owner: String,
        repo: String,
        #[serde(rename = "ref")]
        reference: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "release.list")]
    Releases {
        owner: String,
        repo: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "release.read")]
    Release {
        owner: String,
        repo: String,
        id: u64,
    },
    #[serde(rename = "release.assets")]
    ReleaseAssets {
        owner: String,
        repo: String,
        id: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "actions.runs")]
    Runs {
        owner: String,
        repo: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "actions.workflows")]
    Workflows {
        owner: String,
        repo: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "actions.workflow")]
    Workflow {
        owner: String,
        repo: String,
        id: u64,
    },
    #[serde(rename = "actions.jobs")]
    Jobs {
        owner: String,
        repo: String,
        id: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "actions.artifacts")]
    Artifacts {
        owner: String,
        repo: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "actions.logs")]
    JobLogs {
        owner: String,
        repo: String,
        id: u64,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        tail: Option<bool>,
    },
    #[serde(rename = "discussion.list")]
    Discussions {
        owner: String,
        repo: String,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "discussion.categories")]
    DiscussionCategories {
        owner: String,
        repo: String,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "project.item")]
    ProjectItem {
        owner: String,
        owner_type: String,
        number: u64,
        item_id: String,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "project.item-field")]
    ProjectItemField {
        owner: String,
        owner_type: String,
        number: u64,
        item_id: String,
        field_name: String,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "discussion.search")]
    DiscussionSearch {
        query: String,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "pull.shipping")]
    Shipping {
        owner: String,
        repo: String,
        number: u64,
        head_sha: String,
    },
    #[serde(rename = "pull.threads")]
    Threads {
        owner: String,
        repo: String,
        number: u64,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "pull.thread-comments")]
    ThreadComments {
        owner: String,
        repo: String,
        number: u64,
        head_sha: String,
        thread_id: String,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "branch.list")]
    Branches {
        owner: String,
        repo: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "pull.diff")]
    Diff {
        owner: String,
        repo: String,
        number: u64,
    },
    #[serde(rename = "pull.files")]
    Files {
        owner: String,
        repo: String,
        number: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "pull.comments")]
    PullComments {
        owner: String,
        repo: String,
        number: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "pull.reviews")]
    Reviews {
        owner: String,
        repo: String,
        number: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "pull.commits")]
    Commits {
        owner: String,
        repo: String,
        number: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "project.list")]
    ProjectList {
        owner: String,
        owner_type: String,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        query: Option<String>,
    },
    #[serde(rename = "project.read")]
    Project {
        owner: String,
        owner_type: String,
        number: u64,
    },
    #[serde(rename = "project.items")]
    ProjectItems {
        owner: String,
        owner_type: String,
        number: u64,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "project.fields")]
    ProjectFields {
        owner: String,
        owner_type: String,
        number: u64,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "discussion.read")]
    Discussion {
        owner: String,
        repo: String,
        number: u64,
    },
    #[serde(rename = "discussion.comments")]
    DiscussionComments {
        owner: String,
        repo: String,
        number: u64,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "discussion.replies")]
    DiscussionReplies {
        owner: String,
        repo: String,
        number: u64,
        comment_id: String,
        per_page: u8,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        after: Option<String>,
    },
    #[serde(rename = "issue.search")]
    IssueSearch {
        query: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "pull.search")]
    PullSearch {
        query: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "repository.search")]
    RepositorySearch {
        query: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "file.search")]
    FileSearch {
        query: String,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "repository.list")]
    RepositoryList { page: u8, per_page: u8 },
    #[serde(rename = "pull.checks")]
    PullChecks {
        owner: String,
        repo: String,
        number: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "pull.status")]
    PullStatus {
        owner: String,
        repo: String,
        number: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "issue.comments")]
    Comments {
        owner: String,
        repo: String,
        number: u64,
        page: u8,
        per_page: u8,
    },
    #[serde(rename = "release.asset")]
    ReleaseAsset {
        owner: String,
        repo: String,
        id: u64,
    },
    #[serde(rename = "actions.artifact")]
    Artifact {
        owner: String,
        repo: String,
        id: u64,
    },
    #[serde(rename = "actions.run")]
    Run {
        owner: String,
        repo: String,
        id: u64,
    },
    #[serde(rename = "issue.read")]
    Issue {
        owner: String,
        repo: String,
        number: u64,
    },
    #[serde(rename = "pull.read")]
    Pull {
        owner: String,
        repo: String,
        number: u64,
    },
    #[serde(rename = "repository.read")]
    Repository { owner: String, repo: String },
    #[serde(rename = "file.content")]
    FileContent {
        owner: String,
        repo: String,
        path: String,
        #[serde(
            rename = "ref",
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        reference: Option<String>,
    },
    #[serde(rename = "file.read")]
    File {
        owner: String,
        repo: String,
        path: String,
        #[serde(
            rename = "ref",
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        reference: Option<String>,
    },
}

impl Read {
    pub fn access_only(&self) -> bool {
        matches!(
            self,
            Self::FileList { .. }
                | Self::Branch { .. }
                | Self::Diff { .. }
                | Self::PullList { .. }
                | Self::ReviewComments { .. }
                | Self::CommitChecks { .. }
                | Self::CommitStatus { .. }
                | Self::Releases { .. }
                | Self::Release { .. }
                | Self::ReleaseAssets { .. }
                | Self::Runs { .. }
                | Self::Workflows { .. }
                | Self::Workflow { .. }
                | Self::Jobs { .. }
                | Self::Artifacts { .. }
                | Self::JobLogs { .. }
        )
    }
    fn permissions(&self) -> &'static [&'static str] {
        match self {
            Self::Discussion { .. }
            | Self::DiscussionComments { .. }
            | Self::DiscussionReplies { .. }
            | Self::DiscussionSearch { .. }
            | Self::Discussions { .. }
            | Self::DiscussionCategories { .. } => &["github.discussions.read"],
            Self::Issue { .. } | Self::Comments { .. } | Self::IssueSearch { .. } => {
                &["github.issues.read"]
            }
            Self::Pull { .. }
            | Self::PullSearch { .. }
            | Self::PullList { .. }
            | Self::Threads { .. }
            | Self::ThreadComments { .. }
            | Self::Reviews { .. }
            | Self::PullComments { .. } => &["github.pulls.read"],
            Self::Files { .. }
            | Self::Diff { .. }
            | Self::Commits { .. }
            | Self::ReviewComments { .. } => &["github.pulls.read", "github.code.read"],
            Self::PullChecks { .. } | Self::PullStatus { .. } | Self::Shipping { .. } => {
                &["github.pulls.read", "github.actions.read"]
            }
            Self::ReleaseAsset { .. }
            | Self::Releases { .. }
            | Self::Release { .. }
            | Self::ReleaseAssets { .. } => &["github.releases.read"],
            Self::Run { .. }
            | Self::Artifact { .. }
            | Self::Runs { .. }
            | Self::Workflows { .. }
            | Self::Workflow { .. }
            | Self::Jobs { .. }
            | Self::Artifacts { .. }
            | Self::JobLogs { .. }
            | Self::CommitChecks { .. }
            | Self::CommitStatus { .. } => &["github.actions.read"],
            _ => &["github.code.read"],
        }
    }
    fn supports(&self, targets: Option<&[Read]>, team: bool) -> bool {
        if matches!(self, Self::DiscussionSearch { .. }) {
            return team
                && self.valid()
                && targets.is_some_and(|ts| {
                    ts.len() <= 30
                        && ts
                            .iter()
                            .all(|t| matches!(t, Self::Discussion { .. }) && t.valid())
                });
        }
        if matches!(
            self,
            Self::Project { .. }
                | Self::DiscussionComments { .. }
                | Self::DiscussionReplies { .. }
                | Self::FileContent { .. }
                | Self::ProjectList { .. }
                | Self::ProjectItems { .. }
                | Self::ProjectItem { .. }
                | Self::ProjectItemField { .. }
                | Self::ProjectFields { .. }
        ) {
            return !team && targets.is_none() && self.valid();
        }
        if !self.valid() {
            return false;
        }
        let Some(targets) = targets else {
            return !team
                || !matches!(
                    self,
                    Self::IssueSearch { .. }
                        | Self::PullSearch { .. }
                        | Self::FileSearch { .. }
                        | Self::RepositorySearch { .. }
                        | Self::RepositoryList { .. }
                );
        };
        (!team || !matches!(self, Self::RepositoryList { .. }))
            && targets.len() <= 30
            && matches!(
                self,
                Self::IssueSearch { .. }
                    | Self::PullSearch { .. }
                    | Self::RepositorySearch { .. }
                    | Self::RepositoryList { .. }
                    | Self::FileSearch { .. }
            )
            && targets.iter().all(|target| {
                target.valid()
                    && match self {
                        Self::IssueSearch { .. } => matches!(target, Self::Issue { .. }),
                        Self::PullSearch { .. } => {
                            matches!(target, Self::Pull { .. } | Self::Issue { .. })
                        }
                        Self::RepositorySearch { .. } => matches!(target, Self::Repository { .. }),
                        Self::RepositoryList { .. } => {
                            !team && matches!(target, Self::Repository { .. })
                        }
                        Self::FileSearch { .. } => matches!(target, Self::File { .. }),
                        _ => false,
                    }
            })
    }
    fn valid(&self) -> bool {
        let segment = |s: &str| !matches!(s, "" | "." | "..");
        let safe = |s: &str| {
            segment(s)
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        };
        let paging = |p: &u8, n: &u8| (1..=100).contains(p) && (1..=30).contains(n);
        let sha = |s: &str| {
            s.len() == 40
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        };
        let id = |n: &u64| (1..=9007199254740991).contains(n);
        let node = |s: &str| {
            (1..=256).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_=-".contains(&b))
        };
        let git_ref = |s: &str| s.len() <= 256 && s.split('/').all(safe);
        let (owner, repo, valid) = match self {
            Self::FileList {
                owner,
                repo,
                path,
                reference,
                page,
                per_page,
            } => (
                owner,
                repo,
                paging(page, per_page)
                    && path.chars().count() <= 1024
                    && (path.is_empty() || path.split('/').all(segment))
                    && !path.chars().any(|c| c.is_control() || c == '\\')
                    && reference.as_deref().is_none_or(git_ref),
            ),
            Self::Branch {
                owner,
                repo,
                branch,
            } => (owner, repo, git_ref(branch)),
            Self::PullList {
                owner,
                repo,
                state,
                page,
                per_page,
            } => (
                owner,
                repo,
                paging(page, per_page) && matches!(state.as_str(), "open" | "closed" | "all"),
            ),
            Self::CommitChecks {
                owner,
                repo,
                reference,
                page,
                per_page,
            }
            | Self::CommitStatus {
                owner,
                repo,
                reference,
                page,
                per_page,
            } => (owner, repo, paging(page, per_page) && git_ref(reference)),
            Self::Release { owner, repo, id: n }
            | Self::Workflow { owner, repo, id: n }
            | Self::JobLogs {
                owner, repo, id: n, ..
            } => (owner, repo, id(n)),
            Self::ReleaseAssets {
                owner,
                repo,
                id: n,
                page,
                per_page,
            }
            | Self::Jobs {
                owner,
                repo,
                id: n,
                page,
                per_page,
            }
            | Self::ReviewComments {
                owner,
                repo,
                number: n,
                page,
                per_page,
            } => (owner, repo, id(n) && paging(page, per_page)),
            Self::Discussions {
                owner,
                repo,
                per_page,
                after,
            }
            | Self::DiscussionCategories {
                owner,
                repo,
                per_page,
                after,
            } => (
                owner,
                repo,
                (1..=30).contains(per_page)
                    && after
                        .as_ref()
                        .is_none_or(|s| (1..=1024).contains(&s.chars().count())),
            ),
            Self::ProjectItem {
                owner,
                owner_type,
                number,
                item_id,
                per_page,
                after,
            }
            | Self::ProjectItemField {
                owner,
                owner_type,
                number,
                item_id,
                per_page,
                after,
                ..
            } => {
                return valid_project(owner, owner_type, *number, *per_page, after.as_deref())
                    && node(item_id)
                    && !matches!(self, Self::ProjectItemField { field_name, .. } if !(1..=256).contains(&field_name.chars().count()));
            }
            Self::DiscussionSearch {
                query,
                per_page,
                after,
            } => {
                return !query.trim().is_empty()
                    && query.chars().count() <= 256
                    && (1..=30).contains(per_page)
                    && after.as_ref().is_none_or(|s| (1..=1024).contains(&s.len()));
            }
            Self::Shipping {
                owner,
                repo,
                number,
                head_sha,
            } => (
                owner,
                repo,
                (1..=9007199254740991).contains(number) && sha(head_sha),
            ),
            Self::Threads {
                owner,
                repo,
                number,
                after,
                per_page,
            }
            | Self::ThreadComments {
                owner,
                repo,
                number,
                after,
                per_page,
                ..
            } => {
                if let Self::ThreadComments {
                    thread_id,
                    head_sha,
                    ..
                } = self
                    && (!sha(head_sha)
                        || !(1..=256).contains(&thread_id.len())
                        || !thread_id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_=-".contains(&b)))
                {
                    return false;
                }
                (
                    owner,
                    repo,
                    valid_project(owner, "user", *number, *per_page, after.as_deref()),
                )
            }
            Self::Branches {
                owner,
                repo,
                page,
                per_page,
            }
            | Self::Releases {
                owner,
                repo,
                page,
                per_page,
            }
            | Self::Runs {
                owner,
                repo,
                page,
                per_page,
            }
            | Self::Workflows {
                owner,
                repo,
                page,
                per_page,
            }
            | Self::Artifacts {
                owner,
                repo,
                page,
                per_page,
            } => (owner, repo, paging(page, per_page)),
            Self::ProjectList {
                owner,
                owner_type,
                per_page,
                after,
                query,
            } => {
                return valid_project(owner, owner_type, 1, *per_page, after.as_deref())
                    && query
                        .as_ref()
                        .is_none_or(|q| !q.trim().is_empty() && q.len() <= 256);
            }
            Self::Project {
                owner,
                owner_type,
                number,
            } => return valid_project(owner, owner_type, *number, 1, None),
            Self::ProjectItems {
                owner,
                owner_type,
                number,
                per_page,
                after,
            }
            | Self::ProjectFields {
                owner,
                owner_type,
                number,
                per_page,
                after,
            } => return valid_project(owner, owner_type, *number, *per_page, after.as_deref()),
            Self::IssueSearch {
                query,
                page,
                per_page,
            }
            | Self::PullSearch {
                query,
                page,
                per_page,
            }
            | Self::RepositorySearch {
                query,
                page,
                per_page,
            }
            | Self::FileSearch {
                query,
                page,
                per_page,
            } => return paging(page, per_page) && !query.trim().is_empty() && query.len() <= 256,
            Self::RepositoryList { page, per_page } => return paging(page, per_page),
            Self::Files {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Self::Reviews {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Self::PullComments {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Self::Commits {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Self::PullChecks {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Self::PullStatus {
                owner,
                repo,
                number,
                page,
                per_page,
            }
            | Self::Comments {
                owner,
                repo,
                number,
                page,
                per_page,
            } => (
                owner,
                repo,
                paging(page, per_page) && (1..=9007199254740991).contains(number),
            ),
            Self::Run { owner, repo, id }
            | Self::Artifact { owner, repo, id }
            | Self::ReleaseAsset { owner, repo, id } => {
                (owner, repo, (1..=9007199254740991).contains(id))
            }
            Self::Diff {
                owner,
                repo,
                number,
            }
            | Self::Discussion {
                owner,
                repo,
                number,
            }
            | Self::Issue {
                owner,
                repo,
                number,
            }
            | Self::Pull {
                owner,
                repo,
                number,
            } => (owner, repo, (1..=9007199254740991).contains(number)),
            Self::Repository { owner, repo } => (owner, repo, true),
            Self::DiscussionComments {
                owner,
                repo,
                number,
                per_page,
                after,
            }
            | Self::DiscussionReplies {
                owner,
                repo,
                number,
                per_page,
                after,
                ..
            } => (
                owner,
                repo,
                (1..=9007199254740991).contains(number)
                    && (1..=30).contains(per_page)
                    && after
                        .as_ref()
                        .is_none_or(|s| (1..=1024).contains(&s.chars().count()))
                    && !matches!(self,Self::DiscussionReplies{comment_id,..} if !(1..=256).contains(&comment_id.len()) || !comment_id.bytes().all(|b|b.is_ascii_alphanumeric()||b"_=-".contains(&b))),
            ),
            Self::FileContent {
                owner,
                repo,
                path,
                reference,
            }
            | Self::File {
                owner,
                repo,
                path,
                reference,
            } => (
                owner,
                repo,
                path.len() <= 1024
                    && path.split('/').all(segment)
                    && !path.chars().any(|c| c.is_control() || c == '\\')
                    && reference
                        .as_ref()
                        .is_none_or(|r| r.len() <= 256 && r.split('/').all(safe)),
            ),
        };
        valid && owner.len() <= 100 && repo.len() <= 100 && safe(owner) && safe(repo)
    }
}

fn valid_project(owner: &str, kind: &str, number: u64, n: u8, after: Option<&str>) -> bool {
    segment(owner)
        && matches!(kind, "organization" | "user")
        && (1..=9007199254740991).contains(&number)
        && (1..=30).contains(&n)
        && after.is_none_or(|c| (1..=1024).contains(&c.len()))
}

impl Proof {
    fn supported(&self) -> bool {
        if self.transport == Transport::OfficialMcp {
            return matches!(
                self.operation,
                Read::File { .. }
                    | Read::RepositorySearch { .. }
                    | Read::FileSearch { .. }
                    | Read::Branches { .. }
                    | Read::Diff { .. }
                    | Read::Files { .. }
                    | Read::Reviews { .. }
                    | Read::PullComments { .. }
                    | Read::Commits { .. }
                    | Read::Pull { .. }
                    | Read::PullChecks { .. }
                    | Read::PullStatus { .. }
            ) && self.operation.valid()
                && digest(&self.digest)
                && self.access_targets.is_none()
                && self.download.is_none()
                && self.project_identity.is_none()
                && self.discussion_identity.is_none()
                && self.project_list.is_none();
        }
        if [
            self.project_identity.is_some(),
            self.project_list.is_some(),
            self.discussion_identity.is_some(),
            self.access_targets.is_some(),
            self.download.is_some(),
        ]
        .into_iter()
        .filter(|b| *b)
        .count()
            > 1
        {
            return false;
        }
        let transport = match &self.operation {
            Read::ProjectList { .. } => {
                let Some(list) = &self.project_list else {
                    return false;
                };
                if list.projects.len() > 30
                    || !list
                        .projects
                        .iter()
                        .all(|id| id.valid() && id.repositories.is_empty())
                {
                    return false;
                }
                Transport::Graphql
            }
            Read::Project {
                owner,
                owner_type,
                number,
            }
            | Read::ProjectItems {
                owner,
                owner_type,
                number,
                ..
            }
            | Read::ProjectItem {
                owner,
                owner_type,
                number,
                ..
            }
            | Read::ProjectItemField {
                owner,
                owner_type,
                number,
                ..
            }
            | Read::ProjectFields {
                owner,
                owner_type,
                number,
                ..
            } => {
                if !self.project_identity.as_ref().is_some_and(|id| {
                    id.valid()
                        && id.owner.eq_ignore_ascii_case(owner)
                        && id.owner_type == *owner_type
                        && id.project_number == *number
                }) {
                    return false;
                }
                Transport::Graphql
            }
            _ if self.project_identity.is_some() || self.project_list.is_some() => return false,
            Read::Discussion { .. }
            | Read::DiscussionComments { .. }
            | Read::DiscussionReplies { .. }
            | Read::Discussions { .. }
            | Read::DiscussionCategories { .. }
            | Read::Shipping { .. }
            | Read::Threads { .. }
            | Read::ThreadComments { .. } => Transport::Graphql,
            _ => Transport::Rest,
        };
        if self.transport != transport
            || self.discussion_identity.as_ref().is_some_and(|id| {
                !(1..=9007199254740991).contains(&id.repository_id)
                    || !matches!(
                        self.operation,
                        Read::Discussion { .. }
                            | Read::DiscussionComments { .. }
                            | Read::DiscussionReplies { .. }
                            | Read::Repository { .. }
                    )
            })
            || !digest(&self.digest)
            || !self
                .operation
                .supports(self.access_targets.as_deref(), false)
        {
            return false;
        }
        let Some(receipt) = &self.download else {
            return true;
        };
        let (kind, owner, repo, id) = match &self.operation {
            Read::ReleaseAsset { owner, repo, id } => (DownloadKind::Release, owner, repo, id),
            Read::Artifact { owner, repo, id } => (DownloadKind::Artifact, owner, repo, id),
            Read::Run { owner, repo, id } => (DownloadKind::Logs, owner, repo, id),
            _ => return false,
        };
        let op = &receipt.operation;
        kind == op.kind
            && owner == &op.owner
            && repo == &op.repo
            && id == &op.id
            && (1..=10485760).contains(&receipt.size)
            && digest(&receipt.sha256)
            && (1..=180).contains(&receipt.filename.len())
            && receipt
                .filename
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    }
}

fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

const MAX_SOURCES: usize = 64;
const CONCURRENT_SOURCES: usize = 6;

#[derive(Default)]
pub(crate) struct Checks {
    outcomes: HashMap<GitHubCheck, Decision>,
    pending: Vec<GitHubCheck>,
    renewal: Option<KnowledgeRenewal>,
    renewed: HashMap<Uuid, bool>,
    unavailable: Option<&'static str>,
    sources: usize,
    deadline: Option<tokio::time::Instant>,
}

const MAX_RENEWALS: usize = 200;
const RENEWAL_LIMIT: Duration = Duration::from_secs(6);

impl Checks {
    fn queue_renewal(
        &mut self,
        workspace: Uuid,
        actor: &HumanActor,
        document: Uuid,
    ) -> &'static str {
        match self.renewed.get(&document) {
            Some(true) => return KNOWLEDGE,
            Some(false) => return UNCHECKED,
            None => {}
        }
        let queued = self.renewal.as_ref().map_or(0, |r| r.document_ids.len());
        if self.renewed.len() + queued >= MAX_RENEWALS {
            return UNCHECKED;
        }
        let renewal = self.renewal.get_or_insert_with(|| KnowledgeRenewal {
            workspace_id: workspace,
            user_id: actor.user_id.clone(),
            membership_id: actor.membership_id,
            document_ids: Vec::new(),
        });
        if !renewal.document_ids.contains(&document) {
            renewal.document_ids.push(document);
        }
        UNCHECKED
    }

    fn decision(&mut self, key: GitHubCheck) -> Decision {
        if let Some(answer) = self.outcomes.get(&key) {
            if self.unavailable.is_none() || *answer == Decision::RateLimited {
                self.unavailable = answer.reason().or(self.unavailable);
            }
            return *answer;
        }
        if self.pending.contains(&key) {
            return Decision::Revoked;
        }
        self.sources += 1;
        if self.sources > MAX_SOURCES {
            self.unavailable.get_or_insert("too-many-sources");
        } else {
            self.pending.push(key);
        }
        Decision::Revoked
    }

    pub(crate) fn complete(&self) -> Result<bool, HistoryError> {
        if let Some(reason) = self.unavailable {
            return Err(HistoryError::Unavailable(reason));
        }
        if self
            .deadline
            .is_some_and(|d| tokio::time::Instant::now() >= d)
        {
            return Err(HistoryError::Unavailable("sources-deadline"));
        }
        Ok(self.pending.is_empty() && self.renewal.is_none())
    }

    pub(crate) async fn resolve(
        mut self,
        authority: &impl Authority,
    ) -> Result<Self, HistoryError> {
        let deadline = *self
            .deadline
            .get_or_insert_with(|| tokio::time::Instant::now() + Duration::from_secs(10));
        let renewal = self.renewal.take();
        let renew = async {
            let Some(request) = &renewal else {
                return HashMap::new();
            };
            let unavailable = tokio::time::timeout(RENEWAL_LIMIT, authority.renew(request))
                .await
                .ok()
                .flatten();
            request
                .document_ids
                .iter()
                .map(|id| {
                    let checked = unavailable.as_ref().is_some_and(|ids| !ids.contains(id));
                    (*id, checked)
                })
                .collect::<HashMap<_, _>>()
        };
        let pending = std::mem::take(&mut self.pending);
        let (renewed, outcomes) = tokio::join!(renew, Self::github(pending, authority, deadline));
        self.renewed.extend(renewed);
        self.outcomes.extend(outcomes?);
        Ok(self)
    }

    async fn github(
        pending: Vec<GitHubCheck>,
        authority: &impl Authority,
        deadline: tokio::time::Instant,
    ) -> Result<HashMap<GitHubCheck, Decision>, HistoryError> {
        let mut outcomes = HashMap::new();
        let mut checks = futures_util::stream::iter(pending)
            .map(|key| async move {
                let decision = authority.check(&key).await;
                (key, decision)
            })
            .buffer_unordered(CONCURRENT_SOURCES);
        let mut limited = None;
        while let Some((key, decision)) = tokio::time::timeout_at(deadline, checks.next())
            .await
            .map_err(|_| HistoryError::Unavailable(limited.unwrap_or("sources-deadline")))?
        {
            if decision == Decision::RateLimited {
                limited = decision.reason();
            }
            outcomes.insert(key, decision);
        }
        drop(checks);
        Ok(outcomes)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Investigation {
    membership_id: Uuid,
    selection_version: i32,
    origin: Origin,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Source {
    #[serde(rename = "atlassian-source")]
    Atlassian {
        account_id: Uuid,
        source_id: Uuid,
        membership_id: Uuid,
        generation: i32,
        grants_version: i32,
        binding: String,
    },
    GithubPersonal {
        membership_id: Uuid,
        account_id: Uuid,
        generation: i32,
        selection_version: i32,
        #[serde(default, deserialize_with = "present")]
        origin: Option<String>,
        #[serde(default, deserialize_with = "present")]
        conversation_id: Option<Uuid>,
        #[serde(default, deserialize_with = "present")]
        task_id: Option<Uuid>,
        #[serde(default, deserialize_with = "present")]
        task_generation: Option<u32>,
        #[serde(default, deserialize_with = "present")]
        batch_id: Option<Uuid>,
        proof: Option<Box<Proof>>,
    },
    #[serde(rename = "github-source")]
    Github {
        integration_id: Uuid,
        source_id: Uuid,
        generation: i32,
        grants_version: i32,
        #[serde(default, deserialize_with = "present")]
        required_permissions: Option<Vec<String>>,
        #[serde(default, deserialize_with = "present")]
        investigation: Option<Investigation>,
        #[serde(default, deserialize_with = "present")]
        read_proof: Option<Box<TeamProof>>,
    },
    #[serde(rename = "integration-source")]
    Integration {
        integration_id: Uuid,
        source_id: Uuid,
    },
    GoogleIntegration {
        integration_id: Uuid,
        membership_id: Uuid,
        account_id: String,
        generation: i32,
        #[serde(rename = "scopes")]
        _scopes: Vec<String>,
        required_scopes: Vec<String>,
    },
    GoogleFile {
        integration_id: Uuid,
        membership_id: Uuid,
        account_id: String,
        generation: i32,
        file_id: String,
        conversation_id: Uuid,
        read: FileReceipt,
    },
    PrivateConversation {
        conversation_id: Uuid,
        snapshot: Option<bool>,
    },
    PersonalMemory {
        membership_id: Uuid,
    },
    PublicWeb {
        url: String,
    },
    KnowledgeDocument(Citation),
    #[serde(untagged)]
    Local(Local),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Citation {
    workspace_id: Uuid,
    source_id: Uuid,
    document_id: Uuid,
    revision_id: Uuid,
    publication_id: Uuid,
    access_epoch: i32,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Context {
    Reply,
    Receipt,
    Result,
    Dependency,
    ReplyDependency,
}

impl Context {
    fn nested(self) -> bool {
        matches!(self, Self::Dependency | Self::ReplyDependency)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileReceipt {
    read_at: String,
    sha256: String,
    representation: String,
    version: Option<String>,
    modified_time: Option<String>,
}

impl FileReceipt {
    fn valid(&self, google: bool) -> bool {
        let iso = |s: &str| s.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(s).is_ok();
        iso(&self.read_at)
            && digest(&self.sha256)
            && (matches!(
                self.representation.as_str(),
                "text" | "extracted" | "metadata"
            ) || google && self.representation == "export")
            && self
                .version
                .as_ref()
                .is_none_or(|s| google && s.len() <= 64)
            && self.modified_time.as_ref().is_none_or(|s| google && iso(s))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Local {
    Table {
        table_id: Uuid,
    },
    TableRows {
        table_id: Uuid,
        revision: String,
    },
    TableSchema {
        table_id: Uuid,
        revision: String,
    },
    PrivateTask {
        task_id: Uuid,
    },
    Project {
        project_id: Uuid,
        revision: u32,
    },
    WorkspaceSkill {
        skill_id: Uuid,
        revision: String,
    },
    AgentDefinition {
        agent_id: Uuid,
        revision: String,
    },
    CreationTeam {
        team_id: Uuid,
        authority: String,
    },
    WorkflowDefinition {
        workflow_id: Uuid,
        revision: Uuid,
    },
    WorkflowProvider {
        integration_id: Uuid,
        generation: i32,
    },
    McpIntegration {
        integration_id: Uuid,
        authorization_epoch: i32,
        catalog: Option<bool>,
    },
    TulipfarmFile {
        file_id: Uuid,
        conversation_id: Uuid,
        membership_id: Uuid,
        read: FileReceipt,
    },
    LibraryFile {
        file_id: Uuid,
        membership_id: Uuid,
        read: Option<FileReceipt>,
    },
}

pub(crate) struct Policy {
    workspace: Uuid,
    actor: HumanActor,
    chat: Uuid,
    project: bool,
    pub checks: Checks,
    cache: HashMap<(Context, Value), Option<&'static str>>,
    derived: HashMap<Value, Option<Derived>>,
    tables: HashMap<Uuid, Option<TableAccess>>,
    agents: HashMap<SourceRevision, bool>,
    skills: HashMap<SourceRevision, Option<SkillAccess>>,
    installed: HashMap<&'static str, bool>,
}

type DerivedItems = (Option<Uuid>, Vec<Value>);
type Derived = Vec<DerivedItems>;

const OPTIONAL_RELATIONS: [&str; 7] = [
    "tf_chat_authoring_drafts",
    "tf_conversation_model_sources",
    "tf_conversation_results",
    "tf_file_skill_sources",
    "tf_github_task_selection",
    "tf_mcp_actions",
    "tf_private_tasks",
];

pub(crate) async fn installed(
    w: &WorkspaceTx<'_>,
    relations: &[String],
) -> Result<Vec<bool>, tokio_postgres::Error> {
    w.tx.query_typed(
        "SELECT to_regclass(name) IS NOT NULL FROM unnest($1::text[]) WITH ORDINALITY r(name,n) ORDER BY n",
        &[(&relations, Type::TEXT_ARRAY)],
    )
    .await?
    .iter()
    .map(|row| row.try_get(0))
    .collect()
}

fn saved_source(source: &Value, kind: &str, id: &str) -> Option<SourceRevision> {
    if source["kind"] != kind {
        return None;
    }
    Some((
        Uuid::parse_str(source[id].as_str()?).ok()?,
        source["revision"].as_str()?.to_owned(),
    ))
}

fn saved_agent(source: &Value) -> Option<SourceRevision> {
    saved_source(source, "agent-definition", "agentId")
}

fn saved_skill(source: &Value) -> Option<SourceRevision> {
    saved_source(source, "workspace-skill", "skillId")
}

fn derived_items(row: &Row, column: usize) -> Result<Option<DerivedItems>, EntryError> {
    Ok(match row.try_get(column + 1)? {
        Some(Value::Array(items)) => Some((row.try_get(column)?, items)),
        _ => None,
    })
}

#[derive(Default)]
struct Batch {
    positions: Vec<i32>,
    ids: Vec<Uuid>,
    revisions: Vec<String>,
}

impl Batch {
    fn new(sources: &[Value], saved: fn(&Value) -> Option<SourceRevision>) -> Self {
        let mut batch = Self::default();
        for (position, source) in (0..).zip(sources) {
            if let Some((id, revision)) = saved(source) {
                batch.positions.push(position);
                batch.ids.push(id);
                batch.revisions.push(revision);
            }
        }
        batch
    }

    async fn rows(&self, w: &WorkspaceTx<'_>, sql: Option<String>) -> Result<Vec<Row>, EntryError> {
        let Some(sql) = sql.filter(|_| !self.ids.is_empty()) else {
            return Ok(Vec::new());
        };
        Ok(w.tx
            .query_typed(
                &sql,
                &[
                    (&self.positions, Type::INT4_ARRAY),
                    (&self.ids, Type::UUID_ARRAY),
                    (&self.revisions, Type::TEXT_ARRAY),
                ],
            )
            .await?)
    }
}

#[derive(Default)]
struct SourceGraph {
    sources: Vec<Value>,
    indexes: HashMap<Value, usize>,
    uses: Vec<HashMap<usize, bool>>,
    limited: usize,
}

impl SourceGraph {
    fn add(&mut self, source: &Value) -> usize {
        if let Some(index) = self.indexes.get(source) {
            return *index;
        }
        let index = self.sources.len();
        self.indexes.insert(source.clone(), index);
        self.sources.push(source.clone());
        self.uses.push(HashMap::new());
        self.limited += usize::from(source["kind"] != "public-web");
        index
    }

    fn required(&self, roots: Vec<usize>) -> Vec<Value> {
        let mut required = HashSet::new();
        let mut passed = HashSet::new();
        let mut pending: Vec<_> = roots.into_iter().map(|index| (index, false)).collect();
        while let Some((index, incidental)) = pending.pop() {
            let reached = if incidental {
                &mut passed
            } else {
                &mut required
            };
            if !reached.insert(index) {
                continue;
            }
            let source = &self.sources[index];
            let chat = (source["kind"] == "private-conversation")
                .then(|| source["conversationId"].as_str())
                .flatten()
                .and_then(|id| Uuid::parse_str(id).ok());
            pending.extend(self.uses[index].iter().map(|(child, drafted)| {
                let follows = incidental && viewed_agent_or_chat(&self.sources[*child], chat);
                (*child, *drafted || follows)
            }));
        }
        required
            .into_iter()
            .filter_map(|index| checked_source(&self.sources[index]))
            .collect()
    }
}

fn saved_list(value: Option<Value>) -> Option<Vec<Value>> {
    match value {
        None | Some(Value::Null) => Some(Vec::new()),
        Some(Value::Array(items)) => Some(items),
        _ => None,
    }
}

fn superseded_github(source: &Value, task: Uuid, generation: i32) -> bool {
    let (origin, task_id, read) = match source["kind"].as_str() {
        Some("github-personal") => (
            &source["origin"],
            &source["taskId"],
            &source["taskGeneration"],
        ),
        Some("github-source") => {
            let origin = &source["investigation"]["origin"];
            (&origin["kind"], &origin["taskId"], &origin["generation"])
        }
        _ => return false,
    };
    origin == "task"
        && task_id == task.to_string().as_str()
        && read
            .as_i64()
            .is_some_and(|read| read < i64::from(generation))
}

fn checked_source(source: &Value) -> Option<Value> {
    match source["kind"].as_str() {
        Some("task") => Some(json!({"kind": "private-task", "taskId": source["taskId"]})),
        Some("attachment" | "row-attachment" | "file" | "google-drive-file") => None,
        _ => Some(source.clone()),
    }
}

fn viewed_agent_or_chat(source: &Value, chat: Option<Uuid>) -> bool {
    source["kind"] == "agent-definition"
        || chat.is_some_and(|chat| {
            source["kind"] == "private-conversation"
                && source["conversationId"] == chat.to_string().as_str()
        })
}

fn allowed(result: Result<(), AccessError>, version: i32) -> Result<bool, EntryError> {
    match result {
        Ok(()) => Ok(true),
        Err(AccessError::Denied | AccessError::McpEgressDenied) => Ok(false),
        Err(AccessError::Pg(e)) => Err(operation_error(version, e)),
        Err(AccessError::InvalidPolicy(_)) => Err(EntryError::Internal),
    }
}

impl Policy {
    pub(crate) fn new(
        workspace: Uuid,
        user_id: String,
        membership_id: Uuid,
        chat: Uuid,
        project: bool,
        checks: Checks,
    ) -> Self {
        Self {
            workspace,
            actor: HumanActor {
                user_id,
                membership_id,
            },
            chat,
            project,
            checks,
            cache: HashMap::new(),
            derived: HashMap::new(),
            tables: HashMap::new(),
            agents: HashMap::new(),
            skills: HashMap::new(),
            installed: HashMap::new(),
        }
    }

    async fn installed(
        &mut self,
        w: &WorkspaceTx<'_>,
        name: &'static str,
    ) -> Result<bool, EntryError> {
        if self.installed.is_empty() {
            let relations = OPTIONAL_RELATIONS.map(|name| w.table(name));
            self.installed = OPTIONAL_RELATIONS
                .into_iter()
                .zip(installed(w, &relations).await?)
                .collect();
        }
        self.installed
            .get(name)
            .copied()
            .ok_or(EntryError::Internal)
    }

    pub(crate) async fn load(
        &mut self,
        w: &WorkspaceTx<'_>,
        sources: impl Iterator<Item = &Value>,
    ) -> Result<(), EntryError> {
        let sources: Vec<_> = sources.collect();
        self.load_tables(w, sources.iter().copied()).await?;
        let agents: HashSet<_> = sources
            .iter()
            .filter_map(|source| saved_agent(source))
            .filter(|agent| !self.agents.contains_key(agent))
            .collect();
        let skills: HashSet<_> = sources
            .iter()
            .filter_map(|source| saved_skill(source))
            .filter(|skill| !self.skills.contains_key(skill))
            .collect();
        if agents.is_empty() && skills.is_empty() {
            return Ok(());
        }
        let agents: Vec<_> = agents.into_iter().collect();
        let skills: Vec<_> = skills.into_iter().collect();
        let access = match source_access(w.tx, w.schema, &self.actor, &agents, &skills).await {
            Ok(access) => access,
            Err(error) => {
                allowed(Err(error), w.version)?;
                SourceAccess::default()
            }
        };
        self.agents.extend(agents.into_iter().map(|agent| {
            let readable = access.agents.contains(&agent);
            (agent, readable)
        }));
        self.skills.extend(skills.into_iter().map(|skill| {
            let found = access.skills.get(&skill).copied();
            (skill, found)
        }));
        Ok(())
    }

    async fn load_tables(
        &mut self,
        w: &WorkspaceTx<'_>,
        sources: impl Iterator<Item = &Value>,
    ) -> Result<(), EntryError> {
        let missing: HashSet<Uuid> = sources
            .filter(|source| {
                matches!(
                    source["kind"].as_str(),
                    Some("table" | "table-rows" | "table-schema")
                )
            })
            .filter_map(|source| Uuid::parse_str(source["tableId"].as_str()?).ok())
            .filter(|id| !self.tables.contains_key(id))
            .collect();
        if missing.is_empty() {
            return Ok(());
        }
        let ids: Vec<Uuid> = missing.into_iter().collect();
        let mut access = match table_access(w.tx, w.schema, &self.actor, &ids).await {
            Ok(access) => access,
            Err(error) => {
                allowed(Err(error), w.version)?;
                HashMap::new()
            }
        };
        self.tables
            .extend(ids.into_iter().map(|id| (id, access.remove(&id))));
        Ok(())
    }

    fn keeps_old_versions(&self, context: Context) -> bool {
        !self.project && matches!(context, Context::Reply | Context::ReplyDependency)
    }

    pub(crate) async fn authorize(
        &mut self,
        w: &WorkspaceTx<'_>,
        sources: &Value,
        context: Context,
    ) -> Result<Option<&'static str>, EntryError> {
        let Some(items) = sources.as_array().filter(|v| v.len() <= 1000) else {
            return Ok(Some(HIDDEN));
        };
        let retained_reply = context == Context::Reply;
        self.load(w, items.iter()).await?;
        let mut denial = None;
        let mut roots = Vec::new();
        for item in items {
            let reason = self.item(w, item, context).await?;
            if reason.is_none() || item["kind"] != "knowledge-document" {
                roots.push(item);
            }
            if let Some(reason) = reason {
                let priority = |text: &str| match text {
                    GOOGLE => 1,
                    UNCHECKED => 2,
                    KNOWLEDGE | REMOVED => 3,
                    REVOKED | CHANGED => 4,
                    _ => 5,
                };
                if denial.is_none_or(|old| priority(reason) > priority(old)) {
                    denial = Some(reason)
                }
            }
        }
        if retained_reply
            && !(self.project && denial.is_some())
            && !self.app_sources_allowed(w, &roots).await?
        {
            denial = Some(MCP);
        }
        if retained_reply && !self.project && denial == Some(HIDDEN) {
            denial = Some(MCP);
        }
        Ok(denial)
    }

    async fn item(
        &mut self,
        w: &WorkspaceTx<'_>,
        item: &Value,
        context: Context,
    ) -> Result<Option<&'static str>, EntryError> {
        let key = (context, item.clone());
        if let Some(cached) = self.cache.get(&key) {
            return Ok(*cached);
        }
        let reason = if item["kind"] == "knowledge-document" {
            self.knowledge(w, item).await?
        } else {
            match serde_json::from_value::<Source>(item.clone()) {
                Ok(source) => self.source(w, source, context).await?,
                Err(_) => Some(HIDDEN),
            }
        };
        let reason = reason.map(|text| if self.project { HIDDEN } else { text });
        self.cache.insert(key, reason);
        Ok(reason)
    }

    async fn app_sources_allowed(
        &mut self,
        w: &WorkspaceTx<'_>,
        items: &[&Value],
    ) -> Result<bool, EntryError> {
        let chat = self.chat.to_string();
        let roots = items.iter().copied().filter(|item| {
            item["kind"] != "private-conversation" || item["conversationId"] != chat.as_str()
        });
        let Some(required) = self.required_sources(w, roots).await? else {
            return Ok(false);
        };
        if !required
            .iter()
            .any(|item| item["kind"] == "mcp-integration")
        {
            return Ok(true);
        }
        self.load(w, required.iter()).await?;
        let mut allowed = self.owned_chat(w, self.chat, true).await?;
        for item in &required {
            let context = if item["kind"] == "personal-memory" {
                Context::Receipt
            } else {
                Context::ReplyDependency
            };
            allowed &= self.item(w, item, context).await?.is_none();
        }
        Ok(allowed)
    }

    async fn required_sources(
        &mut self,
        w: &WorkspaceTx<'_>,
        roots: impl Iterator<Item = &Value>,
    ) -> Result<Option<Vec<Value>>, EntryError> {
        let mut graph = SourceGraph::default();
        let roots: Vec<_> = roots.map(|item| graph.add(item)).collect();
        let mut index = 0;
        while index < graph.sources.len() {
            if graph.limited > 1000 {
                return Ok(None);
            }
            let source = graph.sources[index].clone();
            if !self.derived.contains_key(&source) {
                self.load_derived(w, graph.sources[index..].iter()).await?;
            }
            if !self.derived.contains_key(&source) {
                let derived = self.derived_sources(w, &source).await?;
                self.derived.insert(source.clone(), derived);
            }
            let Some(derived) = &self.derived[&source] else {
                return Ok(None);
            };
            for (drafting_chat, items) in derived {
                for item in items {
                    let child = graph.add(item);
                    let incidental =
                        drafting_chat.is_some_and(|chat| viewed_agent_or_chat(item, Some(chat)));
                    graph.uses[index]
                        .entry(child)
                        .and_modify(|current| *current &= incidental)
                        .or_insert(incidental);
                }
            }
            index += 1;
        }
        Ok(Some(graph.required(roots)))
    }

    pub(crate) async fn load_derived(
        &mut self,
        w: &WorkspaceTx<'_>,
        sources: impl Iterator<Item = &Value>,
    ) -> Result<(), EntryError> {
        let missing = |derived: &HashMap<Value, Option<Derived>>, source: &Value| {
            !derived.contains_key(source)
                && (saved_agent(source).is_some() || saved_skill(source).is_some())
        };
        let mut pending: HashSet<Value> = sources
            .filter(|source| missing(&self.derived, source))
            .cloned()
            .collect();
        let mut loaded = 0;
        while !pending.is_empty() && loaded <= 1000 {
            let level: Vec<Value> = pending.drain().collect();
            loaded += level.len();
            let found = self.saved_sources(w, &level).await?;
            let children: Vec<Value> = found
                .iter()
                .flatten()
                .flatten()
                .flat_map(|(_, items)| items)
                .cloned()
                .collect();
            self.derived.extend(level.into_iter().zip(found));
            pending.extend(
                children
                    .into_iter()
                    .filter(|source| missing(&self.derived, source)),
            );
        }
        Ok(())
    }

    async fn saved_sources(
        &mut self,
        w: &WorkspaceTx<'_>,
        sources: &[Value],
    ) -> Result<Vec<Option<Derived>>, EntryError> {
        let agents = Batch::new(sources, saved_agent);
        let skills = Batch::new(sources, saved_skill);
        let drafted = self.installed(w, "tf_chat_authoring_drafts").await?;
        let wanted = "unnest($1::int[],$2::uuid[],$3::text[]) q(n,id,revision)";
        let agent_sql = format!(
            "SELECT q.n,NULL::uuid,COALESCE(d.definition->'sources','[]')||COALESCE((
               SELECT jsonb_agg(jsonb_build_object('kind','workspace-skill','skillId',k->>'id','revision',k->>'revision'))
               FROM jsonb_array_elements(COALESCE(d.definition->'skills','[]')) k
               WHERE pg_input_is_valid(k->>'id','uuid')),'[]')
             FROM {wanted} JOIN {} d ON d.agent_id=q.id AND (d.revision=q.revision OR EXISTS(
               SELECT FROM {} s WHERE s.agent_id=d.agent_id AND s.definition_revision=d.revision AND s.soul_revision=q.revision))",
            w.table("tf_agent_definitions"),
            w.table("tf_agent_saved_revisions")
        );
        let skill_sql = format!(
            "SELECT q.n,NULL::uuid,COALESCE(r.definition->'sources','[]')
             FROM {wanted} JOIN {} r ON r.skill_id=q.id AND r.revision=q.revision",
            w.table("tf_workspace_skill_revisions")
        );
        let agent_draft_sql = drafted.then(|| {
            format!(
                "SELECT q.n,d.conversation_id,d.sources FROM {wanted}
                 JOIN {} a ON a.agent_id=q.id
                 LEFT JOIN {} s ON s.agent_id=a.agent_id AND s.soul_revision=a.accepted_revision
                 JOIN {} c ON c.outcome->'receipt'->>'commandId'=a.id::text
                 JOIN {} d ON d.id=c.draft_id
                 WHERE (a.accepted_revision=q.revision OR s.definition_revision=q.revision)
                   AND c.outcome->>'kind'='agent'",
                w.table("tf_agent_commands"),
                w.table("tf_agent_saved_revisions"),
                w.table("tf_chat_authoring_decisions"),
                w.table("tf_chat_authoring_drafts")
            )
        });
        let skill_draft_sql = drafted.then(|| {
            format!(
                "SELECT q.n,NULL::uuid,d.sources FROM {wanted}
                 JOIN {} d ON d.proposal->>'targetId'=q.id::text
                 JOIN {} c ON c.draft_id=d.id
                 WHERE c.outcome->>'kind'='skill' AND c.outcome->'receipt'->>'savedRevision'=q.revision",
                w.table("tf_chat_authoring_drafts"),
                w.table("tf_chat_authoring_decisions")
            )
        });
        let (agent_rows, skill_rows, agent_drafts, skill_drafts) = tokio::try_join!(
            agents.rows(w, Some(agent_sql)),
            skills.rows(w, Some(skill_sql)),
            agents.rows(w, agent_draft_sql),
            skills.rows(w, skill_draft_sql),
        )?;
        let position = |row: &Row| {
            usize::try_from(row.try_get::<_, i32>(0)?).map_err(|_| EntryError::Internal)
        };
        let mut found = vec![None; sources.len()];
        for row in agent_rows.iter().chain(&skill_rows) {
            found[position(row)?] = Some(Vec::new());
        }
        for row in agent_rows
            .iter()
            .chain(&skill_rows)
            .chain(&agent_drafts)
            .chain(&skill_drafts)
        {
            let entry: &mut Option<Derived> = &mut found[position(row)?];
            match (derived_items(row, 1)?, entry.as_mut()) {
                (Some(items), Some(derived)) => derived.push(items),
                _ => *entry = None,
            }
        }
        Ok(found)
    }

    async fn derived_sources(
        &mut self,
        w: &WorkspaceTx<'_>,
        source: &Value,
    ) -> Result<Option<Derived>, EntryError> {
        let id = |name: &str| {
            source[name]
                .as_str()
                .and_then(|value| Uuid::parse_str(value).ok())
        };
        let revision = source["revision"].as_str().unwrap_or_default();
        let mut found = Vec::new();
        match source["kind"].as_str() {
            Some("file" | "tulipfarm-file" | "library-file") => {
                let Some(file) = id("fileId") else {
                    return Ok(None);
                };
                if self.installed(w, "tf_file_skill_sources").await? {
                    found =
                        w.tx.query(
                            &format!(
                                "SELECT NULL::uuid,sources FROM {} WHERE file_id=$1",
                                w.table("tf_file_skill_sources")
                            ),
                            &[&file],
                        )
                        .await?;
                }
            }
            Some("agent-definition" | "workspace-skill") => return Ok(None),
            Some("workflow-definition") => {
                let Some(workflow) = id("workflowId") else {
                    return Ok(None);
                };
                if self.installed(w, "tf_chat_authoring_drafts").await? {
                    found = w
                        .tx
                        .query(
                            &format!(
                                "SELECT NULL::uuid,d.sources FROM {} d JOIN {} c ON c.draft_id=d.id
                                 WHERE d.proposal->>'kind'='workflow' AND c.outcome->>'kind'='workflow'
                                   AND c.outcome->>'workflowId'=$1 AND c.outcome->>'revision'=$2",
                                w.table("tf_chat_authoring_drafts"),
                                w.table("tf_chat_authoring_decisions")
                            ),
                            &[&workflow.to_string(), &revision],
                        )
                        .await?;
                }
            }
            Some("private-conversation") if source["snapshot"] != true => {
                let Some(chat) = id("conversationId") else {
                    return Ok(None);
                };
                if self.installed(w, "tf_conversation_model_sources").await? {
                    found.extend(
                        w.tx.query(
                            &format!(
                                "SELECT NULL::uuid,s.sources FROM {} s JOIN {turns} t ON t.id=s.turn_id WHERE t.conversation_id=$1
                                 UNION ALL SELECT NULL::uuid,s.sources FROM {steps} s JOIN {turns} t ON t.id=s.turn_id WHERE t.conversation_id=$1
                                 UNION ALL SELECT NULL::uuid,s.output->'sources' FROM {steps} s JOIN {turns} t ON t.id=s.turn_id
                                   WHERE t.conversation_id=$1 AND s.output IS NOT NULL AND s.output<>'null'::jsonb",
                                w.table("tf_conversation_model_sources"),
                                turns = w.table("tf_conversation_turns"),
                                steps = w.table("tf_conversation_execution_steps")
                            ),
                            &[&chat],
                        )
                        .await?,
                    );
                }
                if self.installed(w, "tf_conversation_results").await? {
                    found.extend(
                        w.tx.query(
                            &format!(
                                "SELECT NULL::uuid,sources FROM {} WHERE conversation_id=$1",
                                w.table("tf_conversation_results")
                            ),
                            &[&chat],
                        )
                        .await?,
                    );
                }
                if self.installed(w, "tf_mcp_actions").await? {
                    found.extend(
                        w.tx.query(
                            &format!(
                                "SELECT NULL::uuid,jsonb_build_array(jsonb_build_object('kind','mcp-integration',
                                   'integrationId',a.integration_id,'authorizationEpoch',a.authorization_epoch))||a.sources||COALESCE(r.sources,'[]')
                                 FROM {} a LEFT JOIN {} r ON r.action_id=a.id
                                 WHERE a.origin->>'kind'='private-chat' AND a.origin->>'conversationId'=$1",
                                w.table("tf_mcp_actions"),
                                w.table("tf_mcp_receipts")
                            ),
                            &[&chat.to_string()],
                        )
                        .await?,
                    );
                }
            }
            Some("knowledge-document") => {
                let Ok(doc) = serde_json::from_value::<Source>(source.clone()) else {
                    return Ok(None);
                };
                let Source::KnowledgeDocument(doc) = doc else {
                    return Ok(None);
                };
                if doc.workspace_id != self.workspace {
                    return Ok(None);
                }
                found =
                    w.tx.query(
                        &format!(
                            "SELECT NULL::uuid,r.sources FROM {} r JOIN {} d ON d.id=r.document_id
                             JOIN {} p ON p.document_id=d.id AND p.revision_id=r.id
                             WHERE r.id=$1 AND d.id=$2 AND d.source_id=$3 AND p.id=$4",
                            w.table("tf_knowledge_revisions"),
                            w.table("tf_knowledge_documents"),
                            w.table("tf_knowledge_publications")
                        ),
                        &[
                            &doc.revision_id,
                            &doc.document_id,
                            &doc.source_id,
                            &doc.publication_id,
                        ],
                    )
                    .await?;
                if found.is_empty() {
                    return Ok(None);
                }
            }
            Some("private-task") => {
                let Some(task) = id("taskId") else {
                    return Ok(None);
                };
                return self.task_sources(w, task, None).await;
            }
            Some("task") => {
                let (Some(task), Some(through)) = (
                    id("taskId"),
                    source["throughSequence"]
                        .as_i64()
                        .and_then(|sequence| i32::try_from(sequence).ok()),
                ) else {
                    return Ok(None);
                };
                return self
                    .task_sources(w, task, (through != i32::MAX).then_some(through))
                    .await;
            }
            Some("attachment") => {
                let (Some(attachment), Some(chat)) = (id("attachmentId"), id("conversationId"))
                else {
                    return Ok(None);
                };
                return self.attachment_sources(w, attachment, chat).await;
            }
            Some("row-attachment") => {
                return Ok(id("tableId")
                    .map(|table| vec![(None, vec![json!({"kind": "table", "tableId": table})])]));
            }
            _ => {}
        }
        found.iter().map(|row| derived_items(row, 0)).collect()
    }

    async fn attachment_sources(
        &self,
        w: &WorkspaceTx<'_>,
        attachment: Uuid,
        chat: Uuid,
    ) -> Result<Option<Derived>, EntryError> {
        let bound: bool = w
            .tx
            .query_one(
                &format!(
                    "SELECT EXISTS(SELECT FROM {} a JOIN {} p ON p.conversation_id=a.conversation_id
                       AND p.message_id=a.message_id AND p.attachment_id=a.id
                       WHERE a.id=$1 AND a.conversation_id=$2 AND a.state='bound')
                     OR EXISTS(SELECT FROM {} c WHERE c.id=$2 AND to_jsonb(c)->>'erased_at' IS NOT NULL)",
                    w.table("tf_conversation_attachments"),
                    w.table("tf_conversation_parts"),
                    w.table("tf_conversations")
                ),
                &[&attachment, &chat],
            )
            .await?
            .try_get(0)?;
        Ok(bound.then(|| {
            vec![(
                None,
                vec![json!({"kind": "private-conversation", "conversationId": chat})],
            )]
        }))
    }

    async fn task_sources(
        &mut self,
        w: &WorkspaceTx<'_>,
        task: Uuid,
        through: Option<i32>,
    ) -> Result<Option<Derived>, EntryError> {
        let (generation, start): (i32, i32) =
            if self.installed(w, "tf_github_task_selection").await? {
                match w
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT task_generation,context_start FROM {} WHERE task_id=$1",
                            w.table("tf_github_task_selection")
                        ),
                        &[&task],
                    )
                    .await?
                {
                    Some(row) => (row.try_get(0)?, row.try_get(1)?),
                    None => (0, 0),
                }
            } else {
                (0, 0)
            };
        let Some(row) =
            w.tx.query_opt(
                &format!(
                    "SELECT t.agent_id,COALESCE((
                       SELECT jsonb_agg(jsonb_build_object('kind','workspace-skill','skillId',k->>'id','revision',k->>'revision'))
                       FROM jsonb_array_elements(t.skills) k WHERE pg_input_is_valid(k->>'id','uuid')),'[]')||COALESCE((
                       SELECT jsonb_agg(jsonb_build_object('kind','agent-definition','agentId',s.agent_id,'revision',s.soul_revision))
                       FROM {} s WHERE s.agent_id=t.agent_id AND s.definition_revision=t.definition_revision),'[]'),
                       EXISTS(SELECT FROM {} s WHERE s.agent_id=t.agent_id AND s.definition_revision=t.definition_revision),
                       $2::int IS NULL OR EXISTS(SELECT FROM {} m WHERE m.task_id=t.id AND m.sequence=$2)
                     FROM {} t WHERE t.id=$1",
                    w.table("tf_agent_saved_revisions"),
                    w.table("tf_agent_saved_revisions"),
                    w.table("tf_agent_task_messages"),
                    w.table("tf_agent_tasks")
                ),
                &[&task, &through],
            )
            .await?
        else {
            return Ok(None);
        };
        let agent: Uuid = row.try_get(0)?;
        let saved: bool = row.try_get(2)?;
        let reached: bool = row.try_get(3)?;
        if !reached || through.is_some_and(|sequence| sequence < start) {
            return Ok(None);
        }
        if !saved
            && !(self.installed(w, "tf_private_tasks").await?
                && w.tx
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {} WHERE id=$1 AND built_in='bud'",
                            w.table("tf_agents")
                        ),
                        &[&agent],
                    )
                    .await?
                    .is_some())
        {
            return Ok(None);
        }
        let messages =
            w.tx.query(
                &format!(
                    "SELECT sources FROM {} WHERE task_id=$1 AND sequence>=$2 AND sequence<=$3 LIMIT 1001",
                    w.table("tf_agent_task_messages")
                ),
                &[&task, &start, &through.unwrap_or(i32::MAX)],
            )
            .await?;
        if messages.is_empty() {
            return Ok(None);
        }
        let steps =
            w.tx.query(
                &format!(
                    "SELECT s.mcp_sources,s.source_tables FROM {} b JOIN {} s ON s.run_id=b.run_id
                     WHERE b.task_id=$1 LIMIT 1001",
                    w.table("tf_agent_task_runs"),
                    w.table("tf_agent_task_steps")
                ),
                &[&task],
            )
            .await?;
        let receipts =
            w.tx.query(
                &format!(
                    "SELECT COALESCE(c.result->>'kind'='public-web',false),c.result->'sources',c.call->'tableId',
                       CASE WHEN c.call->>'tool'='tables.list' THEN c.result->'tables' END
                     FROM {} b JOIN {} c ON c.run_id=b.run_id
                     WHERE b.task_id=$1 AND b.generation>=$2 LIMIT 1001",
                    w.table("tf_agent_task_runs"),
                    w.table("tf_agent_tool_calls")
                ),
                &[&task, &generation],
            )
            .await?;
        let actions = if self.installed(w, "tf_mcp_actions").await? {
            w.tx.query(
                &format!(
                    "SELECT jsonb_build_array(jsonb_build_object('kind','mcp-integration',
                       'integrationId',a.integration_id,'authorizationEpoch',a.authorization_epoch))||a.sources||COALESCE(r.sources,'[]')
                     FROM {} a LEFT JOIN {} r ON r.action_id=a.id
                     WHERE a.origin->>'kind'='named-task' AND a.origin->>'taskId'=$1 LIMIT 1001",
                    w.table("tf_mcp_actions"),
                    w.table("tf_mcp_receipts")
                ),
                &[&task.to_string()],
            )
            .await?
        } else {
            Vec::new()
        };
        if [&messages, &steps, &receipts, &actions]
            .iter()
            .any(|rows| rows.len() > 1000)
        {
            return Ok(None);
        }
        let mut items = Vec::new();
        for value in std::iter::once(row.try_get(1))
            .chain(messages.iter().chain(&actions).map(|row| row.try_get(0)))
        {
            let Value::Array(sources) = value? else {
                return Ok(None);
            };
            items.extend(sources);
        }
        for step in steps {
            let Value::Array(sources) = step.try_get(0)? else {
                return Ok(None);
            };
            items.extend(
                sources
                    .into_iter()
                    .filter(|item| !superseded_github(item, task, generation)),
            );
            items.extend(
                step.try_get::<_, Vec<Uuid>>(1)?
                    .into_iter()
                    .map(|table| json!({"kind": "table", "tableId": table})),
            );
        }
        for receipt in receipts {
            let web: bool = receipt.try_get(0)?;
            let (Some(sources), Some(tables)) = (
                saved_list(receipt.try_get(1)?),
                saved_list(receipt.try_get(3)?),
            ) else {
                return Ok(None);
            };
            if web {
                items.extend(
                    sources
                        .iter()
                        .map(|page| json!({"kind": "public-web", "url": page["url"]})),
                );
            } else {
                items.extend(sources);
            }
            if let Some(table) = receipt.try_get::<_, Option<Value>>(2)?
                && !table.is_null()
            {
                items.push(json!({"kind": "table", "tableId": table}));
            }
            items.extend(
                tables
                    .iter()
                    .map(|table| json!({"kind": "table", "tableId": table["id"]})),
            );
        }
        Ok(Some(vec![(None, items)]))
    }

    async fn knowledge(
        &mut self,
        w: &WorkspaceTx<'_>,
        root: &Value,
    ) -> Result<Option<&'static str>, EntryError> {
        enum Visit {
            Enter(Value),
            Leave(Uuid),
        }
        let mut stack = vec![Visit::Enter(root.clone())];
        let mut seen = HashSet::new();
        let mut active = HashSet::new();
        let mut leaves = Vec::new();
        let mut total = 1;
        let mut lapsed = None;
        while let Some(visit) = stack.pop() {
            let raw = match visit {
                Visit::Leave(id) => {
                    active.remove(&id);
                    continue;
                }
                Visit::Enter(raw) => raw,
            };
            let top_level = active.is_empty();
            let Ok(source) = serde_json::from_value::<Source>(raw.clone()) else {
                return Ok(Some(if top_level { HIDDEN } else { KNOWLEDGE }));
            };
            if let Source::KnowledgeDocument(doc) = &source
                && active.contains(&doc.document_id)
            {
                return Ok(Some(KNOWLEDGE));
            }
            if !seen.insert(raw.clone()) {
                continue;
            }
            if seen.len() > 1000 {
                return Ok(Some(KNOWLEDGE));
            }
            let Source::KnowledgeDocument(doc) = source else {
                leaves.push(source);
                continue;
            };
            if doc.workspace_id != self.workspace || doc.access_epoch <= 0 {
                return Ok(Some(KNOWLEDGE));
            }
            let Some(row) = self.current_revision(w, &doc, &raw).await? else {
                return Ok(Some(KNOWLEDGE));
            };
            if top_level && row.try_get::<_, bool>(0)? {
                return Ok(Some(REMOVED));
            }
            let Some(Value::Array(children)) = row.try_get::<_, Option<Value>>(1)? else {
                if !row.try_get::<_, bool>(2)? {
                    return Ok(Some(KNOWLEDGE));
                }
                let reason =
                    self.checks
                        .queue_renewal(self.workspace, &self.actor, doc.document_id);
                if reason == KNOWLEDGE {
                    return Ok(Some(KNOWLEDGE));
                }
                lapsed = Some(reason);
                continue;
            };
            self.load(w, children.iter()).await?;
            total += children.len();
            if total > 10000 {
                return Ok(Some(KNOWLEDGE));
            }
            active.insert(doc.document_id);
            stack.push(Visit::Leave(doc.document_id));
            stack.extend(children.into_iter().rev().map(Visit::Enter));
        }
        let mut denied = false;
        for source in leaves {
            denied |= self.source(w, source, Context::Dependency).await?.is_some();
        }
        Ok(if denied { Some(KNOWLEDGE) } else { lapsed })
    }

    async fn current_revision(
        &self,
        w: &WorkspaceTx<'_>,
        doc: &Citation,
        raw: &Value,
    ) -> Result<Option<tokio_postgres::Row>, EntryError> {
        w.tx.query_opt(
            &format!(
                "SELECT (s.provider IN ('note','file') AND s.owner_membership_id=$3 AND
                   (d.tombstoned_at IS NOT NULL OR d.observed_revision_id<>$4)) IS TRUE,
                 CASE WHEN s.provider<>'conversation' THEN {}($3,$5,$6)
                 WHEN d.tombstoned_at IS NULL AND d.observed_revision_id=$4
                   AND d.lexical_publication_id=$7 AND s.access_epoch=$8 THEN (
                   SELECT kr.sources FROM {} kr
                   JOIN {} p ON p.document_id=kr.document_id AND p.revision_id=kr.id
                   JOIN {} r ON r.revision_id=kr.id
                   JOIN {} c ON c.id=r.conversation_id AND c.id::text=d.native_id
                   JOIN {} reader ON reader.source_id=d.source_id AND reader.conversation_id=c.id
                   JOIN {} m ON m.id=r.coverage_message_id AND m.conversation_id=c.id
                   WHERE kr.id=$4 AND kr.document_id=d.id AND p.id=$7
                     AND reader.membership_id=$3 AND reader.user_id=$5
                     AND c.is_closed AND c.activity_generation=r.generation AND c.deleted_at IS NULL
                     AND NOT EXISTS(SELECT FROM {} t WHERE t.conversation_id=c.id
                       AND t.status IN ('queued','processing','waiting','reconciling'))
                     AND (kr.original->>'kind'<>'file' OR EXISTS(
                       SELECT FROM {} f WHERE f.id::text=kr.original->>'fileId'
                         AND f.sha256=kr.original->>'sha256' AND f.size::text=kr.original->>'bytes'
                         AND {}($3,$5,f.id)))
                 ) END,
                 (d.tombstoned_at IS NULL AND d.observed_revision_id=$4 AND d.lexical_publication_id=$7
                   AND s.access_epoch=$8 AND s.state NOT IN ('removed','disconnected')
                   AND EXISTS(SELECT FROM {} a WHERE a.document_id=d.id AND a.membership_id=$3
                     AND a.access_epoch=s.access_epoch AND a.expires_at<=clock_timestamp())) IS TRUE
                 FROM {} d JOIN {} s ON s.id=d.source_id WHERE d.id=$1 AND s.id=$2",
                w.table("tf_table_knowledge_sources"),
                w.table("tf_knowledge_revisions"),
                w.table("tf_knowledge_publications"),
                w.table("tf_knowledge_conversation_revisions"),
                w.table("tf_conversations"),
                w.table("tf_knowledge_conversation_readers"),
                w.table("tf_conversation_messages"),
                w.table("tf_conversation_turns"),
                w.table("tf_files"),
                w.table("tf_table_file_allowed"),
                w.table("tf_knowledge_access_proofs"),
                w.table("tf_knowledge_documents"),
                w.table("tf_knowledge_sources")
            ),
            &[
                &doc.document_id,
                &doc.source_id,
                &self.actor.membership_id,
                &doc.revision_id,
                &self.actor.user_id,
                raw,
                &doc.publication_id,
                &doc.access_epoch,
            ],
        )
        .await
        .map_err(|e| operation_error(w.version, e))
    }

    async fn source(
        &mut self,
        w: &WorkspaceTx<'_>,
        source: Source,
        context: Context,
    ) -> Result<Option<&'static str>, EntryError> {
        let member = self.actor.membership_id;
        let project = (self.project || context == Context::Result) && !context.nested();
        let keeps_old_versions = self.keeps_old_versions(context);
        let mut denial = HIDDEN;
        let ok = match source {
            Source::KnowledgeDocument(_) => false,
            Source::Atlassian {
                account_id,
                source_id,
                membership_id,
                generation,
                grants_version,
                binding,
            } => {
                denial = MCP;
                !project && membership_id == member &&
                    w.tx.query_opt(&format!(
                        "SELECT FROM {} s JOIN {} a ON a.id=s.account_id
                         WHERE s.id=$1 AND a.id=$2 AND s.membership_id=$3 AND s.enabled
                           AND (($7 AND a.state IN ('active','refreshing')) OR (a.state='active' AND a.generation=$4
                             AND a.grants_version=$5 AND a.expires_at>clock_timestamp()))
                           AND s.binding=(CASE WHEN pg_input_is_valid($6::text,'jsonb') THEN $6::text END)::jsonb
                           AND ((a.ownership='personal' AND a.owner_membership_id=$3)
                             OR (a.ownership='business' AND (
                               EXISTS(SELECT FROM {} WHERE account_id=a.id AND membership_id=$3)
                               OR EXISTS(SELECT FROM {} g JOIN {} m ON m.team_id=g.team_id
                                 WHERE g.account_id=a.id AND m.membership_id=$3))))",
                        w.table("tf_atlassian_sources"),w.table("tf_atlassian_accounts"),
                        w.table("tf_atlassian_account_member_grants"),w.table("tf_atlassian_account_team_grants"),
                        w.table("tf_member_teams")),
                        &[&source_id,&account_id,&member,&generation,&grants_version,&binding,&keeps_old_versions]).await?.is_some()
            }
            Source::PublicWeb { url } => url.len() <= 2048 && url::Url::parse(&url).is_ok(),
            Source::PersonalMemory { membership_id } => {
                !context.nested() && !project && membership_id == member
            }
            Source::PrivateConversation {
                conversation_id,
                snapshot,
            } => {
                if context.nested() {
                    snapshot != Some(false) && self.owned_chat(w, conversation_id, false).await?
                } else {
                    conversation_id == self.chat
                        && snapshot != Some(false)
                        && (!self.project
                            || snapshot.is_none()
                            || self.owned_chat(w, conversation_id, false).await?)
                }
            }
            Source::GoogleIntegration {
                integration_id,
                membership_id,
                account_id,
                generation,
                required_scopes,
                ..
            } => {
                denial = GOOGLE;
                membership_id == member
                    && self
                        .google(w, integration_id, &account_id, generation, &required_scopes)
                        .await?
                    && !project
            }
            Source::GoogleFile {
                integration_id,
                membership_id,
                account_id,
                generation,
                file_id,
                conversation_id,
                read,
            } => {
                denial = GOOGLE;
                membership_id==member && !project && read.valid(true) && (1..=512).contains(&account_id.len())
                && (1..=256).contains(&file_id.len()) && file_id.bytes().all(|c|c.is_ascii_alphanumeric() || b"_-".contains(&c))
                && self.google(w,integration_id,&account_id,generation,&["https://www.googleapis.com/auth/drive".into()]).await?
                && (w.tx.query_opt(&format!("SELECT 1 FROM {} p JOIN {} m ON m.id=p.message_id AND m.conversation_id=p.conversation_id
                    JOIN {} c ON c.id=p.conversation_id WHERE c.project_id IS NULL AND c.id=$1 AND m.membership_id=$2
                    AND m.author_kind='human' AND p.kind='google-file' AND p.google_file @> $3 LIMIT 1",
                    w.table("tf_conversation_parts"),w.table("tf_conversation_messages"),w.table("tf_conversations")),
                    &[&conversation_id,&member,&serde_json::json!({"fileId":file_id,"integrationId":integration_id,"generation":generation,"accountId":account_id})]).await?.is_some()
                    || allowed(
                        chat_erased(w.tx, w.schema, conversation_id, member, true)
                            .await
                            .and_then(|ok| ok.then_some(()).ok_or(AccessError::Denied)),
                        w.version,
                    )?)
            }
            Source::GithubPersonal {
                membership_id,
                account_id,
                generation,
                selection_version,
                origin,
                conversation_id,
                task_id,
                task_generation,
                batch_id,
                proof,
            } => {
                let origin = match (origin.as_deref(), conversation_id, task_id, task_generation) {
                    (None | Some("chat"), Some(conversation_id), None, None) => {
                        Origin::Chat { conversation_id }
                    }
                    (Some("task"), None, Some(task_id), Some(generation)) => Origin::Task {
                        task_id,
                        generation,
                    },
                    _ => return Ok(Some(REVOKED)),
                };
                if membership_id != member {
                    return Ok(Some(REVOKED));
                }
                let binding = match (proof, batch_id) {
                    (Some(proof), None) if proof.supported() => {
                        Binding::Personal { account_id, proof }
                    }
                    (Some(proof), None)
                        if proof.operation.valid()
                            && proof.access_targets.is_none()
                            && proof.download.is_none()
                            && proof.project_identity.is_none()
                            && proof.project_list.is_none()
                            && matches!(
                                proof.operation,
                                Read::Project { .. }
                                    | Read::DiscussionSearch { .. }
                                    | Read::ProjectFields { .. }
                                    | Read::ProjectList { .. }
                                    | Read::ProjectItems { .. }
                                    | Read::ProjectItem { .. }
                                    | Read::ProjectItemField { .. }
                            ) =>
                    {
                        self.checks.unavailable.get_or_insert("unsupported-source");
                        return Ok(Some(HIDDEN));
                    }
                    (None, Some(batch_id)) if matches!(origin, Origin::Task { .. }) => {
                        Binding::Batch {
                            account_id,
                            batch_id,
                            targets: Vec::new(),
                        }
                    }
                    _ => return Ok(Some(REVOKED)),
                };
                return self
                    .github(w, origin, generation, selection_version, binding)
                    .await;
            }
            Source::Integration {
                integration_id,
                source_id,
            } => {
                self.integration(
                    w,
                    integration_id,
                    source_id,
                    None,
                    &["github.issue.read".into()],
                )
                .await?
            }
            Source::Github {
                integration_id,
                source_id,
                generation,
                grants_version,
                investigation,
                required_permissions,
                read_proof,
            } => {
                let versions = (!keeps_old_versions).then_some((generation, grants_version));
                if let Some(inv) = investigation {
                    if context == Context::Result {
                        return Ok(Some(REVOKED));
                    }
                    let (Some(permissions), Some(proof)) = (required_permissions, read_proof)
                    else {
                        return Ok(Some(REVOKED));
                    };
                    if inv.membership_id != member
                        || permissions != proof.operation.permissions()
                        || !proof
                            .operation
                            .supports(proof.access_targets.as_deref(), true)
                    {
                        return Ok(Some(REVOKED));
                    }
                    return self
                        .github(
                            w,
                            inv.origin,
                            generation,
                            inv.selection_version,
                            Binding::Team {
                                integration_id,
                                source_id,
                                grants_version,
                                permissions,
                                proof,
                            },
                        )
                        .await;
                }
                required_permissions.is_none()
                    && read_proof.is_none()
                    && self
                        .integration(
                            w,
                            integration_id,
                            source_id,
                            versions,
                            &["github.issue.read".into()],
                        )
                        .await?
            }
            Source::Local(local) => {
                if matches!(local, Local::McpIntegration { .. }) {
                    denial = MCP;
                }
                self.local(w, local, project, context).await?
            }
        };
        Ok((!ok).then_some(denial))
    }

    async fn google(
        &self,
        w: &WorkspaceTx<'_>,
        id: Uuid,
        account: &str,
        generation: i32,
        required: &[String],
    ) -> Result<bool, EntryError> {
        Ok(generation>0 && w.tx.query_opt(&format!("SELECT 1 FROM {} i WHERE i.id=$1 AND i.account_id=$2 AND i.generation=$3
            AND i.status='connected' AND i.scopes @> $4::text[] AND ((i.ownership='personal' AND i.membership_id=$5 AND i.user_id=$6)
            OR (i.ownership='shared' AND EXISTS(SELECT FROM {} g WHERE g.integration_id=i.id AND
              (g.grantee='workspace' OR g.membership_id=$5 OR EXISTS(SELECT FROM {} mt WHERE mt.team_id=g.team_id AND mt.membership_id=$5)))))",
            w.table("tf_google_integrations"),w.table("tf_google_grants"),w.table("tf_member_teams")),
            &[&id,&account,&generation,&required,&self.actor.membership_id,&self.actor.user_id]).await?.is_some())
    }

    async fn owned_chat(
        &self,
        w: &WorkspaceTx<'_>,
        id: Uuid,
        ordinary: bool,
    ) -> Result<bool, EntryError> {
        Ok(w.tx.query_opt(&format!("SELECT 1 FROM {} c WHERE c.id=$1 AND c.kind='private' AND c.deleted_at IS NULL
            AND c.owner_user_id=$2 AND c.owner_membership_id=$3 AND (c.project_id IS NULL OR EXISTS(
              SELECT FROM {} p JOIN {} m ON m.project_id=p.id WHERE p.id=c.project_id AND p.archived_at IS NULL AND m.membership_id=$3 AND m.removed_at IS NULL))
            AND (NOT $4 OR (NOT EXISTS(SELECT FROM {} WHERE conversation_id=$1) AND NOT EXISTS(SELECT FROM {} WHERE conversation_id=$1)))",
            w.table("tf_conversations"),w.table("tf_projects"),w.table("tf_project_members"),w.table("tf_slack_dm_roots"),w.table("tf_slack_default_turns")),
            &[&id,&self.actor.user_id,&self.actor.membership_id,&ordinary]).await?.is_some())
    }

    async fn integration(
        &self,
        w: &WorkspaceTx<'_>,
        id: Uuid,
        source: Uuid,
        versions: Option<(i32, i32)>,
        permissions: &[String],
    ) -> Result<bool, EntryError> {
        Ok(w.tx.query_opt(&format!("SELECT 1 FROM {} i JOIN {} s ON s.integration_id=i.id WHERE i.id=$1 AND s.id=$2
            AND i.enabled AND i.deleted_at IS NULL AND ($3::integer IS NULL OR (i.generation=$3 AND i.grants_version=$4))
            AND NOT EXISTS(SELECT FROM unnest(ARRAY['read','use']) p WHERE NOT EXISTS(
                SELECT FROM {} g WHERE g.integration_id=i.id AND g.membership_id=$5 AND g.permission=p
                UNION ALL SELECT FROM {} g JOIN {teams} mt ON mt.team_id=g.team_id WHERE g.integration_id=i.id AND mt.membership_id=$5 AND g.permission=p))
            AND NOT EXISTS(SELECT FROM unnest($6::text[]) p WHERE NOT EXISTS(
                SELECT FROM {} g WHERE g.source_id=s.id AND g.membership_id=$5 AND g.permission=p
                UNION ALL SELECT FROM {} g JOIN {teams} mt ON mt.team_id=g.team_id WHERE g.source_id=s.id AND mt.membership_id=$5 AND g.permission=p))",
            w.table("tf_integrations"),w.table("tf_integration_sources"),w.table("tf_integration_person_grants"),
            w.table("tf_integration_grants"),w.table("tf_integration_source_person_grants"),w.table("tf_integration_source_grants"),teams=w.table("tf_member_teams")),
            &[&id,&source,&versions.map(|v|v.0),&versions.map(|v|v.1),&self.actor.membership_id,&permissions]).await?.is_some())
    }

    async fn github(
        &mut self,
        w: &WorkspaceTx<'_>,
        origin: Origin,
        generation: i32,
        selection_version: i32,
        mut binding: Binding,
    ) -> Result<Option<&'static str>, EntryError> {
        let denied = Some(REVOKED);
        if let Binding::Batch {
            account_id,
            batch_id,
            targets,
        } = &mut binding
        {
            let Some(batch) = self
                .issue_batch(
                    w,
                    &origin,
                    *batch_id,
                    *account_id,
                    generation,
                    selection_version,
                )
                .await?
            else {
                return Ok(denied);
            };
            *targets = batch.targets;
        }
        let Some(revision) = self
            .github_selection(w, &origin, generation, selection_version, &binding)
            .await?
        else {
            return Ok(denied);
        };
        let result = self.checks.decision(GitHubCheck {
            workspace: self.workspace,
            user: self.actor.user_id.clone(),
            membership: self.actor.membership_id,
            origin,
            generation,
            selection_version,
            revision,
            binding,
        });
        Ok(match result {
            Decision::Granted => None,
            Decision::Changed => Some(CHANGED),
            _ => denied,
        })
    }

    async fn github_selection(
        &self,
        w: &WorkspaceTx<'_>,
        origin: &Origin,
        generation: i32,
        selection_version: i32,
        binding: &Binding,
    ) -> Result<Option<String>, EntryError> {
        let membership = self.actor.membership_id;
        if selection_version <= 0 || generation <= 0 {
            return Ok(None);
        }
        let (selection, column, id, chat) = match *origin {
            Origin::Chat { conversation_id } => {
                if !self.owned_chat(w, conversation_id, true).await? {
                    return Ok(None);
                }
                (
                    w.table("tf_github_chat_selection"),
                    "conversation_id",
                    conversation_id,
                    true,
                )
            }
            Origin::Task {
                task_id,
                generation,
            } => {
                if w.tx.query_opt(&format!("SELECT FROM {} WHERE id=$1 AND owner_user_id=$2 AND owner_membership_id=$3 AND generation >= $4::bigint",
                    w.table("tf_agent_tasks")), &[&task_id,&self.actor.user_id,&membership,&i64::from(generation)]).await?.is_none(){return Ok(None)}
                (
                    w.table("tf_github_task_selection"),
                    "task_id",
                    task_id,
                    false,
                )
            }
        };
        let selected=match binding {
            Binding::Personal{account_id,..}|Binding::Batch{account_id,..}=>w.tx.query_opt(&format!("SELECT concat_ws(':',s.xmin,a.xmin) FROM {selection} s JOIN {} a ON a.id=s.account_id
                WHERE s.{column}=$1 AND s.version=$2 AND a.id=$3 AND a.generation=$4 AND s.account_generation=a.generation
                AND a.owner_membership_id=$5 AND a.state='active' AND a.credential IS NOT NULL AND (NOT $6 OR a.use_for_chat)
                AND (a.expires_at IS NULL OR a.expires_at>clock_timestamp())",w.table("tf_github_accounts")),
                &[&id,&selection_version,account_id,&generation,&membership,&chat]).await?,
            Binding::Team{integration_id,source_id,grants_version,permissions,proof}=>{
                if *grants_version<=0 || permissions.as_slice()!=proof.operation.permissions() ||
                    !self.integration(w,*integration_id,*source_id,Some((generation,*grants_version)),permissions).await? {return Ok(None)}
                w.tx.query_opt(&format!("SELECT concat_ws(':',s.xmin,i.xmin,r.xmin) FROM {selection} s
                    JOIN {} i ON i.id=s.integration_id JOIN {} r ON r.integration_id=i.id
                    WHERE s.{column}=$1 AND s.version=$2 AND i.id=$3 AND s.integration_generation=$4
                    AND s.investigation AND s.account_id IS NULL AND r.id=$5 AND i.credential IS NOT NULL",w.table("tf_integrations"),w.table("tf_integration_sources")),
                    &[&id,&selection_version,integration_id,&generation,source_id]).await?
            },
        };
        let Some(row) = selected else { return Ok(None) };
        let mut revision: String = row.try_get(0)?;
        if let Binding::Batch {
            account_id,
            batch_id,
            targets,
        } = binding
        {
            let Some(batch) = self
                .issue_batch(
                    w,
                    origin,
                    *batch_id,
                    *account_id,
                    generation,
                    selection_version,
                )
                .await?
            else {
                return Ok(None);
            };
            if *targets != batch.targets {
                return Ok(None);
            }
            revision.push(':');
            revision.push_str(&batch.digest);
        }
        Ok(Some(revision))
    }

    async fn local(
        &mut self,
        w: &WorkspaceTx<'_>,
        local: Local,
        project: bool,
        context: Context,
    ) -> Result<bool, EntryError> {
        let project_allowed = matches!(
            local,
            Local::Table { .. }
                | Local::TableRows { .. }
                | Local::TableSchema { .. }
                | Local::TulipfarmFile { .. }
                | Local::LibraryFile { .. }
                | Local::Project { .. }
                | Local::WorkspaceSkill { .. }
                | Local::AgentDefinition { .. }
                | Local::CreationTeam { .. }
                | Local::WorkflowDefinition { .. }
                | Local::WorkflowProvider { .. }
        );
        if project && !project_allowed {
            return Ok(false);
        }
        let keeps_old_versions = self.keeps_old_versions(context);
        match local {
            Local::AgentDefinition { agent_id, revision } => {
                let source =
                    json!({"kind": "agent-definition", "agentId": agent_id, "revision": revision});
                self.load(w, std::iter::once(&source)).await?;
                return Ok(self.agents.get(&(agent_id, revision)) == Some(&true));
            }
            Local::WorkspaceSkill { skill_id, revision } => {
                let source =
                    json!({"kind": "workspace-skill", "skillId": skill_id, "revision": revision});
                self.load(w, std::iter::once(&source)).await?;
                let Some(Some(skill)) = self.skills.get(&(skill_id, revision)) else {
                    return Ok(false);
                };
                return Ok(if keeps_old_versions {
                    !skill.deleted
                } else {
                    skill.usable
                });
            }
            Local::Table { table_id }
            | Local::TableRows { table_id, .. }
            | Local::TableSchema { table_id, .. } => {
                let source = serde_json::json!({"kind": "table", "tableId": table_id});
                self.load_tables(w, std::iter::once(&source)).await?;
                let Some(Some(table)) = self.tables.get(&table_id) else {
                    return Ok(false);
                };
                let current = keeps_old_versions
                    || match &local {
                        Local::TableRows { revision, .. } => {
                            table.applied_revision.as_ref() == Some(revision)
                        }
                        Local::TableSchema { revision, .. } => table.target_revision == *revision,
                        _ => true,
                    };
                let read = table.permissions.contains(&TablePermission::RowRead);
                let manage = !project
                    && matches!(local, Local::TableSchema { .. })
                    && table.permissions.contains(&TablePermission::SchemaManage);
                return Ok(current && (read || manage));
            }
            Local::McpIntegration {
                integration_id,
                authorization_epoch,
                catalog,
            } => {
                if authorization_epoch <= 0 || catalog == Some(false) {
                    return Ok(false);
                }
                let m = self.actor.membership_id;
                return Ok(w.tx.query_opt(&format!("SELECT 1 FROM {} c WHERE c.id=$1 AND c.authorization_epoch=$2 AND c.lifecycle='active' AND c.credential IS NOT NULL
                    AND ((c.ownership='personal' AND c.owner_membership_id=$3) OR (c.ownership='shared' AND (c.shared_with_workspace
                    OR EXISTS(SELECT FROM {} WHERE integration_id=c.id AND membership_id=$3)
                    OR EXISTS(SELECT FROM {} g JOIN {} t ON t.team_id=g.team_id WHERE g.integration_id=c.id AND t.membership_id=$3))))",
                    w.table("tf_mcp_integrations"),w.table("tf_mcp_member_grants"),w.table("tf_mcp_team_grants"),w.table("tf_member_teams")),
                    &[&integration_id,&authorization_epoch,&m]).await?.is_some());
            }
            Local::CreationTeam { ref authority, .. }
                if !matches!(authority.as_str(), "agent" | "table") =>
            {
                return Ok(false);
            }
            Local::CreationTeam { .. }
                if project && matches!(context, Context::Reply | Context::Result) =>
            {
                return Ok(true);
            }
            Local::WorkflowProvider { generation, .. } if generation <= 0 => return Ok(false),
            Local::TulipfarmFile { ref read, .. }
            | Local::LibraryFile {
                read: Some(ref read),
                ..
            } if !read.valid(false) => return Ok(false),
            _ => {}
        }
        allowed(
            require_table_sources(
                w.tx,
                w.schema,
                self.workspace,
                &self.actor,
                &[serde_json::to_value(local).map_err(|_| EntryError::Internal)?],
            )
            .await,
            w.version,
        )
    }
}
