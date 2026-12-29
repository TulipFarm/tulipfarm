use std::collections::HashSet;

use deadpool_postgres::Pool;
use tokio_postgres::Transaction;
use uuid::Uuid;

use crate::error::WorkspaceStorageError;
use crate::hooks::{ProvisionHooks, ReferralProgram, ReferralReview};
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
    bonus_due: bool,
}

#[derive(Clone, Copy)]
enum Step {
    Review,
    Reward,
    Bonus,
}

pub async fn sweep_referrals(
    pool: &Pool,
    hooks: &dyn ProvisionHooks,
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
            "SELECT id FROM app.referrals \
             WHERE (reward_status IN ('pending', 'approved') \
                 OR (reward_status = 'review' AND review_notified_at IS NULL) \
                 OR (reward_status IN ('paid', 'limit') AND kind = 'link' AND bonus_paid_at IS NULL)) \
               AND ($1::uuid IS NULL OR id > $1) \
             ORDER BY id LIMIT $2",
            &[&after, &batch],
        )
        .await?;
    let mut failures = 0usize;
    let mut last = None;
    for row in &rows {
        let id: Uuid = row.try_get("id")?;
        for step in [Step::Review, Step::Reward, Step::Bonus] {
            if let Err(error) = settle(pool, hooks, &program, id, step).await {
                failures += 1;
                tracing::warn!(referral_id = %id, %error, "referral payout failed");
            }
        }
        if let Err(error) = request_review(pool, hooks, &program, id).await {
            failures += 1;
            tracing::warn!(referral_id = %id, %error, "referral review request failed");
        }
        last = Some(id);
    }
    Ok(ReferralSweepResult {
        failures,
        next_after: last.filter(|_| rows.len() as i64 >= batch),
    })
}

async fn settle(
    pool: &Pool,
    hooks: &dyn ProvisionHooks,
    program: &ReferralProgram,
    id: Uuid,
    step: Step,
) -> Result<(), WorkspaceStorageError> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    let due = match step {
        Step::Review => "r.reward_status = 'pending'",
        Step::Reward => "r.reward_status = 'approved'",
        Step::Bonus => {
            "r.kind = 'link' AND r.bonus_paid_at IS NULL AND r.reward_status IN ('approved', 'paid', 'limit')"
        }
    };
    let row = tx
        .query_opt(
            &format!(
                "SELECT r.referred_user_id, r.referrer_user_id, r.workspace_id, r.invitation_id, \
                   r.kind = 'link' AND r.bonus_paid_at IS NULL \
                 FROM app.referrals r \
                 WHERE r.id = $1 AND {due} \
                   AND EXISTS (SELECT 1 FROM app.users u WHERE u.id = r.referred_user_id \
                     AND u.email_verified AND u.blocked_at IS NULL) \
                   AND EXISTS (SELECT 1 FROM app.users u WHERE u.id = r.referrer_user_id \
                     AND u.blocked_at IS NULL) \
                 FOR UPDATE OF r SKIP LOCKED"
            ),
            &[&id],
        )
        .await?;
    let Some(row) = row else {
        return Ok(());
    };
    let referral = Referral {
        id,
        referred: row.try_get(0)?,
        referrer: row.try_get(1)?,
        workspace: row.try_get(2)?,
        invitation: row.try_get(3)?,
        bonus_due: row.try_get(4)?,
    };
    match step {
        Step::Review => open_review(&tx, program, &referral).await?,
        Step::Reward => pay_reward(&tx, hooks, program, &referral).await?,
        Step::Bonus => pay_bonus(&tx, hooks, program, &referral).await?,
    }
    tx.commit().await?;
    Ok(())
}

async fn open_review(
    tx: &Transaction<'_>,
    program: &ReferralProgram,
    referral: &Referral,
) -> Result<(), WorkspaceStorageError> {
    if !workspace_ready(tx, referral.workspace).await? {
        return Ok(());
    }
    if let Some(invitation) = referral.invitation {
        let schema = workspace_names_from_uuid(referral.workspace).schema;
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
    if active_days(tx, referral).await? < program.active_days {
        return Ok(());
    }
    let at_limit = paid_rewards(tx, referral.referrer).await? >= program.reward_limit;
    let status = if at_limit && !referral.bonus_due {
        "limit"
    } else {
        "review"
    };
    tx.execute(
        "UPDATE app.referrals SET reward_status = $2 WHERE id = $1",
        &[&referral.id, &status],
    )
    .await?;
    Ok(())
}

async fn request_review(
    pool: &Pool,
    hooks: &dyn ProvisionHooks,
    program: &ReferralProgram,
    id: Uuid,
) -> Result<(), WorkspaceStorageError> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    let Some(row) = tx
        .query_opt(
            "SELECT p.name AS person_name, p.email AS person_email, \
               o.name AS referrer_name, o.email AS referrer_email, w.name AS workspace_name, \
               r.referrer_user_id, r.kind = 'teammate' AS teammate, \
               COALESCE(r.shares_address, false) AS shares_address, \
               r.kind = 'link' AND r.bonus_paid_at IS NULL AS bonus_due, \
               (SELECT count(*) FROM app.referrals a \
                WHERE a.referrer_user_id = r.referrer_user_id) AS referrals \
             FROM app.referrals r \
             JOIN app.users p ON p.id = r.referred_user_id AND p.blocked_at IS NULL \
             JOIN app.users o ON o.id = r.referrer_user_id AND o.blocked_at IS NULL \
             JOIN app.workspaces w ON w.id = r.workspace_id \
             WHERE r.id = $1 AND r.reward_status = 'review' AND r.review_notified_at IS NULL \
             FOR UPDATE OF r SKIP LOCKED",
            &[&id],
        )
        .await?
    else {
        return Ok(());
    };
    let teammate: bool = row.try_get("teammate")?;
    let bonus_due: bool = row.try_get("bonus_due")?;
    let at_limit =
        paid_rewards(&tx, row.try_get("referrer_user_id")?).await? >= program.reward_limit;
    hooks
        .request_referral_review(ReferralReview {
            referral_id: id,
            person_name: row.try_get("person_name")?,
            person_email: row.try_get("person_email")?,
            referrer_name: row.try_get("referrer_name")?,
            referrer_email: row.try_get("referrer_email")?,
            referrer_referrals: row.try_get("referrals")?,
            workspace_name: row.try_get("workspace_name")?,
            teammate,
            shares_address: row.try_get("shares_address")?,
            person_credits: if bonus_due {
                program.new_user_credits
            } else {
                0
            },
            referrer_credits: match (at_limit, teammate) {
                (true, _) => 0,
                (false, true) => program.teammate_reward,
                (false, false) => program.link_reward,
            },
        })
        .await?;
    tx.execute(
        "UPDATE app.referrals SET review_notified_at = now() WHERE id = $1",
        &[&id],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn paid_rewards(tx: &Transaction<'_>, referrer: Uuid) -> Result<i64, WorkspaceStorageError> {
    Ok(tx
        .query_one(
            "SELECT count(*) FROM app.referrals WHERE referrer_user_id = $1 AND reward_status = 'paid'",
            &[&referrer],
        )
        .await?
        .try_get(0)?)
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

async fn pay_reward(
    tx: &Transaction<'_>,
    hooks: &dyn ProvisionHooks,
    program: &ReferralProgram,
    referral: &Referral,
) -> Result<(), WorkspaceStorageError> {
    if !workspace_ready(tx, referral.workspace).await? {
        return Ok(());
    }
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 743))",
        &[&referral.referrer.to_string()],
    )
    .await?;
    if paid_rewards(tx, referral.referrer).await? >= program.reward_limit {
        tx.execute(
            "UPDATE app.referrals SET reward_status = 'limit' WHERE id = $1",
            &[&referral.id],
        )
        .await?;
        return Ok(());
    }
    let credits = if referral.invitation.is_some() {
        program.teammate_reward
    } else {
        program.link_reward
    };
    let schema = workspace_names_from_uuid(referral.workspace).schema;
    hooks.add_credits(tx, &schema, credits).await?;
    tx.execute(
        "UPDATE app.referrals SET reward_status = 'paid', reward_credits = $2, reward_paid_at = now() WHERE id = $1",
        &[&referral.id, &credits],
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
                     WHERE m.user_id = $1 AND EXISTS (SELECT 1 FROM {} u \
                       WHERE u.flow_id = q.conversation_id::text AND u.membership_id = m.id AND u.activity = 'chat')",
                    qualified(&schema, "tf_memberships"),
                    qualified(&schema, "tf_conversation_messages"),
                    qualified(&schema, "tf_conversation_turns"),
                    qualified(&schema, "tf_model_usage")
                ),
                &[&user],
            )
            .await?;
        for day in &answered {
            days.insert(day.try_get(0)?);
        }
    }
    Ok(days.len())
}
