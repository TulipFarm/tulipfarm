ALTER TABLE app.users ADD COLUMN IF NOT EXISTS max_workspaces integer;
ALTER TABLE app.users DROP CONSTRAINT IF EXISTS users_max_workspaces_nonnegative;
ALTER TABLE app.users ADD CONSTRAINT users_max_workspaces_nonnegative CHECK (max_workspaces IS NULL OR max_workspaces >= 0);
