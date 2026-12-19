DO $$
DECLARE
  target regclass;
BEGIN
  FOR target IN
    SELECT oid FROM pg_class
    WHERE oid IN ('app.discovery_candidates'::regclass, 'app.discovery_coverage'::regclass)
      AND relowner = to_regrole('tulipfarm')
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON %s TO tulipfarm', target);
  END LOOP;
END $$;
