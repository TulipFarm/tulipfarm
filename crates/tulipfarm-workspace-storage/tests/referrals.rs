#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use deadpool_postgres::Pool;
use tokio_postgres::{Client, NoTls, Transaction};
use tulipfarm_workspace_storage::{
    DisposableEmails, ProvisionHooks, ReferralProgram, WorkspaceStorageError, qualified,
    sweep_referrals, workspace_names_from_uuid,
};
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct Hooks {
    off: bool,
    fail_after_credit: AtomicBool,
    weekly_limit: Option<i64>,
}

#[async_trait]
impl ProvisionHooks for Hooks {
    fn referral_program(&self) -> Option<ReferralProgram> {
        (!self.off).then_some(ReferralProgram {
            new_user_credits: 1000,
            link_reward: 700,
            teammate_reward: 500,
            reward_limit: 10,
            weekly_limit: self.weekly_limit.unwrap_or(3),
            shared_address_limit: 3,
            active_days: 3,
            expires_after_days: 30,
        })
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

fn burner() -> DisposableEmails {
    DisposableEmails::new(None, Some("burner.test"))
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

    async fn sign_in(&self, user: Uuid, address: &str) -> TestResult {
        self.client
            .execute(
                "INSERT INTO app.sessions (user_id, token, expires_at, updated_at, ip_address) \
                 VALUES ($1, gen_random_uuid()::text, now() + interval '1 day', now(), $2)",
                &[&user, &address],
            )
            .await?;
        Ok(())
    }

    async fn sign_out_everyone(&self) -> TestResult {
        self.client.execute("DELETE FROM app.sessions", &[]).await?;
        Ok(())
    }

    async fn active_friend(&self, email: &str, code: &str) -> TestResult<(Uuid, Uuid)> {
        let friend = self.user(email, Some(code)).await?;
        let own = self.workspace(friend).await?;
        self.active(own, friend).await?;
        Ok((friend, own))
    }

    async fn referrer(&self, email: &str) -> TestResult<(Uuid, Uuid, String)> {
        let referrer = self.user(email, None).await?;
        let source = self.workspace(referrer).await?;
        let code = self.link(referrer, source).await?;
        Ok((referrer, source, code))
    }

    async fn age(&self, days: i32) -> TestResult {
        self.client
            .execute(
                "UPDATE app.referrals SET created_at = created_at - make_interval(days => $1)",
                &[&days],
            )
            .await?;
        Ok(())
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
        Ok(sweep_referrals(&self.pool, hooks, &burner(), None, 100)
            .await?
            .failures)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn link_credits_wait_for_three_active_days_then_pay_both_people() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let (_, source, code) = db.referrer("referrer@example.test").await?;
    let friend = db.user("friend@example.test", Some(&code)).await?;
    let own = db.workspace(friend).await?;
    let second = db.workspace(friend).await?;
    db.reply(own, friend, true, 0).await?;
    db.reply(second, friend, true, 0).await?;
    db.reply(second, friend, true, 1).await?;
    db.reply(own, friend, false, 2).await?;
    assert_eq!(db.sweep(&hooks).await?, 0);
    assert_eq!((db.credits(own).await?, db.credits(source).await?), (0, 0));

    db.reply(own, friend, true, 2).await?;
    db.sweep(&Hooks {
        off: true,
        ..Hooks::default()
    })
    .await?;
    assert_eq!(db.count("reward_status = 'pending'").await?, 1);
    for _ in 0..3 {
        assert_eq!(db.sweep(&hooks).await?, 0);
    }
    assert_eq!(
        (db.credits(own).await?, db.credits(source).await?),
        (1000, 700)
    );
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn disposable_emails_never_pay() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let (_, source, code) = db.referrer("referrer@example.test").await?;
    for email in ["a@mx.mailinator.com", "b@BURNER.test"] {
        db.active_friend(email, &code).await?;
    }
    db.sweep(&Hooks::default()).await?;
    assert_eq!(db.count("decline_reason = 'blocked-email'").await?, 2);
    assert_eq!(db.credits(source).await?, 0);
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_friend_on_the_referrers_address_never_pays_even_after_signing_out() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let (referrer, source, code) = db.referrer("referrer@gmail.com").await?;
    let friend = db.user("friend@gmail.com", Some(&code)).await?;
    let own = db.workspace(friend).await?;
    db.sign_in(friend, "203.0.113.9").await?;
    db.sweep(&hooks).await?;
    db.sign_out_everyone().await?;
    db.sign_in(referrer, "203.0.113.9").await?;
    db.active(own, friend).await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.count("decline_reason = 'shared-address'").await?, 1);
    db.sign_out_everyone().await?;
    db.sweep(&hooks).await?;
    assert_eq!((db.credits(own).await?, db.credits(source).await?), (0, 0));

    let teammate = db.user("teammate@gmail.com", None).await?;
    let invitation = db.invite(source, referrer, teammate).await?;
    let membership = db.join(source, teammate).await?;
    db.consume(source, invitation, membership).await?;
    db.active(source, teammate).await?;
    db.sign_in(referrer, "203.0.113.9").await?;
    db.sign_in(teammate, "203.0.113.9").await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.credits(source).await?, 500);
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn three_friends_on_one_address_stop_all_unpaid_rewards_of_that_referrer() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let (_, source, code) = db.referrer("farmer@gmail.com").await?;
    let (_, honest_source, honest_code) = db.referrer("honest@gmail.com").await?;
    let honest = db
        .active_friend("neighbour@gmail.com", &honest_code)
        .await?;
    db.sign_in(honest.0, "198.51.100.7").await?;
    for index in 0..2 {
        let friend = db
            .user(&format!("bot{index}@gmail.com"), Some(&code))
            .await?;
        db.sign_in(friend, "198.51.100.7").await?;
        db.sweep(&hooks).await?;
        db.sign_out_everyone().await?;
    }
    assert_eq!(db.count("reward_status = 'declined'").await?, 0);
    assert_eq!(db.credits(honest_source).await?, 700);

    let clean = db.active_friend("clean@gmail.com", &code).await?;
    db.sign_in(clean.0, "192.0.2.1").await?;
    let last = db.active_friend("bot2@gmail.com", &code).await?;
    db.sign_in(last.0, "198.51.100.7").await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.count("decline_reason = 'shared-group'").await?, 4);

    db.active_friend("later@gmail.com", &code).await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.count("decline_reason = 'shared-group'").await?, 5);
    assert_eq!(db.credits(source).await?, 0);
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn colleagues_can_share_a_network() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let (referrer, source, code) = db.referrer("lead@studio.test").await?;
    db.sign_in(referrer, "203.0.113.9").await?;
    for index in 0..3 {
        let colleague = db
            .active_friend(&format!("colleague{index}@studio.test"), &code)
            .await?;
        db.sign_in(colleague.0, "203.0.113.9").await?;
    }
    db.sweep(&hooks).await?;
    assert_eq!(db.credits(source).await?, 2100);
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn late_activity_expires_but_a_late_sweep_still_pays() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let (_, source, code) = db.referrer("referrer@example.test").await?;
    let late = db.user("late@example.test", Some(&code)).await?;
    let late_space = db.workspace(late).await?;
    let early = db.user("early@example.test", Some(&code)).await?;
    let early_space = db.workspace(early).await?;
    db.age(31).await?;
    for (days_ago, user, space) in [
        (3, late, late_space),
        (2, late, late_space),
        (0, late, late_space),
        (4, early, early_space),
        (3, early, early_space),
        (2, early, early_space),
    ] {
        db.reply(space, user, true, days_ago).await?;
    }
    db.sweep(&hooks).await?;
    assert_eq!(db.count("reward_status = 'expired'").await?, 1);
    assert_eq!(
        (
            db.credits(late_space).await?,
            db.credits(early_space).await?,
            db.credits(source).await?
        ),
        (0, 1000, 700)
    );
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fourth_reward_in_a_week_waits_without_expiring() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let hooks = Hooks::default();
    let (_, source, code) = db.referrer("referrer@example.test").await?;
    let mut last = None;
    for index in 0..4 {
        let (friend, own) = db
            .active_friend(&format!("friend{index}@example.test"), &code)
            .await?;
        db.reply(own, friend, true, 3).await?;
        last = Some(own);
    }
    let last = last.ok_or("no friend")?;
    db.age(29).await?;
    db.sweep(&hooks).await?;
    db.age(1).await?;
    db.sweep(&hooks).await?;
    assert_eq!(
        (db.credits(source).await?, db.credits(last).await?),
        (2100, 0)
    );
    assert_eq!(db.count("reward_status = 'pending'").await?, 1);
    db.client
        .execute(
            "UPDATE app.referrals SET reward_paid_at = reward_paid_at - interval '7 days'",
            &[],
        )
        .await?;
    db.sweep(&hooks).await?;
    assert_eq!(
        (db.credits(source).await?, db.credits(last).await?),
        (2800, 1000)
    );
    db.drop().await
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_workers_pay_once_and_never_pass_either_limit() -> TestResult {
    let Some(db) = Db::create().await? else {
        return Ok(());
    };
    let (_, source, code) = db.referrer("referrer@example.test").await?;
    let mut owned = Vec::new();
    for index in 0..13 {
        owned.push(
            db.active_friend(&format!("friend{index}@example.test"), &code)
                .await?
                .1,
        );
    }
    let weekly = Hooks::default();
    let total = Hooks {
        weekly_limit: Some(100),
        ..Hooks::default()
    };
    let list = burner();
    for (hooks, rewards) in [(&weekly, 3), (&total, 10)] {
        for _ in 0..3 {
            let (a, b, c, d) = tokio::join!(
                sweep_referrals(&db.pool, hooks, &list, None, 100),
                sweep_referrals(&db.pool, hooks, &list, None, 100),
                sweep_referrals(&db.pool, hooks, &list, None, 100),
                sweep_referrals(&db.pool, hooks, &list, None, 100),
            );
            for result in [a, b, c, d] {
                assert_eq!(result?.failures, 0);
            }
            db.sweep(hooks).await?;
        }
        assert_eq!(db.credits(source).await?, rewards * 700);
    }
    assert_eq!(db.count("reward_status = 'paid'").await?, 10);
    assert_eq!(db.count("reward_status = 'limit'").await?, 3);
    let mut friends = 0;
    for own in owned {
        friends += db.credits(own).await?;
    }
    assert_eq!(friends, 10_000);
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
    hooks.fail_after_credit.store(true, Ordering::SeqCst);
    assert_eq!(db.sweep(&hooks).await?, 1);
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
    let suspended = db.active_friend("suspended@example.test", &code).await?;
    db.client
        .execute(
            "UPDATE app.users SET blocked_at = now() WHERE id = $1",
            &[&suspended.0],
        )
        .await?;
    db.age(31).await?;
    db.sweep(&hooks).await?;
    assert_eq!(db.count("reward_status = 'expired'").await?, 1);
    db.drop().await
}
