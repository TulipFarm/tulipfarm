use std::collections::HashSet;

use chrono::{DateTime, Utc};
use deadpool_postgres::Pool;
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::email_domains::{DisposableEmails, same_company};
use crate::error::WorkspaceStorageError;
use crate::hooks::{ProvisionHooks, ReferralProgram};
use crate::names::{qualified, workspace_names_from_uuid};

pub struct ReferralSweepResult {
    pub failures: usize,
    pub next_after: Option<Uuid>,
}

struct Referral {
    id: Uuid,
    referred: Uuid,
    referrer: Uuid,
    workspace: Uuid,
    invitation: Option<Uuid>,
    deadline: DateTime<Utc>,
    past_deadline: bool,
    eligible: bool,
}

pub async fn sweep_referrals(
    pool: &Pool,
    hooks: &dyn ProvisionHooks,
    disposable: &DisposableEmails,
    after: Option<Uuid>,
    batch: i64,
) -> Result<ReferralSweepResult, WorkspaceStorageError> {
    let Some(program) = hooks.referral_program() else {
        return Ok(ReferralSweepResult {
            failures: 0,
            next_after: None,
        });
    };
    let rows = pool
        .get()
        .await?
        .query(
            "SELECT DISTINCT referrer_user_id FROM app.referrals \
             WHERE (reward_status = 'pending' \
                 OR (reward_status = 'paid' AND kind = 'link' AND bonus_paid_at IS NULL)) \
               AND ($1::uuid IS NULL OR referrer_user_id > $1) \
             ORDER BY referrer_user_id LIMIT $2",
            &[&after, &batch],
        )
        .await?;
    let mut failures = 0usize;
    let mut last = None;
    for row in &rows {
        let referrer: Uuid = row.try_get(0)?;
        last = Some(referrer);
        let due = match screen(pool, &program, disposable, referrer).await {
            Ok(due) => due,
            Err(error) => {
                failures += 1;
                tracing::warn!(referrer_id = %referrer, %error, "referral screening failed");
                continue;
            }
        };
        for id in due {
            let paid = match settle_reward(pool, hooks, &program, referrer, id).await {
                Ok(()) => settle_bonus(pool, hooks, &program, referrer, id).await,
                Err(error) => Err(error),
            };
            if let Err(error) = paid {
                failures += 1;
                tracing::warn!(referral_id = %id, %error, "referral payout failed");
            }
        }
    }
    Ok(ReferralSweepResult {
        failures,
        next_after: last.filter(|_| rows.len() as i64 >= batch),
    })
}

async fn lock_referrer(
    tx: &Transaction<'_>,
    referrer: Uuid,
) -> Result<bool, WorkspaceStorageError> {
    Ok(tx
        .query_one(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 743))",
            &[&referrer.to_string()],
        )
        .await?
        .try_get(0)?)
}

async fn screen(
    pool: &Pool,
    program: &ReferralProgram,
    disposable: &DisposableEmails,
    referrer: Uuid,
) -> Result<Vec<Uuid>, WorkspaceStorageError> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    if !lock_referrer(&tx, referrer).await? {
        return Ok(Vec::new());
    }
    let rows = tx
        .query(
            "SELECT r.id, r.reward_status = 'pending' AS pending, r.same_company, \
               COALESCE(p.email, '') AS person_email, COALESCE(o.email, '') AS referrer_email \
             FROM app.referrals r \
             LEFT JOIN app.users p ON p.id = r.referred_user_id \
             LEFT JOIN app.users o ON o.id = r.referrer_user_id \
             WHERE r.referrer_user_id = $1 AND (r.reward_status = 'pending' OR r.same_company IS NULL)",
            &[&referrer],
        )
        .await?;
    let mut blocked = Vec::<Uuid>::new();
    let mut colleagues = Vec::<Uuid>::new();
    let mut others = Vec::<Uuid>::new();
    for row in &rows {
        let id: Uuid = row.try_get("id")?;
        let person: &str = row.try_get("person_email")?;
        let company = same_company(person, row.try_get("referrer_email")?);
        if row.try_get::<_, bool>("pending")? && disposable.blocks(person) {
            blocked.push(id);
        }
        if row.try_get::<_, Option<bool>>("same_company")? != Some(company) {
            if company {
                colleagues.push(id);
            } else {
                others.push(id);
            }
        }
    }
    for (ids, company) in [(&colleagues, true), (&others, false)] {
        if !ids.is_empty() {
            tx.execute(
                "UPDATE app.referrals SET same_company = $2 WHERE id = ANY($1)",
                &[ids, &company],
            )
            .await?;
        }
    }
    tx.execute(
        "UPDATE app.referrals SET checked_at = now() \
         WHERE referrer_user_id = $1 AND reward_status = 'pending'",
        &[&referrer],
    )
    .await?;
    tx.execute(
        "UPDATE app.referrals SET reward_status = 'declined', decline_reason = 'blocked-email' \
         WHERE id = ANY($1) AND reward_status = 'pending'",
        &[&blocked],
    )
    .await?;
    tx.execute(
        "UPDATE app.referrals SET reward_status = 'declined', decline_reason = 'shared-address' \
         WHERE referrer_user_id = $1 AND reward_status = 'pending' AND kind = 'link' \
           AND shares_address AND same_company IS NOT TRUE",
        &[&referrer],
    )
    .await?;
    tx.execute(
        "UPDATE app.referrals SET reward_status = 'declined', decline_reason = 'shared-group' \
         WHERE referrer_user_id = $1 AND reward_status = 'pending' AND same_company IS NOT TRUE \
           AND EXISTS (SELECT 1 FROM app.referrals g CROSS JOIN unnest(g.addresses) address \
             WHERE g.referrer_user_id = $1 AND g.same_company IS NOT TRUE \
             GROUP BY address HAVING count(*) >= $2)",
        &[&referrer, &program.shared_address_limit],
    )
    .await?;
    if paid_rewards(&tx, referrer).await?.0 >= program.reward_limit {
        tx.execute(
            "UPDATE app.referrals SET reward_status = 'limit' \
             WHERE referrer_user_id = $1 AND reward_status = 'pending'",
            &[&referrer],
        )
        .await?;
    }
    let due = tx
        .query(
            "SELECT id FROM app.referrals \
             WHERE referrer_user_id = $1 AND (reward_status = 'pending' \
               OR (reward_status = 'paid' AND kind = 'link' AND bonus_paid_at IS NULL)) \
             ORDER BY created_at, id",
            &[&referrer],
        )
        .await?
        .iter()
        .map(|row| row.try_get(0))
        .collect::<Result<_, _>>()?;
    tx.commit().await?;
    Ok(due)
}

async fn lock_referral(
    tx: &Transaction<'_>,
    program: &ReferralProgram,
    referrer: Uuid,
    id: Uuid,
    due: &str,
) -> Result<Option<Referral>, WorkspaceStorageError> {
    if !lock_referrer(tx, referrer).await? {
        return Ok(None);
    }
    let Some(row) = tx
        .query_opt(
            &format!(
                "SELECT r.referred_user_id, r.workspace_id, r.invitation_id, \
                   r.created_at + make_interval(days => $2) AS deadline, \
                   r.created_at + make_interval(days => $2) <= now() AS past_deadline, \
                   EXISTS (SELECT 1 FROM app.users u WHERE u.id = r.referred_user_id \
                     AND u.email_verified AND u.blocked_at IS NULL) \
                   AND EXISTS (SELECT 1 FROM app.users u WHERE u.id = r.referrer_user_id \
                     AND u.blocked_at IS NULL) \
                   AND EXISTS (SELECT 1 FROM app.workspaces w WHERE w.id = r.workspace_id) AS eligible \
                 FROM app.referrals r WHERE r.id = $1 AND {due} \
                 FOR UPDATE OF r SKIP LOCKED"
            ),
            &[&id, &program.expires_after_days],
        )
        .await?
    else {
        return Ok(None);
    };
    Ok(Some(Referral {
        id,
        referrer,
        referred: row.try_get("referred_user_id")?,
        workspace: row.try_get("workspace_id")?,
        invitation: row.try_get("invitation_id")?,
        deadline: row.try_get("deadline")?,
        past_deadline: row.try_get("past_deadline")?,
        eligible: row.try_get("eligible")?,
    }))
}

async fn settle_reward(
    pool: &Pool,
    hooks: &dyn ProvisionHooks,
    program: &ReferralProgram,
    referrer: Uuid,
    id: Uuid,
) -> Result<(), WorkspaceStorageError> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    let due = "r.reward_status = 'pending'";
    let Some(referral) = lock_referral(&tx, program, referrer, id, due).await? else {
        return Ok(());
    };
    pay_reward(&tx, hooks, program, &referral).await?;
    tx.commit().await?;
    Ok(())
}

async fn pay_reward(
    tx: &Transaction<'_>,
    hooks: &dyn ProvisionHooks,
    program: &ReferralProgram,
    referral: &Referral,
) -> Result<(), WorkspaceStorageError> {
    if !referral.eligible {
        return expire_when_late(tx, referral).await;
    }
    if !workspace_ready(tx, referral.workspace).await? {
        return Ok(());
    }
    let schema = workspace_names_from_uuid(referral.workspace).schema;
    if let Some(invitation) = referral.invitation {
        let accepted = tx
            .query_opt(
                &format!(
                    "SELECT 1 FROM {} i JOIN {} m ON m.id = i.consumed_membership_id \
                     WHERE i.id = $1 AND m.user_id = $2",
                    qualified(&schema, "tf_invitations"),
                    qualified(&schema, "tf_memberships")
                ),
                &[&invitation, &referral.referred.to_string()],
            )
            .await?
            .is_some();
        if !accepted {
            tx.execute(
                "DELETE FROM app.referrals WHERE id = $1 AND created_at < now() - interval '5 minutes'",
                &[&referral.id],
            )
            .await?;
            return Ok(());
        }
    }
    let (total, this_week) = paid_rewards(tx, referral.referrer).await?;
    let waits = total >= program.reward_limit || this_week >= program.weekly_limit;
    if waits && !referral.past_deadline {
        return Ok(());
    }
    if active_days(tx, referral).await? < program.active_days {
        return expire_when_late(tx, referral).await;
    }
    if waits {
        return Ok(());
    }
    let credits = if referral.invitation.is_some() {
        program.teammate_reward
    } else {
        program.link_reward
    };
    hooks.add_credits(tx, &schema, credits).await?;
    tx.execute(
        "UPDATE app.referrals SET reward_status = 'paid', reward_credits = $2, reward_paid_at = now() WHERE id = $1",
        &[&referral.id, &credits],
    )
    .await?;
    Ok(())
}

async fn expire_when_late(
    tx: &Transaction<'_>,
    referral: &Referral,
) -> Result<(), WorkspaceStorageError> {
    if referral.past_deadline {
        tx.execute(
            "UPDATE app.referrals SET reward_status = 'expired' WHERE id = $1",
            &[&referral.id],
        )
        .await?;
    }
    Ok(())
}

async fn paid_rewards(
    tx: &Transaction<'_>,
    referrer: Uuid,
) -> Result<(i64, i64), WorkspaceStorageError> {
    let row = tx
        .query_one(
            "SELECT count(*), count(*) FILTER (WHERE reward_paid_at > now() - interval '7 days') \
             FROM app.referrals WHERE referrer_user_id = $1 AND reward_status = 'paid'",
            &[&referrer],
        )
        .await?;
    Ok((row.try_get(0)?, row.try_get(1)?))
}

async fn settle_bonus(
    pool: &Pool,
    hooks: &dyn ProvisionHooks,
    program: &ReferralProgram,
    referrer: Uuid,
    id: Uuid,
) -> Result<(), WorkspaceStorageError> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    let due = "r.reward_status = 'paid' AND r.kind = 'link' AND r.bonus_paid_at IS NULL";
    let Some(referral) = lock_referral(&tx, program, referrer, id, due).await? else {
        return Ok(());
    };
    if referral.eligible {
        pay_bonus(&tx, hooks, program, &referral).await?;
    }
    tx.commit().await?;
    Ok(())
}

async fn pay_bonus(
    tx: &Transaction<'_>,
    hooks: &dyn ProvisionHooks,
    program: &ReferralProgram,
    referral: &Referral,
) -> Result<(), WorkspaceStorageError> {
    let Some(first) = tx
        .query_opt(
            "SELECT id FROM app.workspaces WHERE created_by = $1 ORDER BY created_at, id LIMIT 1",
            &[&referral.referred],
        )
        .await?
    else {
        return Ok(());
    };
    let workspace: Uuid = first.try_get(0)?;
    if !workspace_ready(tx, workspace).await? {
        return Ok(());
    }
    hooks
        .add_credits(
            tx,
            &workspace_names_from_uuid(workspace).schema,
            program.new_user_credits,
        )
        .await?;
    tx.execute(
        "UPDATE app.referrals SET bonus_workspace_id = $2, bonus_credits = $3, bonus_paid_at = now() WHERE id = $1",
        &[&referral.id, &workspace, &program.new_user_credits],
    )
    .await?;
    Ok(())
}

async fn workspace_ready(
    tx: &Transaction<'_>,
    workspace: Uuid,
) -> Result<bool, WorkspaceStorageError> {
    Ok(tx
        .query_opt(
            "SELECT 1 FROM app.workspace_storage WHERE workspace_id = $1 AND stage = 'ready' FOR SHARE",
            &[&workspace],
        )
        .await?
        .is_some())
}

async fn active_days(
    tx: &Transaction<'_>,
    referral: &Referral,
) -> Result<usize, WorkspaceStorageError> {
    let user = referral.referred.to_string();
    let workspaces = tx
        .query(
            "SELECT c.workspace_id FROM app.discovery_candidates c \
             JOIN app.workspace_storage s ON s.workspace_id = c.workspace_id AND s.stage = 'ready' \
             WHERE c.user_id = $1 \
             UNION SELECT $2::uuid WHERE $3",
            &[&user, &referral.workspace, &referral.invitation.is_some()],
        )
        .await?;
    let mut days = HashSet::<String>::new();
    for row in &workspaces {
        let schema = workspace_names_from_uuid(row.try_get(0)?).schema;
        let answered = tx
            .query(
                &format!(
                    "SELECT DISTINCT (q.created_at AT TIME ZONE 'UTC')::date::text FROM {} m \
                     JOIN {} q ON q.membership_id = m.id \
                     JOIN {} t ON t.source_message_id = q.id AND t.status = 'completed' \
                     WHERE m.user_id = $1 AND q.created_at < $2 AND EXISTS (SELECT 1 FROM {} u \
                       WHERE u.flow_id = q.conversation_id::text AND u.membership_id = m.id AND u.activity = 'chat')",
                    qualified(&schema, "tf_memberships"),
                    qualified(&schema, "tf_conversation_messages"),
                    qualified(&schema, "tf_conversation_turns"),
                    qualified(&schema, "tf_model_usage")
                ),
                &[&user, &referral.deadline],
            )
            .await?;
        for day in &answered {
            days.insert(day.try_get(0)?);
        }
    }
    Ok(days.len())
}
