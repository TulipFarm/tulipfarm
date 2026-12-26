use super::{
    Binding, Context, EntryError, Origin, Policy, Read, Source, WorkspaceTx, digest, segment,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;
mod mutations;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Snapshot {
    id: Uuid,
    workspace_id: Uuid,
    membership_id: Uuid,
    #[serde(rename = "commandId")]
    _command: Uuid,
    account_id: Uuid,
    generation: i32,
    selection_version: i32,
    origin: Task,
    sources: Vec<Value>,
    actions: Vec<Value>,
    configuration_digest: String,
    #[serde(rename = "expiresAt")]
    _expires: chrono::DateTime<chrono::Utc>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Task {
    kind: String,
    task_id: Uuid,
    #[serde(rename = "callId")]
    _call: Uuid,
    generation: u32,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Action {
    #[serde(rename = "issue.close", alias = "issue.reopen")]
    State {
        owner: String,
        repo: String,
        issue_number: u32,
    },
    #[serde(rename = "issue.update")]
    Update {
        owner: String,
        repo: String,
        issue_number: u32,
        title: String,
        #[serde(rename = "body")]
        _body: String,
    },
    #[serde(rename = "issue.create")]
    Create {
        owner: String,
        repo: String,
        title: String,
        #[serde(rename = "body")]
        _body: String,
    },
    #[serde(rename = "issue.comment")]
    Comment {
        owner: String,
        repo: String,
        issue_number: u32,
        body: String,
    },
}

impl Action {
    fn target(self) -> Option<Read> {
        let target = match self {
            Self::State {
                owner,
                repo,
                issue_number,
            } if issue_number <= i32::MAX as u32 => Read::Issue {
                owner,
                repo,
                number: issue_number.into(),
            },
            Self::Update {
                owner,
                repo,
                issue_number,
                title,
                ..
            } if !title.is_empty() && issue_number <= i32::MAX as u32 => Read::Issue {
                owner,
                repo,
                number: issue_number.into(),
            },
            Self::Create {
                owner, repo, title, ..
            } if !title.is_empty() => Read::Repository { owner, repo },
            Self::Comment {
                owner,
                repo,
                issue_number,
                body,
            } if !body.is_empty() && issue_number <= i32::MAX as u32 => Read::Issue {
                owner,
                repo,
                number: issue_number.into(),
            },
            _ => return None,
        };
        let (Read::Repository { owner, repo } | Read::Issue { owner, repo, .. }) = &target else {
            return None;
        };
        (target.valid()
            && segment(repo)
            && owner.len() <= 39
            && !owner.starts_with('-')
            && owner
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-'))
        .then_some(target)
    }
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct WriteTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator: Option<(String, u64)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork: Option<(String, String, u64)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Value>,
    pub nodes: Option<(String, String)>,
    pub deleted: bool,
    pub read: Read,
    pub family: String,
    pub repository: Option<u64>,
    pub pull: Option<u64>,
}

pub(super) struct Batch {
    pub targets: Vec<WriteTarget>,
    pub digest: String,
    sources: Vec<Value>,
    receipts: Vec<(Value, Value)>,
    account: Uuid,
    generation: i32,
}

fn identity(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| (1..=9007199254740991).contains(n))
}
fn node(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        (1..=256).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_=-".contains(&b))
    })
}
fn path(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.chars().count() <= 512
            && !s.chars().any(|c| c < ' ' || c == '\x7f' || c == '\\')
            && s.split('/').count() <= 8
            && s.split('/')
                .all(|p| !matches!(p, "" | "." | "..") && !p.eq_ignore_ascii_case(".git"))
    })
}

fn write_target(a: &Value) -> Option<WriteTarget> {
    let kind = a["kind"].as_str()?;
    let family = kind.split_once('.')?.0.to_string();
    if family == "issue" {
        return Some(WriteTarget {
            creator: None,
            fork: None,
            content: None,
            nodes: None,
            deleted: false,
            read: serde_json::from_value::<Action>(a.clone()).ok()?.target()?,
            family,
            repository: None,
            pull: None,
        });
    }
    let owner = a["owner"].as_str()?.to_owned();
    if family == "project" {
        return mutations::project(a, kind, owner);
    }
    let repo = a["repo"].as_str()?.to_owned();
    if !mutations::login(&owner, 39) || !segment(&repo) {
        return None;
    }
    if kind == "repository.create" {
        if a.as_object()?.len() != 8
            || !matches!(a["ownerType"].as_str(), Some("user" | "organization"))
            || !a["description"].is_string()
            || !a["private"].is_boolean()
            || !a["autoInit"].is_boolean()
        {
            return None;
        }
        return Some(WriteTarget {
            creator: Some((a["ownerType"].as_str()?.into(), identity(&a["ownerId"])?)),
            fork: None,
            content: None,
            nodes: None,
            deleted: false,
            read: Read::Repository { owner, repo },
            family,
            repository: None,
            pull: None,
        });
    }
    let repository = Some(identity(&a["repositoryId"])?);
    let mut fork = None;
    let fields = match kind {
        _ if family == "discussion" => mutations::discussion(a, kind)?,
        "files.commit" | "file.create" | "file.update" => mutations::files(a, kind)?,
        "file.delete"
            if path(&a["path"])
                && sha(&a["headSha"])
                && sha(&a["blobSha"])
                && branch(&a["branch"])
                && a["message"].as_str().is_some_and(|s| !s.is_empty()) =>
        {
            5
        }
        "repository.settings"
            if a["description"].is_string()
                && a["private"].is_boolean()
                && a["hasIssues"].is_boolean()
                && a["hasWiki"].is_boolean()
                && branch(&a["defaultBranch"]) =>
        {
            5
        }
        "actions.rerun" | "actions.cancel"
            if identity(&a["workflowId"]).is_some()
                && identity(&a["runId"]).is_some()
                && identity(&a["runAttempt"]).is_some()
                && sha(&a["headSha"]) =>
        {
            if kind == "actions.rerun"
                && a["expectedStatus"] == "completed"
                && matches!(a["mode"].as_str(), Some("all" | "failed"))
            {
                6
            } else if kind == "actions.cancel"
                && matches!(
                    a["expectedStatus"].as_str(),
                    Some("queued" | "in_progress" | "requested" | "waiting" | "pending")
                )
            {
                5
            } else {
                return None;
            }
        }
        "repository.rename" if a["name"].as_str().is_some_and(segment) => 1,
        "repository.archive" if a["archived"].is_boolean() => 1,
        "repository.delete" => 0,
        "actions.artifact-delete" if identity(&a["artifactId"]).is_some() => 1,
        "release.asset-delete" if identity(&a["assetId"]).is_some() => 1,
        "release.delete"
            if identity(&a["releaseId"]).is_some()
                && a["assetIds"]
                    .as_array()?
                    .iter()
                    .all(|n| identity(n).is_some())
                && a.get("expectedUpdatedAt").is_some_and(|v| {
                    v.is_null()
                        || v.as_str()
                            .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
                }) =>
        {
            3
        }
        "pull.close" | "pull.reopen" => 2,
        "pull.review"
        | "pull.thread-reply"
        | "pull.thread-resolve"
        | "pull.thread-reopen"
        | "pull.request-reviewers" => mutations::review(a, kind)?,
        "pull.comment" if a["body"].as_str().is_some_and(|s| !s.is_empty()) => 3,
        "pull.update"
            if a["title"].as_str().is_some_and(|s| !s.is_empty())
                && a["body"].is_string()
                && branch(&a["base"]) =>
        {
            5
        }
        "pull.create" | "pull.create-fork"
            if a["title"].as_str().is_some_and(|s| !s.is_empty())
                && a["body"].is_string()
                && branch(&a["base"])
                && branch(&a["head"])
                && a["draft"].is_boolean() =>
        {
            if kind == "pull.create-fork" {
                let head = a["headOwner"].as_str()?;
                let name = a["headRepo"].as_str()?;
                if !mutations::login(head, 39) || !segment(name) || !sha(&a["headSha"]) {
                    return None;
                }
                fork = Some((head.into(), name.into(), identity(&a["headRepositoryId"])?));
                9
            } else {
                5
            }
        }
        "pull.merge"
            if sha(&a["headSha"])
                && branch(&a["base"])
                && matches!(
                    a["mergeMethod"].as_str(),
                    Some("merge" | "squash" | "rebase")
                )
                && a["commitTitle"].as_str().is_some_and(|s| !s.is_empty())
                && a["commitMessage"].is_string() =>
        {
            7
        }
        "branch.create" | "branch.delete" if branch(&a["branch"]) && sha(&a["headSha"]) => 2,
        _ => return None,
    };
    if a.as_object()?.len() != 4 + fields {
        return None;
    }
    let (read, pull) = if family == "pull" && kind != "pull.create" && fork.is_none() {
        let number = identity(&a["pullNumber"])?;
        if number > i32::MAX as u64 {
            return None;
        }
        (
            Read::Pull {
                owner,
                repo,
                number,
            },
            Some(identity(&a["pullRequestId"])?),
        )
    } else {
        (Read::Repository { owner, repo }, None)
    };
    Some(WriteTarget {
        creator: None,
        fork,
        content: None,
        nodes: if family == "discussion" {
            Some((
                a["ownerNodeId"].as_str()?.into(),
                a["repositoryNodeId"].as_str()?.into(),
            ))
        } else {
            None
        },
        deleted: false,
        read,
        pull,
        repository,
        family,
    })
}
fn sha(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 40
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    })
}
fn branch(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
            && !s.contains("..")
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b))
            && s.split('/').all(|p| {
                !p.is_empty() && !p.starts_with('.') && !p.ends_with('.') && !p.ends_with(".lock")
            })
    })
}

impl Batch {
    fn rewrite(&self, op: &mut Value, mut id: Option<u64>) -> bool {
        for (action, result) in &self.receipts {
            let Some(repository) = identity(&action["repositoryId"]) else {
                continue;
            };
            let (Some(owner), Some(repo)) = (op["owner"].as_str(), op["repo"].as_str()) else {
                continue;
            };
            if !action["owner"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(owner))
                || result["repositoryId"] != repository
                || !id.map_or_else(
                    || {
                        action["repo"]
                            .as_str()
                            .is_some_and(|s| s.eq_ignore_ascii_case(repo))
                    },
                    |n| n == repository,
                )
            {
                continue;
            }
            if action["kind"] == "repository.rename" {
                op["repo"] = action["name"].clone();
                id = Some(repository);
                continue;
            }
            if matches!(op["kind"].as_str(), Some("file.read" | "file.content"))
                && ((action["kind"] == "file.delete" && action["path"] == op["path"])
                    || (action["kind"] == "files.commit"
                        && action["files"].as_array().is_some_and(|files| {
                            files
                                .iter()
                                .any(|file| file["kind"] == "delete" && file["path"] == op["path"])
                        })))
                && result["headSha"] == action["headSha"]
                && result["branch"] == action["branch"]
                && sha(&result["commitSha"])
                && result["defaultBranch"].is_string()
                && (op["ref"] == action["branch"]
                    || op.get("ref").is_none() && result["defaultBranch"] == action["branch"])
                && result["files"].as_array().is_some_and(|files| {
                    files
                        .iter()
                        .all(|v| v["path"].is_string() && v["deleted"].is_boolean())
                        && files
                            .iter()
                            .any(|v| v["path"] == op["path"] && v["deleted"] == true)
                })
            {
                *op = serde_json::json!({"kind":"repository.read","owner":owner,"repo":repo});
                id = Some(repository);
                continue;
            }
            if result["deleted"] != true {
                continue;
            }
            let replace = match action["kind"].as_str() {
                Some("repository.delete") => return false,
                Some("actions.artifact-delete") => {
                    op["kind"] == "actions.artifact"
                        && op["id"] == action["artifactId"]
                        && result["artifactId"] == op["id"]
                }
                Some("release.asset-delete") => {
                    op["kind"] == "release.asset"
                        && op["id"] == action["assetId"]
                        && result["assetId"] == op["id"]
                }
                Some("release.delete") => {
                    op["kind"] == "release.asset"
                        && action["assetIds"]
                            .as_array()
                            .is_some_and(|ids| ids.contains(&op["id"]))
                        && result["releaseId"] == action["releaseId"]
                        && result["assetIds"]
                            .as_array()
                            .is_some_and(|ids| ids.iter().all(Value::is_number))
                }
                _ => false,
            };
            if replace {
                *op = serde_json::json!({"kind":"repository.read","owner":owner,"repo":repo});
                id = Some(repository)
            }
        }
        true
    }
    pub(super) fn receipt(&self, proof: &mut Value) -> bool {
        for (a, r) in &self.receipts {
            if r["deleted"] != true {
                continue;
            }
            if a["kind"] == "project.delete"
                && a["projectId"] == r["projectId"]
                && a["ownerNodeId"] == r["ownerNodeId"]
            {
                let mark = |id: &mut Value| {
                    if ["projectId", "projectNumber", "ownerType", "ownerNodeId"]
                        .iter()
                        .all(|k| id[*k] == a[*k])
                        && id["owner"]
                            .as_str()
                            .zip(a["owner"].as_str())
                            .is_some_and(|(x, y)| x.eq_ignore_ascii_case(y))
                    {
                        id["deleted"] = true.into()
                    }
                };
                if let Some(id) = proof.get_mut("projectIdentity") {
                    mark(id)
                }
                if let Some(projects) = proof
                    .get_mut("projectList")
                    .and_then(|v| v["projects"].as_array_mut())
                {
                    projects.iter_mut().for_each(mark)
                }
            }
            if (a["kind"] == "discussion.delete"
                && matches!(
                    proof["operation"]["kind"].as_str(),
                    Some("discussion.read" | "discussion.comments" | "discussion.replies")
                )
                || a["kind"] == "discussion.comment-delete"
                    && proof["operation"]["kind"] == "discussion.replies"
                    && proof["operation"]["commentId"] == a["commentId"]
                    && r["commentId"] == a["commentId"])
                && a["discussionNumber"] == proof["operation"]["number"]
                && ["owner", "repo"]
                    .iter()
                    .all(|k| proof["operation"][*k] == a[*k])
                && [
                    "discussionId",
                    "ownerNodeId",
                    "repositoryNodeId",
                    "repositoryId",
                ]
                .iter()
                .all(|k| a[*k] == r[*k] && a[*k] == proof["discussionIdentity"][*k])
            {
                proof["operation"] = serde_json::json!({"kind":"repository.read","owner":a["owner"],"repo":a["repo"]});
                proof["transport"] = "rest".into();
                return self.rewrite(&mut proof["operation"], identity(&a["repositoryId"]));
            }
        }
        if proof.get("download").is_some() {
            let mut target = proof["operation"].clone();
            if self.rewrite(&mut target, None)
                && target["kind"] == "repository.read"
                && let Some(obj) = proof.as_object_mut()
            {
                obj.remove("download");
                proof["operation"] = target;
            }
            return true;
        }
        if let Some(targets) = proof.get_mut("accessTargets").and_then(Value::as_array_mut) {
            targets.retain_mut(|op| self.rewrite(op, None))
        }
        self.rewrite(&mut proof["operation"], None)
    }
}

impl super::GitHubCheck {
    pub async fn receipt_binding(
        &self,
        store: &crate::Store,
    ) -> Result<Result<Option<Binding>, super::Decision>, EntryError> {
        let (
            Origin::Task {
                task_id,
                generation: task_generation,
            },
            Binding::Personal { account_id, proof },
        ) = (&self.origin, &self.binding)
        else {
            return Ok(Ok(Some(self.binding.clone())));
        };
        let account = *account_id;
        let task = *task_id;
        let source = serde_json::json!([{"kind":"github-personal","membershipId":self.membership,"accountId":account,"generation":self.generation,"selectionVersion":self.selection_version,"origin":"task","taskId":task,"taskGeneration":task_generation,"proof":proof}]);
        let request = self.clone();
        store.runtime.transaction_with_error(self.workspace,move|w|Box::pin(async move{
            let policy=Policy::new(request.workspace,request.user,request.membership,Uuid::nil(),false,super::Checks::default());
            let rows=w.tx.query(&format!("SELECT b.id FROM {} b WHERE task_id=$1 AND membership_id=$2 AND account_id=$3 AND snapshot->'sources' @> $4::jsonb ORDER BY created_at,id LIMIT 101",w.table("tf_github_batches")),&[&task,&request.membership,&account,&source]).await?;
            if rows.len()>100{return Ok(Err(super::Decision::Refused("too-many-sources")))}
            let mut current=Some(source[0]["proof"].clone());
            for row in rows{
                let Some(view)=policy.issue_batch(&w,&request.origin,row.try_get(0)?,account,request.generation,request.selection_version).await? else{return Ok(Err(super::Decision::Unavailable))};
                if !view.receipts.is_empty()&&let Some(p)=current.as_mut()&&!view.receipt(p){current=None}
            }
            Ok(current.map(|p|{
                let unsupported=super::Decision::Refused("unsupported-source");
                let proof:super::Proof=serde_json::from_value(p).map_err(|_|unsupported)?;
                if !proof.supported(){return Err(unsupported)}
                Ok(Binding::Personal{account_id:account,proof:Box::new(proof)})
            }).transpose())
        })).await
    }
}
impl Policy {
    pub(super) async fn dependencies(
        &mut self,
        w: &WorkspaceTx<'_>,
        batch: Batch,
    ) -> Result<bool, EntryError> {
        let mut seen = std::collections::HashSet::new();
        for item in &batch.sources {
            let parsed =
                serde_json::from_value(item.clone()).map_err(|_| EntryError::Unavailable)?;
            let (account_id, generation, proof) = match parsed {
                Source::GithubPersonal {
                    account_id,
                    generation,
                    proof,
                    ..
                } => (account_id, generation, proof),
                Source::Github { .. }
                | Source::Integration { .. }
                | Source::GoogleIntegration { .. } => {
                    if !seen.insert(item.clone()) {
                        continue;
                    }
                    let before = self.checks.pending.len();
                    let reason = self.source(w, parsed, Context::Dependency).await?;
                    if self.checks.unavailable.is_some() {
                        return Err(EntryError::Unavailable);
                    }
                    if reason.is_some() && before == self.checks.pending.len() {
                        return Ok(false);
                    }
                    continue;
                }
                _ => {
                    self.checks.unavailable.get_or_insert("unsupported-source");
                    return Err(EntryError::Unavailable);
                }
            };
            let mut source = item.clone();
            if let Some(proof) = proof {
                if !proof.supported() {
                    self.checks.unavailable.get_or_insert("unsupported-source");
                    return Err(EntryError::Internal);
                }
                if account_id == batch.account
                    && generation == batch.generation
                    && !batch.receipt(&mut source["proof"])
                {
                    let origin = match serde_json::from_value::<Source>(item.clone()) {
                        Ok(Source::GithubPersonal {
                            membership_id,
                            task_id: Some(task_id),
                            task_generation: Some(generation),
                            origin: Some(o),
                            batch_id: None,
                            conversation_id: None,
                            ..
                        }) if membership_id == self.actor.membership_id && o == "task" => {
                            Origin::Task {
                                task_id,
                                generation,
                            }
                        }
                        _ => return Err(EntryError::Internal),
                    };
                    let Some(version) = item["selectionVersion"]
                        .as_i64()
                        .and_then(|n| i32::try_from(n).ok())
                    else {
                        return Ok(false);
                    };
                    if self
                        .github_selection(
                            w,
                            &origin,
                            generation,
                            version,
                            &Binding::Personal { account_id, proof },
                        )
                        .await?
                        .is_none()
                    {
                        return Ok(false);
                    }
                    continue;
                }
            }
            if !seen.insert(source.clone()) {
                continue;
            }
            let parsed = serde_json::from_value(source).map_err(|_| EntryError::Internal)?;
            let before = self.checks.pending.len();
            let reason = self.source(w, parsed, Context::Dependency).await?;
            if self.checks.unavailable.is_some() {
                return Err(EntryError::Internal);
            }
            if reason.is_some() && before == self.checks.pending.len() {
                return Ok(false);
            }
        }
        Ok(true)
    }
    pub(super) async fn issue_batch(
        &self,
        w: &WorkspaceTx<'_>,
        origin: &Origin,
        batch: Uuid,
        account: Uuid,
        generation: i32,
        version: i32,
    ) -> Result<Option<Batch>, EntryError> {
        let Origin::Task {
            task_id,
            generation: task_generation,
        } = origin
        else {
            return Ok(None);
        };
        let Some(row)=w.tx.query_opt(&format!("SELECT snapshot,digest FROM {} WHERE id=$1 AND membership_id=$2 AND task_id=$3 AND account_id=$4",w.table("tf_github_batches")),&[&batch,&self.actor.membership_id,task_id,&account]).await? else{return Ok(None)};
        let raw: Value = row.try_get(0)?;
        let stored: String = row.try_get(1)?;
        if format!("{:x}", Sha256::digest(raw.to_string())) != stored {
            return Ok(None);
        }
        let Ok(snapshot) = serde_json::from_value::<Snapshot>(raw) else {
            return Ok(None);
        };
        if snapshot.id != batch
            || snapshot.workspace_id != self.workspace
            || snapshot.membership_id != self.actor.membership_id
            || snapshot.account_id != account
            || snapshot.generation != generation
            || snapshot.selection_version != version
            || snapshot.origin.kind != "task"
            || snapshot.origin.task_id != *task_id
            || snapshot.origin.generation != *task_generation
            || snapshot.sources.len() > 1000
            || !digest(&snapshot.configuration_digest)
            || snapshot.actions.is_empty()
        {
            return Ok(None);
        }
        let mut view = Batch {
            sources: snapshot.sources,
            digest: stored,
            targets: Vec::new(),
            receipts: Vec::new(),
            account,
            generation,
        };
        let rows=w.tx.query(&format!("SELECT ordinal,result FROM {} WHERE batch_id=$1 AND status='succeeded' ORDER BY ordinal",w.table("tf_github_action_receipts")),&[&batch]).await?;
        for row in rows {
            let ordinal: i32 = row.try_get(0)?;
            if let Some(a) = snapshot.actions.get(ordinal as usize) {
                let result: Value = row.try_get(1)?;
                view.digest.push_str(&format!(
                    ":{ordinal}:{:x}",
                    Sha256::digest(result.to_string())
                ));
                view.receipts.push((a.clone(), result));
            }
        }
        for (index, action) in snapshot.actions.iter().enumerate() {
            if action["kind"] == "repository.create"
                && snapshot.actions.iter().enumerate().any(|(i, other)| {
                    i != index
                        && ["owner", "repo"].iter().all(|key| {
                            action[*key]
                                .as_str()
                                .zip(other[*key].as_str())
                                .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
                        })
                })
            {
                return Ok(None);
            }
            let mut target = write_target(action).ok_or(EntryError::Unavailable)?;
            if target.family == "project" {
                target.deleted = view.receipts.iter().any(|(a, r)| {
                    a["kind"] == "project.delete"
                        && r["deleted"] == true
                        && ["projectId", "ownerNodeId"]
                            .iter()
                            .all(|k| action[*k] == a[*k] && a[*k] == r[*k])
                });
            }
            let mut op = serde_json::to_value(&target.read).map_err(|_| EntryError::Internal)?;
            if target.creator.is_some() || view.rewrite(&mut op, target.repository) {
                target.read = serde_json::from_value(op).map_err(|_| EntryError::Internal)?;
                if !target.read.valid() {
                    return Ok(None);
                }
                view.targets.push(target)
            }
        }
        Ok(Some(view))
    }
}
