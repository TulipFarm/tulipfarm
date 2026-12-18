UPDATE users
SET canonical_email = NULL
WHERE canonical_email IS NOT NULL
  AND canonical_email <> (
    SELECT CASE
      WHEN split_part(lower(users.email), '@', 2) IN ('gmail.com', 'googlemail.com')
        AND replace(split_part(split_part(lower(users.email), '@', 1), '+', 1), '.', '') <> ''
        THEN replace(split_part(split_part(lower(users.email), '@', 1), '+', 1), '.', '') || '@gmail.com'
      WHEN split_part(lower(users.email), '@', 2) IN (
        'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
        'icloud.com', 'me.com', 'mac.com',
        'proton.me', 'protonmail.com', 'fastmail.com'
      ) AND split_part(split_part(lower(users.email), '@', 1), '+', 1) <> ''
        THEN split_part(split_part(lower(users.email), '@', 1), '+', 1) || '@' || split_part(lower(users.email), '@', 2)
      ELSE lower(users.email)
    END
  );

UPDATE users
SET canonical_email = ranked.canonical
FROM (
  SELECT id, canonical, row_number() OVER (PARTITION BY canonical ORDER BY created_at, id) AS position
  FROM users
  CROSS JOIN LATERAL (SELECT lower(email) AS email) address
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN split_part(address.email, '@', 2) IN ('gmail.com', 'googlemail.com')
        AND replace(split_part(split_part(address.email, '@', 1), '+', 1), '.', '') <> ''
        THEN replace(split_part(split_part(address.email, '@', 1), '+', 1), '.', '') || '@gmail.com'
      WHEN split_part(address.email, '@', 2) IN (
        'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
        'icloud.com', 'me.com', 'mac.com',
        'proton.me', 'protonmail.com', 'fastmail.com'
      ) AND split_part(split_part(address.email, '@', 1), '+', 1) <> ''
        THEN split_part(split_part(address.email, '@', 1), '+', 1) || '@' || split_part(address.email, '@', 2)
      ELSE address.email
    END AS canonical
  ) key
) ranked
WHERE users.id = ranked.id
  AND ranked.position = 1
  AND users.canonical_email IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM users holder WHERE holder.canonical_email = ranked.canonical
  );
