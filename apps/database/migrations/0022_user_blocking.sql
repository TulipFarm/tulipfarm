ALTER TABLE app.users ADD COLUMN IF NOT EXISTS blocked_at timestamptz;
ALTER TABLE app.users ADD COLUMN IF NOT EXISTS blocked_reason text;
