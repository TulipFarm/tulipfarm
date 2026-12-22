use deadpool_postgres::Pool;
use tokio_postgres::Transaction;
use uuid::Uuid;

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
}

#[derive(Clone, Copy)]
enum Step {
    Bonus,
    Reward,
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
             WHERE (reward_status = 'pending' OR (kind = 'link' AND bonus_paid_at IS NULL)) \
               AND ($1::uuid IS NULL OR id > $1) \
             ORDER BY id LIMIT $2",
            &[&after, &batch],
        )
        .await?;
    let mut failures = 0usize;
    let mut last = None;
    for row in &rows {
        let id: Uuid = row.try_get("id")?;
        for step in [Step::Bonus, Step::Reward] {
            if let Err(error) = settle(pool, hooks, &program, id, step).await {
                failures += 1;
                tracing::warn!(referral_id = %id, %error, "referral payout failed");
            }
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
    let unpaid = match step {
        Step::Bonus => "r.kind = 'link' AND r.bonus_paid_at IS NULL",
        Step::Reward => "r.reward_status = 'pending'",
    };
    let row = tx
        .query_opt(
            &format!(
                "SELECT r.referred_user_id, r.referrer_user_id, r.workspace_id, r.invitation_id \
                 FROM app.referrals r \
                 WHERE r.id = $1 AND {unpaid} \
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
    };
    match step {
        Step::Bonus => pay_bonus(&tx, hooks, program, &referral).await?,
        Step::Reward => pay_reward(&tx, hooks, program, &referral).await?,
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

async fn pay_reward(
    tx: &Transaction<'_>,
    hooks: &dyn ProvisionHooks,
    program: &ReferralProgram,
    referral: &Referral,
) -> Result<(), WorkspaceStorageError> {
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
    if !has_answered_reply(tx, referral).await? {
        return Ok(());
    }
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 743))",
        &[&referral.referrer.to_string()],
    )
    .await?;
    let paid: i64 = tx
        .query_one(
            "SELECT count(*) FROM app.referrals WHERE referrer_user_id = $1 AND reward_status = 'paid'",
            &[&referral.referrer],
        )
        .await?
        .try_get(0)?;
    if paid >= program.reward_limit {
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

async fn has_answered_reply(
    tx: &Transaction<'_>,
    referral: &Referral,
) -> Result<bool, WorkspaceStorageError> {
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
    for row in &workspaces {
        let schema = workspace_names_from_uuid(row.try_get(0)?).schema;
        let answered = tx
            .query_opt(
                &format!(
                    "SELECT 1 FROM {} m \
                     JOIN {} q ON q.membership_id = m.id \
                     JOIN {} t ON t.source_message_id = q.id AND t.status = 'completed' \
                     WHERE m.user_id = $1 AND EXISTS (SELECT 1 FROM {} u \
                       WHERE u.flow_id = q.conversation_id::text AND u.membership_id = m.id AND u.activity = 'chat') \
                     LIMIT 1",
                    qualified(&schema, "tf_memberships"),
                    qualified(&schema, "tf_conversation_messages"),
                    qualified(&schema, "tf_conversation_turns"),
                    qualified(&schema, "tf_model_usage")
                ),
                &[&user],
            )
            .await?
            .is_some();
        if answered {
            return Ok(true);
        }
    }
    Ok(false)
}
