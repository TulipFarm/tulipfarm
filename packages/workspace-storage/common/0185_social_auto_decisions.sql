ALTER TABLE {{schema}}.tf_social_decisions
  ALTER COLUMN decider_membership_id DROP NOT NULL,
  ADD CONSTRAINT tf_social_decisions_reject_decider CHECK (decision = 'approve' OR decider_membership_id IS NOT NULL);
