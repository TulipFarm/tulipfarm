DROP TRIGGER compare_referral_addresses ON app.referrals;
DROP FUNCTION app.compare_referral_addresses();
DROP INDEX app.referrals_unfinished;

ALTER TABLE app.referrals
  DROP CONSTRAINT referrals_reviewed_check,
  DROP CONSTRAINT referrals_reward_status_check;

UPDATE app.referrals SET reward_status = 'pending' WHERE reward_status IN ('review', 'approved');

ALTER TABLE app.referrals
  DROP COLUMN review_notified_at,
  DROP COLUMN reviewed_at,
  DROP COLUMN reviewed_by,
  ADD COLUMN addresses text[] NOT NULL DEFAULT '{}',
  ADD COLUMN same_company boolean,
  ADD COLUMN checked_at timestamptz,
  ADD COLUMN decline_reason text;

UPDATE app.referrals SET decline_reason = 'manual' WHERE reward_status = 'declined';

ALTER TABLE app.referrals
  ADD CONSTRAINT referrals_reward_status_check
    CHECK (reward_status IN ('pending', 'declined', 'expired', 'limit', 'paid')),
  ADD CONSTRAINT referrals_decline_reason_check
    CHECK ((reward_status = 'declined') = (decline_reason IS NOT NULL));

CREATE INDEX referrals_unfinished ON app.referrals (referrer_user_id)
  WHERE reward_status = 'pending' OR (reward_status = 'paid' AND kind = 'link' AND bonus_paid_at IS NULL);

CREATE FUNCTION app.record_referral_addresses() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  NEW.addresses := ARRAY(
    SELECT unnest(OLD.addresses)
    UNION
    SELECT encode(sha256(convert_to(NEW.referrer_user_id::text || ' ' || s.ip_address, 'UTF8')), 'hex')
    FROM app.sessions s WHERE s.user_id = NEW.referred_user_id AND s.ip_address <> ''
  );
  NEW.shares_address := COALESCE(OLD.shares_address, false) OR EXISTS (
    SELECT 1 FROM app.sessions s
    WHERE s.user_id = NEW.referrer_user_id AND s.ip_address <> ''
      AND encode(sha256(convert_to(NEW.referrer_user_id::text || ' ' || s.ip_address, 'UTF8')), 'hex')
        = ANY (NEW.addresses)
  );
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.record_referral_addresses() FROM PUBLIC;
CREATE TRIGGER record_referral_addresses BEFORE UPDATE OF checked_at ON app.referrals
FOR EACH ROW EXECUTE FUNCTION app.record_referral_addresses();

CREATE OR REPLACE FUNCTION app.forget_teammate_referral() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM app.referrals
  WHERE referred_user_id = OLD.id AND kind = 'teammate' AND reward_status = 'pending';
  UPDATE app.referrals SET addresses = '{}' WHERE referred_user_id = OLD.id;
  RETURN NULL;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'tulipfarm') THEN
    REVOKE UPDATE (reward_status) ON app.referrals FROM tulipfarm;
  END IF;
END $$;
