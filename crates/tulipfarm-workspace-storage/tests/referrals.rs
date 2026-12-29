#![forbid(unsafe_code)]

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use deadpool_postgres::Pool;
use tokio_postgres::{Client, NoTls, Transaction};
use tulipfarm_workspace_storage::{
    ProvisionHooks, ReferralProgram, ReferralReview, WorkspaceStorageError, qualified,
    sweep_referrals, workspace_names_from_uuid,
};
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct Hooks {
    off: bool,
    fail_after_credit: AtomicBool,
    fail_review: AtomicBool,
    reviews: Mutex<Vec<ReferralReview>>,
}

#[async_trait]
impl ProvisionHooks for Hooks {
    fn referral_program(&self) -> Option<ReferralProgram> {
        (!self.off).then_some(ReferralProgram {
            new_user_credits: 1000,
            link_reward: 700,
            teammate_reward: 500,
            reward_limit: 10,
            active_days: 3,
        })
    }

    async fn request_referral_review(
        &self,
        review: ReferralReview,
    ) -> Result<(), WorkspaceStorageError> {
        if self.fail_review.load(Ordering::SeqCst) {
            return Err(WorkspaceStorageError::Lifecycle("offline".to_owned()));
        }
        self.reviews
            .lock()
            .map_err(|_| WorkspaceStorageError::Lifecycle("poisoned".to_owned()))?
            .push(review);
        Ok(())
    }

    async fn add_credits(
        &self,
        tx: &Transaction<'_>,
        schema: &str,
        credits: i32,
    ) -> Result<(), WorkspaceStorageError> {
        tx.execute(
            &format!(
                "UPDATE {} SET credits = credits + $1",
                qualified(schema, "balance")
            ),
            &[&credits],
        )
        .await?;
        if self.fail_after_credit.load(Ordering::SeqCst) {
            return Err(WorkspaceStorageError::Lifecycle("stopped".to_owned()));
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        Ok(())
    }
}

struct Db {
    admin_url: String,
    name: String,
    client: Client,
    pool: Pool,
}

async fn open(url: &str) -> TestResult<Client> {
    let (client, connection) = tokio_postgres::connect(url, NoTls).await?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok(client)
}

impl Db {
    async fn create() -> TestResult<Option<Self>> {
        let admin_url = match std::env::var("TEST_ADMIN_DATABASE_URL") {
            Ok(url) => url,
            Err(_) if std::env::var("REQUIRE_POSTGRES_PARITY").as_deref() != Ok("1") => {
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        };
        let name = format!("tf_referrals_{}", Uuid::new_v4().simple());
        open(&admin_url)
            .await?
            .batch_execute(&format!("CREATE DATABASE {name}"))
            .await?;
        let mut url = url::Url::parse(&admin_url)?;
        url.set_path(&name);
        let client = open(url.as_str()).await?;
        client
            .batch_execute("CREATE SCHEMA app; SET search_path = app")
            .await?;
        let directory = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/database/migrations"
        );
        let mut files: Vec<_> = std::fs::read_dir(directory)?
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| path.extension().is_some_and(|extension| extension == "sql"))
            .collect();
        files.sort();
        for file in files {
            client
                .batch_execute(&std::fs::read_to_string(&file)?)
                .await
                .map_err(|error| format!("{}: {error:?}", file.display()))?;
        }
        let pool = tulipfarm_db::build_pool_with_timeouts(
            url.as_str(),
            16,
            Some("pg_catalog"),
            Duration::from_secs(5),
            Some(10_000),
        )?;
        Ok(Some(Self {
            admin_url,
            name,
            client,
            pool,
        }))
    }

    async fn drop(self) -> TestResult {
        self.pool.close();
        drop(self.client);
        open(&self.admin_url)
            .await?
            .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", self.name))
            .await?;
        Ok(())
    }

    async fn user(&self, email: &str, code: Option<&str>) -> TestResult<Uuid> {
        Ok(self
            .client
            .query_one(
                "INSERT INTO app.users (name, email, canonical_email, email_verified, referral_code) \
                 VALUES ('Person', $1, $1, true, $2) RETURNING id",
                &[&email, &code],
            )
            .await?
            .get(0))
    }

    async fn workspace(&self, owner: Uuid) -> TestResult<Uuid> {
        let id = Uuid::new_v4();
        self.client
            .execute(
                "INSERT INTO app.workspaces (id, request_id, name, slug, created_by) VALUES ($1, $1, 'Space', $2, $3)",
                &[&id, &format!("s{}", id.simple()), &owner],
            )
            .await?;
        self.client
            .execute(
                "INSERT INTO app.workspace_storage (workspace_id, stage, runtime_credential, migration_credential, confirmation_credential) \
                 VALUES ($1, 'ready', '{}', '{}', '{}')",
                &[&id],
            )
            .await?;
        let schema = workspace_names_from_uuid(id).schema;
        self.client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema};
                 CREATE TABLE {schema}.balance (credits integer NOT NULL);
                 INSERT INTO {schema}.balance VALUES (0);"
            ))
            .await?;
        let baseline = include_str!("../../../packages/workspace-storage/common/0001_baseline.sql");
        let usage = include_str!("../../../packages/workspace-storage/common/0087_model_usage.sql");
        for (source, prefix) in [
            (baseline, "CREATE TABLE {{schema}}.tf_memberships ("),
            (baseline, "CREATE TABLE {{schema}}.tf_invitations ("),
            (baseline, "CREATE TABLE {{schema}}.tf_conversations ("),
            (
                baseline,
                "CREATE TABLE {{schema}}.tf_conversation_messages (",
            ),
            (baseline, "CREATE TABLE {{schema}}.tf_conversation_turns ("),
            (usage, "CREATE TABLE {{schema}}.tf_model_usage ("),
        ] {
            let start = source.find(prefix).ok_or("statement missing")?;
            let end = source[start..]
                .find("\n);")
                .ok_or("unterminated statement")?
                + 3;
            self.client
                .batch_execute(&source[start..start + end].replace("{{schema}}", &schema))
                .await?;
        }
        self.join(id, owner).await?;
        Ok(id)
    }

    async fn join(&self, workspace: Uuid, user: Uuid) -> TestResult<Uuid> {
        let membership = Uuid::new_v4();
        let schema = workspace_names_from_uuid(workspace).schema;
        self.client
            .execute(
                &format!(
                    "INSERT INTO {schema}.tf_memberships (id, user_id, role) VALUES ($1, $2, 'member')"
                ),
                &[&membership, &user.to_string()],
            )
            .await?;
        self.client
            .execute(
                "INSERT INTO app.discovery_candidates VALUES ($1, $2) ON CONFLICT DO NOTHING",
                &[&user.to_string(), &workspace],
            )
            .await?;
        Ok(membership)
    }

    async fn active(&self, workspace: Uuid, user: Uuid) -> TestResult {
        for days_ago in 0..3 {
            self.reply(workspace, user, true, days_ago).await?;
        }
        Ok(())
    }

    async fn decide(&self, decision: &str) -> TestResult<u64> {
        Ok(self
            .client
            .execute(
                "UPDATE app.referrals SET reward_status = $1, reviewed_at = now(), reviewed_by = 'U1' \
                 WHERE reward_status = 'review'",
                &[&decision],
            )
            .await?)
    }

    async fn reply(
        &self,
        workspace: Uuid,
        user: Uuid,
        answered: bool,
        days_ago: i32,
    ) -> TestResult {
        let schema = workspace_names_from_uuid(workspace).schema;
        self.client
            .batch_execute(&format!(
                "DO $$
                 DECLARE m uuid; c uuid := gen_random_uuid(); q uuid := gen_random_uuid(); a uuid := gen_random_uuid();
                 BEGIN
                   SELECT id INTO STRICT m FROM {schema}.tf_memberships WHERE user_id = '{user}';
                   INSERT INTO {schema}.tf_conversations (id, owner_user_id, owner_membership_id) VALUES (c, '{user}', m);
                   INSERT INTO {schema}.tf_conversation_messages (id, conversation_id, sequence, author_kind, membership_id, created_at)
                     VALUES (q, c, 1, 'human', m, now() - make_interval(days => {days_ago})), (a, c, 2, 'assistant', NULL, now());
                   INSERT INTO {schema}.tf_conversation_turns (id, conversation_id, source_message_id, accepted_sequence, status, response_message_id)
                     VALUES (gen_random_uuid(), c, q, 1, 'completed', a);
                   IF {answered} THEN
                     INSERT INTO {schema}.tf_model_usage (id, activity, flow_id, membership_id, model_id, model_provider, paid_by)
                       VALUES (gen_random_uuid()::text, 'chat', c::text, m, 'model', 'provider', 'credits');
                   END IF;
                 END $$"
            ))
            .await?;
        Ok(())
    }

    async fn link(&self, user: Uuid, workspace: Uuid) -> TestResult<String> {
        let code = Uuid::new_v4().simple().to_string();
        self.client
            .execute(
                "INSERT INTO app.referral_links (code, user_id, workspace_id) VALUES ($1, $2, $3)",
                &[&code, &user, &workspace],
            )
            .await?;
        Ok(code)
    }

    async fn invite(&self, workspace: Uuid, referrer: Uuid, user: Uuid) -> TestResult<Uuid> {
        let invitation = Uuid::new_v4();
        let schema = workspace_names_from_uuid(workspace).schema;
        self.client
            .execute(
                &format!(
                    "INSERT INTO {schema}.tf_invitations (id, issuer_membership_id, kind, email, token_hash) \
                     SELECT $1, id, 'email', 'person@example.test', md5($1::uuid::text) || md5($1::uuid::text) \
                     FROM {schema}.tf_memberships WHERE user_id = $2"
                ),
                &[&invitation, &referrer.to_string()],
            )
            .await?;
        self.client
            .execute(
                "INSERT INTO app.referrals (person_key, referred_user_id, referrer_user_id, workspace_id, kind, invitation_id) \
                 SELECT encode(sha256(convert_to(canonical_email, 'UTF8')), 'hex'), id, $2, $3, 'teammate', $4 \
                 FROM app.users WHERE id = $1 ON CONFLICT (person_key) DO NOTHING",
                &[&user, &referrer, &workspace, &invitation],
            )
            .await?;
        Ok(invitation)
    }

    async fn consume(&self, workspace: Uuid, invitation: Uuid, membership: Uuid) -> TestResult {
        let schema = workspace_names_from_uuid(workspace).schema;
        self.client
            .execute(
                &format!(
                    "UPDATE {schema}.tf_invitations SET consumed_membership_id = $2 WHERE id = $1"
                ),
                &[&invitation, &membership],
            )
            .await?;
        Ok(())
    }

    async fn credits(&self, workspace: Uuid) -> TestResult<i32> {
        let schema = workspace_names_from_uuid(workspace).schema;
        Ok(self
            .client
            .query_one(&format!("SELECT credits FROM {schema}.balance"), &[])
            .await?
            .get(0))
    }

    async fn count(&self, filter: &str) -> TestResult<i64> {
        Ok(self
            .client
            .query_one(
                &format!("SELECT count(*) FROM app.referrals WHERE {filter}"),
                &[],
            )
            .await?
            .get(0))
    }

    async fn sweep(&self, hooks: &Hooks) -> TestResult<usize> {
        Ok(sweep_referrals(&self.pool, hooks, None, 100)
            .await?
            .failures)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn link_credits_wait_for_three_active_days_and_an_approval() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let referrer = db.user("referrer@example.test", None).await?;
    let source = db.workspace(referrer).await?;
    let code = db.link(referrer, source).await?;
    let friend = db.user("friend@example.test", Some(&code)).await?;
    db.client
        .execute(
            "INSERT INTO app.sessions (user_id, token, expires_at, updated_at, ip_address) \
             SELECT u, u::text, now() + interval '1 day', now(), '203.0.113.9' FROM unnest($1::uuid[]) u",
            &[&vec![referrer, friend]],
        )
        .await?;
    let own = db.workspace(friend).await?;
    let second = db.workspace(friend).await?;
    db.reply(own, friend, true, 0).await?;
    db.reply(second, friend, true, 0).await?;
    db.reply(second, friend, true, 1).await?;
    db.reply(own, friend, false, 2).await?;
    assert_eq!(db.sweep(&hooks).await?, 0);
    assert_eq!(db.count("reward_status = 'pending'").await?, 1);

    db.reply(own, friend, true, 2).await?;
    db.sweep(&Hooks {
        off: true,
        ..Hooks::default()
    })
    .await?;
    assert_eq!(db.count("reward_status = 'pending'").await?, 1);
    hooks.fail_review.store(true, Ordering::SeqCst);
    assert_eq!(db.sweep(&hooks).await?, 1);
    hooks.fail_review.store(false, Ordering::SeqCst);
    for _ in 0..3 {
        assert_eq!(db.sweep(&hooks).await?, 0);
    }
    {
        let reviews = hooks.reviews.lock().map_err(|_| "poisoned")?;
        assert_eq!(reviews.len(), 1);
        let review = &reviews[0];
        assert_eq!(review.person_email.as_deref(), Some("friend@example.test"));
        assert_eq!(
            review.referrer_email.as_deref(),
            Some("referrer@example.test")
        );
        assert_eq!(
            (
                review.referrer_referrals,
                review.teammate,
                review.shares_address,
                review.person_credits,
                review.referrer_credits
            ),
            (1, false, true, 1000, 700)
        );
    }
    assert_eq!((db.credits(own).await?, db.credits(source).await?), (0, 0));

    assert_eq!(db.decide("approved").await?, 1);
    db.sweep(&hooks).await?;
    db.sweep(&hooks).await?;
    assert_eq!(
        (db.credits(own).await?, db.credits(source).await?),
        (1000, 700)
    );
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_declined_referral_never_pays() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let referrer = db.user("referrer@example.test", None).await?;
    let source = db.workspace(referrer).await?;
    let code = db.link(referrer, source).await?;
    let friend = db.user("friend@example.test", Some(&code)).await?;
    let own = db.workspace(friend).await?;
    db.active(own, friend).await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.decide("declined").await?, 1);
    assert_eq!(db.decide("approved").await?, 0);
    db.sweep(&hooks).await?;
    assert_eq!((db.credits(own).await?, db.credits(source).await?), (0, 0));
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_workers_pay_once_and_never_pass_the_limit() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let referrer = db.user("referrer@example.test", None).await?;
    let source = db.workspace(referrer).await?;
    let code = db.link(referrer, source).await?;
    let mut owned = Vec::new();
    for index in 0..13 {
        let friend = db
            .user(&format!("friend{index}@example.test"), Some(&code))
            .await?;
        let own = db.workspace(friend).await?;
        db.active(own, friend).await?;
        owned.push(own);
    }
    db.sweep(&hooks).await?;
    assert_eq!(db.decide("approved").await?, 13);
    for _ in 0..3 {
        let (a, b, c, d) = tokio::join!(
            sweep_referrals(&db.pool, &hooks, None, 100),
            sweep_referrals(&db.pool, &hooks, None, 100),
            sweep_referrals(&db.pool, &hooks, None, 100),
            sweep_referrals(&db.pool, &hooks, None, 100),
        );
        for result in [a, b, c, d] {
            assert_eq!(result?.failures, 0);
        }
    }
    assert_eq!(db.credits(source).await?, 7000);
    assert_eq!(db.count("reward_status = 'paid'").await?, 10);
    assert_eq!(db.count("reward_status = 'limit'").await?, 3);
    for own in owned {
        assert_eq!(db.credits(own).await?, 1000);
    }
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_between_crediting_and_marking_neither_loses_nor_repeats() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let referrer = db.user("referrer@example.test", None).await?;
    let source = db.workspace(referrer).await?;
    let code = db.link(referrer, source).await?;
    let friend = db.user("friend@example.test", Some(&code)).await?;
    let own = db.workspace(friend).await?;
    db.active(own, friend).await?;
    db.sweep(&hooks).await?;
    db.decide("approved").await?;
    hooks.fail_after_credit.store(true, Ordering::SeqCst);
    assert_eq!(db.sweep(&hooks).await?, 2);
    assert_eq!((db.credits(own).await?, db.credits(source).await?), (0, 0));
    hooks.fail_after_credit.store(false, Ordering::SeqCst);
    assert_eq!(db.sweep(&hooks).await?, 0);
    assert_eq!(
        (db.credits(own).await?, db.credits(source).await?),
        (1000, 700)
    );
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_person_earns_once_even_after_their_account_is_recreated() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let referrer = db.user("referrer@example.test", None).await?;
    let source = db.workspace(referrer).await?;
    let code = db.link(referrer, source).await?;
    db.user("friend@example.test", Some(&code)).await?;
    db.client
        .execute(
            "DELETE FROM app.users WHERE email = 'friend@example.test'",
            &[],
        )
        .await?;
    let again = db.user("friend@example.test", Some(&code)).await?;
    let own = db.workspace(again).await?;
    db.active(own, again).await?;
    db.user("unknown@example.test", Some("not-a-real-code"))
        .await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.count("true").await?, 1);
    assert_eq!((db.credits(own).await?, db.credits(source).await?), (0, 0));
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rolled_back_invitation_never_pays_or_blocks_a_later_referral() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let referrer = db.user("referrer@example.test", None).await?;
    let source = db.workspace(referrer).await?;
    let code = db.link(referrer, source).await?;

    let removed = db.user("removed@example.test", None).await?;
    db.invite(source, referrer, removed).await?;
    db.client
        .execute("DELETE FROM app.users WHERE id = $1", &[&removed])
        .await?;
    db.user("removed@example.test", Some(&code)).await?;
    assert_eq!(db.count("kind = 'link'").await?, 1);

    let kept = db.user("kept@example.test", None).await?;
    let own = db.workspace(kept).await?;
    db.active(own, kept).await?;
    db.invite(source, referrer, kept).await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.credits(source).await?, 0);
    assert_eq!(db.count("kind = 'teammate'").await?, 1);
    db.client
        .execute(
            "UPDATE app.referrals SET created_at = now() - interval '2 hours'",
            &[],
        )
        .await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.count("kind = 'teammate'").await?, 0);

    let invitation = db.invite(source, referrer, kept).await?;
    let membership = db.join(source, kept).await?;
    db.consume(source, invitation, membership).await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.decide("approved").await?, 1);
    db.sweep(&hooks).await?;
    db.sweep(&hooks).await?;
    assert_eq!(
        (db.credits(source).await?, db.credits(own).await?),
        (500, 0)
    );
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn unverified_and_blocked_accounts_are_not_paid() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let referrer = db.user("referrer@example.test", None).await?;
    let source = db.workspace(referrer).await?;
    let code = db.link(referrer, source).await?;
    let friend = db.user("friend@example.test", Some(&code)).await?;
    let own = db.workspace(friend).await?;
    db.active(own, friend).await?;
    db.sweep(&hooks).await?;
    db.decide("approved").await?;
    for (block, clear, user) in [
        ("email_verified = false", "email_verified = true", friend),
        ("blocked_at = now()", "blocked_at = NULL", friend),
        ("blocked_at = now()", "blocked_at = NULL", referrer),
    ] {
        db.client
            .execute(
                &format!("UPDATE app.users SET {block} WHERE id = $1"),
                &[&user],
            )
            .await?;
        db.sweep(&hooks).await?;
        assert_eq!((db.credits(own).await?, db.credits(source).await?), (0, 0));
        db.client
            .execute(
                &format!("UPDATE app.users SET {clear} WHERE id = $1"),
                &[&user],
            )
            .await?;
    }
    db.sweep(&hooks).await?;
    assert_eq!(
        (db.credits(own).await?, db.credits(source).await?),
        (1000, 700)
    );
    db.drop().await
}
