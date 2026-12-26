use super::{Check, RateLimited, Revoked, Unavailable, Worker};
use reqwest::Url;
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};
use tulipfarm_workspaces::history_sources::{ProjectIdentity, Proof, Read};

fn owner_matches(value: &Value, owner: &str, kind: &str, id: &str) -> bool {
    value["id"] == id
        && value["login"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(owner))
        && value["__typename"]
            == if kind == "user" {
                "User"
            } else {
                "Organization"
            }
}

fn revision(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 40
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    })
}
fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty())
}
fn positive(v: &Value) -> bool {
    v.as_u64()
        .is_some_and(|n| (1..=9007199254740991).contains(&n))
}
fn page(v: &Value, max: usize, cursor: bool, valid: impl Fn(&Value) -> bool) -> bool {
    let info = &v["pageInfo"];
    info["hasNextPage"].is_boolean()
        && (!cursor
            || info.get("endCursor").is_some_and(|c| {
                if info["hasNextPage"] == true {
                    nonempty(c)
                } else {
                    c.is_null() || c.is_string()
                }
            }))
        && v["nodes"]
            .as_array()
            .is_some_and(|nodes| nodes.len() <= max && nodes.iter().all(valid))
}
fn comment(v: &Value) -> bool {
    v["body"].is_string()
        && v["viewerDidAuthor"].is_boolean()
        && v.get("commit")
            .is_some_and(|c| c.is_null() || revision(&c["oid"]))
}
fn review_comment(v: &Value) -> bool {
    comment(v)
        && nonempty(&v["id"])
        && v.get("author")
            .is_some_and(|a| a.is_null() || a["login"].is_string())
}
fn thread(v: &Value, shipping: bool) -> bool {
    v["path"].is_string()
        && v["isResolved"].is_boolean()
        && v["isOutdated"].is_boolean()
        && v.get("line")
            .is_some_and(|n| n.is_null() || if shipping { n.is_i64() } else { positive(n) })
        && if shipping {
            v["comments"]["nodes"]
                .as_array()
                .is_some_and(|a| a.len() <= 1 && a.iter().all(comment))
        } else {
            nonempty(&v["id"])
                && v["viewerCanResolve"].is_boolean()
                && v["viewerCanUnresolve"].is_boolean()
                && page(&v["comments"], 10, true, review_comment)
        }
}
fn actor(v: &Value) -> bool {
    v.get("author")
        .is_some_and(|a| a.is_null() || a.is_object() && a.get("id").is_none_or(nonempty))
}
fn shipping(p: &Value) -> bool {
    let commit = &p["commits"]["nodes"][0]["commit"];
    let merged = match p["merged"].as_bool() {
        Some(true) => {
            p["state"] == "MERGED"
                && p["mergedAt"].as_str().is_some_and(|s| {
                    s.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(s).is_ok()
                })
                && revision(&p["mergeCommit"]["oid"])
        }
        Some(false) => {
            matches!(p["state"].as_str(), Some("OPEN" | "CLOSED"))
                && p.get("mergedAt") == Some(&Value::Null)
                && p.get("mergeCommit") == Some(&Value::Null)
        }
        None => false,
    };
    merged
        && p["fullDatabaseId"].as_str().is_some_and(|s| {
            (1..=20).contains(&s.len())
                && !s.starts_with('0')
                && s.bytes().all(|b| b.is_ascii_digit())
        })
        && positive(&p["repository"]["databaseId"])
        && nonempty(&p["headRefName"])
        && nonempty(&p["baseRefName"])
        && p["isDraft"].is_boolean()
        && matches!(
            p["mergeable"].as_str(),
            Some("MERGEABLE" | "CONFLICTING" | "UNKNOWN")
        )
        && matches!(
            p["mergeStateStatus"].as_str(),
            Some(
                "DIRTY"
                    | "UNKNOWN"
                    | "BLOCKED"
                    | "BEHIND"
                    | "UNSTABLE"
                    | "HAS_HOOKS"
                    | "CLEAN"
                    | "DRAFT"
            )
        )
        && p.get("reviewDecision").is_some_and(|d| {
            d.is_null()
                || matches!(
                    d.as_str(),
                    Some("APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED")
                )
        })
        && actor(p)
        && p.get("reviewThreads")
            .is_none_or(|v| page(v, 30, false, |t| thread(t, true)))
        && p.get("latestOpinionatedReviews").is_some_and(|v| {
            v.is_null()
                || page(v, 50, false, |r| {
                    actor(r)
                        && r.get("body").is_none_or(|b| b.is_null() || b.is_string())
                        && matches!(
                            r["state"].as_str(),
                            Some(
                                "APPROVED"
                                    | "CHANGES_REQUESTED"
                                    | "COMMENTED"
                                    | "DISMISSED"
                                    | "PENDING"
                            )
                        )
                        && r.get("commit")
                            .is_some_and(|c| c.is_null() || revision(&c["oid"]))
                })
        })
        && p["commits"]["nodes"]
            .as_array()
            .is_some_and(|a| a.len() == 1)
        && commit["oid"] == p["headRefOid"]
        && commit.get("statusCheckRollup").is_some_and(|r| {
            r.is_null()
                || matches!(
                    r["state"].as_str(),
                    Some("ERROR" | "EXPECTED" | "FAILURE" | "PENDING" | "SUCCESS")
                ) && r.get("contexts").is_none_or(|c| {
                    c["nodes"]
                        .as_array()
                        .is_some_and(|nodes| nodes.len() <= 100 && nodes.iter().all(check_run))
                })
        })
}
fn check_run(n: &Value) -> bool {
    n.is_object()
        && ["conclusion", "detailsUrl"]
            .iter()
            .all(|k| n.get(*k).is_none_or(|s| s.is_null() || s.is_string()))
        && n.get("checkSuite").is_none_or(|s| {
            s.is_null()
                || revision(&s["commit"]["oid"])
                    && s.get("app").is_some_and(|a| {
                        a.is_null() || a.get("slug").is_some_and(|v| v.is_null() || v.is_string())
                    })
        })
}
fn target_confirmed(original: &Read, op: &Read, target: &Value) -> bool {
    let named = |value: &Value, owner: &str, repo: &str| {
        value["nameWithOwner"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(&format!("{owner}/{repo}")))
    };
    let item = &target["item"];
    match op {
        Read::Repository { owner, repo } => named(target, owner, repo),
        Read::File { owner, repo, .. } => named(target, owner, repo) && item.is_object(),
        Read::Issue {
            owner,
            repo,
            number,
        }
        | Read::Pull {
            owner,
            repo,
            number,
        } => {
            named(target, owner, repo)
                && item["number"] == *number
                && named(&item["repository"], owner, repo)
                && (matches!(op, Read::Pull { .. })
                    || !matches!(original, Read::PullSearch { .. })
                    || item["__typename"] == "PullRequest")
        }
        _ => false,
    }
}
fn rate_limited(response: &Value) -> bool {
    response["errors"]
        .as_array()
        .is_some_and(|errors| errors.iter().any(|e| e["type"] == "RATE_LIMITED"))
}

impl Worker {
    pub(super) async fn confirmed(
        &self,
        original: &Read,
        targets: &[(&Read, Url)],
        token: &str,
    ) -> HashSet<usize> {
        let mut declarations = Vec::new();
        let mut selections = Vec::new();
        let mut variables = serde_json::Map::new();
        for (index, (op, _)) in targets.iter().enumerate() {
            let (owner, repo, item) = match op {
                Read::Repository { owner, repo } => (owner, repo, None),
                Read::Issue {
                    owner,
                    repo,
                    number,
                } => (
                    owner,
                    repo,
                    Some((
                        "Int!",
                        json!(number),
                        format!(
                            "issueOrPullRequest(number:$value{index}){{__typename ... on Issue{{number repository{{nameWithOwner}}}} ... on PullRequest{{number repository{{nameWithOwner}}}}}}"
                        ),
                    )),
                ),
                Read::Pull {
                    owner,
                    repo,
                    number,
                } => (
                    owner,
                    repo,
                    Some((
                        "Int!",
                        json!(number),
                        format!(
                            "pullRequest(number:$value{index}){{number repository{{nameWithOwner}}}}"
                        ),
                    )),
                ),
                Read::File {
                    owner,
                    repo,
                    path,
                    reference,
                } => (
                    owner,
                    repo,
                    Some((
                        "String!",
                        json!(format!("{}:{path}", reference.as_deref().unwrap_or("HEAD"))),
                        format!("object(expression:$value{index}){{__typename}}"),
                    )),
                ),
                _ => continue,
            };
            declarations.push(format!("$owner{index}:String!,$repo{index}:String!"));
            variables.insert(format!("owner{index}"), json!(owner));
            variables.insert(format!("repo{index}"), json!(repo));
            let mut selection = "nameWithOwner".to_owned();
            if let Some((kind, value, select)) = item {
                declarations.push(format!("$value{index}:{kind}"));
                variables.insert(format!("value{index}"), value);
                selection.push_str(&format!(" item:{select}"));
            }
            selections.push(format!(
                "target{index}:repository(owner:$owner{index},name:$repo{index}){{{selection}}}"
            ));
        }
        if selections.len() < 2 {
            return HashSet::new();
        }
        let query = format!(
            "query({}){{{}}}",
            declarations.join(","),
            selections.join(" ")
        );
        let Ok(url) = self.provider.base.join("graphql") else {
            return HashSet::new();
        };
        let request = self
            .client
            .post(url)
            .timeout(Duration::from_secs(3))
            .json(&json!({"query":query,"variables":variables}));
        let Ok(response) = self.send(request, token).await else {
            return HashSet::new();
        };
        targets
            .iter()
            .enumerate()
            .filter(|(index, (op, _))| {
                target_confirmed(original, op, &response["data"][format!("target{index}")])
            })
            .map(|(index, _)| index)
            .collect()
    }
    pub(super) async fn discussion_list(&self, op: &Read, token: &str) -> Check<()> {
        let (owner, repo, per_page, after, field) = match op {
            Read::Discussions {
                owner,
                repo,
                per_page,
                after,
            } => (
                owner,
                repo,
                per_page,
                after,
                "discussions(first:$perPage,after:$after,orderBy:{field:UPDATED_AT,direction:DESC})",
            ),
            Read::DiscussionCategories {
                owner,
                repo,
                per_page,
                after,
            } => (
                owner,
                repo,
                per_page,
                after,
                "discussionCategories(first:$perPage,after:$after)",
            ),
            _ => return Err(Unavailable),
        };
        let query = format!(
            "query($owner:String!,$repo:String!,$perPage:Int!,$after:String){{target:repository(owner:$owner,name:$repo){{result:{field}{{nodes{{id}} pageInfo{{hasNextPage endCursor}}}}}}}}"
        );
        let data = self
            .graphql(
                &query,
                json!({"owner":owner,"repo":repo,"perPage":per_page,"after":after}),
                token,
            )
            .await?;
        if !page(
            &data["target"]["result"],
            usize::from(*per_page),
            true,
            Value::is_object,
        ) {
            return Err(Revoked);
        }
        Ok(())
    }
    pub(super) async fn discussion_page(&self, proof: &Proof, token: &str) -> Check<()> {
        let (parent, result, limit) = match &proof.operation {
            Read::DiscussionComments {
                owner,
                repo,
                number,
                per_page,
                after,
            } => {
                let data=self.graphql("query($owner:String!,$repo:String!,$number:Int!,$perPage:Int!,$after:String){target:repository(owner:$owner,name:$repo){discussion(number:$number){id repository{id databaseId owner{id}} result:comments(first:$perPage,after:$after){nodes{id} pageInfo{hasNextPage endCursor}}}}}",json!({"owner":owner,"repo":repo,"number":number,"perPage":per_page,"after":after}),token).await?;
                let mut parent = data["target"]["discussion"].clone();
                let result = parent.get_mut("result").ok_or(Revoked)?.take();
                (parent, result, per_page)
            }
            Read::DiscussionReplies {
                owner,
                repo,
                number,
                comment_id,
                per_page,
                after,
            } => {
                let data=self.graphql("query($commentId:ID!,$perPage:Int!,$after:String){target:node(id:$commentId){... on DiscussionComment{id discussion{id number repository{id databaseId name owner{id login}}} result:replies(first:$perPage,after:$after){nodes{id} pageInfo{hasNextPage endCursor}}}}}",json!({"commentId":comment_id,"perPage":per_page,"after":after}),token).await?;
                let t = &data["target"];
                let parent = &t["discussion"];
                let r = &parent["repository"];
                if t["id"] != *comment_id
                    || parent["number"] != *number
                    || !r["name"]
                        .as_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case(repo))
                    || !r["owner"]["login"]
                        .as_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case(owner))
                {
                    return Err(Revoked);
                }
                (parent.clone(), t["result"].clone(), per_page)
            }
            _ => return Err(Unavailable),
        };
        let r = &parent["repository"];
        if !page(&result, usize::from(*limit), true, Value::is_object)
            || proof.discussion_identity.as_ref().is_some_and(|id| {
                parent["id"] != id.discussion_id
                    || r["id"] != id.repository_node_id
                    || r["databaseId"] != id.repository_id
                    || r["owner"]["id"] != id.owner_node_id
            })
        {
            return Err(Revoked);
        }
        Ok(())
    }
    async fn write_graphql(&self, query: &str, variables: Value, token: &str) -> Check<Value> {
        let url = self
            .provider
            .base
            .join("graphql")
            .map_err(|_| Unavailable)?;
        let request = self
            .client
            .post(url)
            .json(&json!({"query":query,"variables":variables}));
        let (bytes, _) = self.provider_response(request, token, true).await?;
        let mut response: Value = serde_json::from_slice(&bytes).map_err(|_| Unavailable)?;
        if rate_limited(&response) {
            return Err(RateLimited);
        }
        if !response["data"].is_object()
            || response
                .get("errors")
                .is_some_and(|e| !e.as_array().is_some_and(Vec::is_empty))
        {
            return Err(Unavailable);
        }
        Ok(response["data"].take())
    }

    pub(super) async fn write_nodes(
        &self,
        target: &tulipfarm_workspaces::history_sources::WriteTarget,
        token: &str,
    ) -> Check<()> {
        let (owner_id, node_id) = target.nodes.as_ref().ok_or(Unavailable)?;
        match &target.read {
            Read::Project {
                owner, owner_type, ..
            }
            | Read::ProjectList {
                owner, owner_type, ..
            } => {
                if owner_type != "organization" {
                    return Err(Unavailable);
                }
                let data=self.write_graphql("query($id:ID!){node(id:$id){__typename ... on Organization{id login viewerCanAdminister}}}",json!({"id":owner_id}),token).await?;
                if !owner_matches(&data["node"], owner, owner_type, owner_id) {
                    return Err(Unavailable);
                }
                if target.deleted {
                    if data["node"]["viewerCanAdminister"] != true {
                        return Err(Unavailable);
                    }
                } else if let Read::Project { number, .. } = &target.read {
                    let data=self.write_graphql("query($id:ID!){node(id:$id){... on ProjectV2{id number owner{__typename ... on Organization{id login}}}}}",json!({"id":node_id}),token).await?;
                    if data["node"]["id"] != *node_id
                        || data["node"]["number"] != *number
                        || !owner_matches(&data["node"]["owner"], owner, owner_type, owner_id)
                    {
                        return Err(Unavailable);
                    }
                }
                if let Some(content) = &target.content {
                    let data=self.write_graphql("query($id:ID!){node(id:$id){__typename ... on Issue{id repository{id databaseId nameWithOwner owner{id login}}} ... on PullRequest{id repository{id databaseId nameWithOwner owner{id login}}}}}",json!({"id":content["id"]}),token).await?;
                    let node = &data["node"];
                    let actual = &node["repository"];
                    let expected = &content["repository"];
                    let login = expected["owner"].as_str().ok_or(Unavailable)?;
                    let name = expected["repo"].as_str().ok_or(Unavailable)?;
                    if node["__typename"] != content["type"]
                        || node["id"] != content["id"]
                        || actual["id"] != expected["id"]
                        || actual["databaseId"] != expected["databaseId"]
                        || actual["owner"]["id"] != expected["ownerId"]
                        || !actual["owner"]["login"]
                            .as_str()
                            .is_some_and(|s| s.eq_ignore_ascii_case(login))
                        || !actual["nameWithOwner"]
                            .as_str()
                            .is_some_and(|s| s.eq_ignore_ascii_case(&format!("{login}/{name}")))
                    {
                        return Err(Unavailable);
                    }
                }
            }
            Read::Repository { owner, repo } => {
                let data=self.write_graphql("query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){id databaseId nameWithOwner owner{id login}}}",json!({"owner":owner,"repo":repo}),token).await?;
                let r = &data["repository"];
                if r["id"] != *node_id
                    || r["databaseId"].as_u64() != target.repository
                    || r["owner"]["id"] != *owner_id
                    || !r["owner"]["login"]
                        .as_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case(owner))
                    || !r["nameWithOwner"]
                        .as_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case(&format!("{owner}/{repo}")))
                {
                    return Err(Unavailable);
                }
            }
            _ => return Err(Unavailable),
        }
        Ok(())
    }
    pub(super) async fn pull_graph(&self, op: &Read, token: &str) -> Check<()> {
        let (query,owner,repo,number)=match op{
            Read::Shipping{owner,repo,number,..}=>("query($owner:String!,$repo:String!,$number:Int!){target:repository(owner:$owner,name:$repo){nameWithOwner pullRequest(number:$number){
                fullDatabaseId repository{databaseId} number headRefOid headRefName baseRefName state merged mergedAt mergeCommit{oid}
                isDraft mergeable mergeStateStatus reviewDecision author{... on Node{id}}
                reviewThreads(first:30){nodes{path line isResolved isOutdated comments(last:1){nodes{body viewerDidAuthor commit{oid}}}} pageInfo{hasNextPage}}
                latestOpinionatedReviews(first:50){nodes{author{... on Node{id}} state commit{oid} body} pageInfo{hasNextPage}}
                commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){nodes{... on CheckRun{conclusion detailsUrl checkSuite{app{slug} commit{oid}}}}}}}}}
            }}}",owner,repo,number),
            Read::Threads{owner,repo,number,..}=>("query($owner:String!,$repo:String!,$number:Int!,$perPage:Int!,$after:String){target:repository(owner:$owner,name:$repo){nameWithOwner pullRequest(number:$number){number headRefOid reviewThreads(first:$perPage,after:$after){nodes{id path line isResolved isOutdated viewerCanResolve viewerCanUnresolve comments(first:10){nodes{id body viewerDidAuthor commit{oid} author{login}} pageInfo{hasNextPage endCursor}}} pageInfo{hasNextPage endCursor}}}}}",owner,repo,number),
            Read::ThreadComments{owner,repo,number,..}=>("query($threadId:ID!,$perPage:Int!,$after:String){target:node(id:$threadId){... on PullRequestReviewThread{id repository{nameWithOwner} pullRequest{number headRefOid} comments(first:$perPage,after:$after){nodes{id body viewerDidAuthor commit{oid} author{login}} pageInfo{hasNextPage endCursor}}}}}",owner,repo,number),
            _=>return Err(Unavailable)
        };
        let mut vars = serde_json::to_value(op).map_err(|_| Unavailable)?;
        vars.as_object_mut().ok_or(Unavailable)?.remove("kind");
        let data = self.graphql(query, vars, token).await?;
        let t = &data["target"];
        let p = &t["pullRequest"];
        let repository = if matches!(op, Read::ThreadComments { .. }) {
            &t["repository"]
        } else {
            t
        };
        if !repository["nameWithOwner"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(&format!("{owner}/{repo}")))
            || p["number"] != *number
            || !revision(&p["headRefOid"])
        {
            return Err(Revoked);
        }
        match op {
            Read::Shipping { head_sha, .. } if p["headRefOid"] != *head_sha => Err(Revoked),
            Read::Shipping { .. } if shipping(p) => Ok(()),
            Read::Threads { per_page, .. }
                if page(&p["reviewThreads"], usize::from(*per_page), true, |v| {
                    thread(v, false)
                }) =>
            {
                Ok(())
            }
            Read::ThreadComments {
                head_sha,
                thread_id,
                per_page,
                ..
            } if t["id"] == *thread_id
                && p["headRefOid"] == *head_sha
                && page(&t["comments"], usize::from(*per_page), true, review_comment) =>
            {
                Ok(())
            }
            _ => Err(Unavailable),
        }
    }
    pub(super) async fn graphql(&self, query: &str, variables: Value, token: &str) -> Check<Value> {
        let url = self
            .provider
            .base
            .join("graphql")
            .map_err(|_| Unavailable)?;
        let mut data = self
            .send(
                self.client
                    .post(url)
                    .json(&json!({"query":query,"variables":variables})),
                token,
            )
            .await?;
        if rate_limited(&data) {
            return Err(RateLimited);
        }
        if let Some(errors) = data.get("errors") {
            let errors = errors.as_array().ok_or(Unavailable)?;
            if !errors.is_empty() {
                return Err(Revoked);
            }
        }
        if !data["data"].is_object() {
            return Err(Revoked);
        }
        Ok(data["data"].take())
    }

    pub(super) async fn projects(&self, proof: &Proof, token: &str) -> Check<()> {
        if let Some(id) = &proof.project_identity {
            return self.project(id, token).await;
        }
        let list = proof.project_list.as_ref().ok_or(Revoked)?;
        let Read::ProjectList {
            owner,
            owner_type,
            after,
            query,
            ..
        } = &proof.operation
        else {
            return Err(Revoked);
        };
        let document = format!(
            "query($owner:String!,$after:String,$query:String){{target:{owner_type}(login:$owner){{id login __typename viewerCanCreateProjects result:projectsV2(first:1,after:$after,query:$query){{nodes{{id}} pageInfo{{hasNextPage endCursor}}}}}}}}"
        );
        let data = self
            .graphql(
                &document,
                json!({"owner":owner,"after":after,"query":query}),
                token,
            )
            .await?;
        let target = &data["target"];
        if !owner_matches(target, owner, owner_type, &list.owner_node_id) {
            return Err(Revoked);
        }
        let page = &target["result"]["pageInfo"];
        if !target["viewerCanCreateProjects"].is_boolean()
            || !target["result"]["nodes"]
                .as_array()
                .is_some_and(|nodes| nodes.len() <= 1 && nodes.iter().all(Value::is_object))
            || !page["hasNextPage"].is_boolean()
            || !page
                .get("endCursor")
                .is_some_and(|v| v.is_null() || v.is_string())
        {
            return Err(Unavailable);
        }
        for id in &list.projects {
            self.project(id, token).await?;
        }
        Ok(())
    }

    async fn project(&self, id: &ProjectIdentity, token: &str) -> Check<()> {
        for repository in &id.repositories {
            let (owner, repo) = repository.name_with_owner.split_once('/').ok_or(Revoked)?;
            let url = self.route(
                &Read::Repository {
                    owner: owner.into(),
                    repo: repo.into(),
                },
                None,
            )?;
            let current = self.get(url, token).await?;
            if current["id"] != repository.database_id
                || current["node_id"] != repository.id
                || current["owner"]["node_id"] != repository.owner.id
            {
                return Err(Revoked);
            }
        }
        if id.deleted == Some(true) {
            if id.owner_type != "organization" {
                return Err(Revoked);
            }
            let data=self.graphql("query($id:ID!){node(id:$id){... on Organization{id login __typename viewerCanAdminister}}}",json!({"id":id.owner_node_id}),token).await?;
            if !owner_matches(&data["node"], &id.owner, &id.owner_type, &id.owner_node_id)
                || data["node"]["viewerCanAdminister"] != true
            {
                return Err(Revoked);
            }
            return Ok(());
        }
        let query = format!(
            "query($owner:String!,$number:Int!){{target:{}(login:$owner){{result:projectV2(number:$number){{id number title owner{{__typename ... on User{{id login}} ... on Organization{{id login}}}}}}}}}}",
            id.owner_type
        );
        let data = self
            .graphql(
                &query,
                json!({"owner":id.owner,"number":id.project_number}),
                token,
            )
            .await?;
        let result = &data["target"]["result"];
        if result["id"] != id.project_id
            || result["number"] != id.project_number
            || !result["title"].is_string()
            || !owner_matches(
                &result["owner"],
                &id.owner,
                &id.owner_type,
                &id.owner_node_id,
            )
        {
            return Err(Revoked);
        }
        Ok(())
    }
}
