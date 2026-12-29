ALTER TABLE app.referrals
  ADD COLUMN shares_address boolean,
  ADD COLUMN review_notified_at timestamptz,
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN reviewed_by text,
  DROP CONSTRAINT referrals_reward_status_check,
  ADD CONSTRAINT referrals_reward_status_check
    CHECK (reward_status IN ('pending', 'review', 'approved', 'declined', 'paid', 'limit')),
  ADD CONSTRAINT referrals_reviewed_check
    CHECK ((reviewed_at IS NULL) = (reviewed_by IS NULL)
      AND (reward_status NOT IN ('approved', 'declined') OR reviewed_at IS NOT NULL));

UPDATE app.referrals SET reward_status = 'pending'
WHERE reward_status = 'limit' AND kind = 'link' AND bonus_paid_at IS NULL;

DROP INDEX app.referrals_unfinished;
CREATE INDEX referrals_unfinished ON app.referrals (id)
  WHERE reward_status IN ('pending', 'review', 'approved') OR (kind = 'link' AND bonus_paid_at IS NULL);

CREATE FUNCTION app.compare_referral_addresses() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  NEW.shares_address := EXISTS (
    SELECT 1 FROM app.sessions a JOIN app.sessions b ON b.ip_address = a.ip_address
    WHERE a.user_id = NEW.referred_user_id AND b.user_id = NEW.referrer_user_id AND a.ip_address <> ''
  );
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.compare_referral_addresses() FROM PUBLIC;
CREATE TRIGGER compare_referral_addresses BEFORE UPDATE OF reward_status ON app.referrals
FOR EACH ROW WHEN (NEW.reward_status = 'review' AND OLD.reward_status = 'pending')
EXECUTE FUNCTION app.compare_referral_addresses();

CREATE OR REPLACE FUNCTION app.forget_teammate_referral() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM app.referrals
  WHERE referred_user_id = OLD.id AND kind = 'teammate' AND reward_status IN ('pending', 'review', 'approved');
  RETURN NULL;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tulipfarm') THEN
    GRANT UPDATE (reward_status, reviewed_at, reviewed_by) ON app.referrals TO tulipfarm;
  END IF;
END $$;
