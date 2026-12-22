CREATE TABLE app.event_waits (
  workspace_id uuid NOT NULL REFERENCES app.workspaces(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('chat','task')),
  objective_id uuid NOT NULL,
  provider text NOT NULL,
  resource text NOT NULL,
  revision text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(workspace_id,kind,objective_id)
);
CREATE INDEX event_waits_resource ON app.event_waits(provider,resource,expires_at);
CREATE INDEX event_waits_expiry ON app.event_waits(expires_at);
CREATE TABLE app.event_wait_deliveries (
  workspace_id uuid NOT NULL,
  kind text NOT NULL,
  objective_id uuid NOT NULL,
  delivery_id text NOT NULL,
  PRIMARY KEY(workspace_id,kind,objective_id,delivery_id),
  FOREIGN KEY(workspace_id,kind,objective_id) REFERENCES app.event_waits ON DELETE CASCADE
);
REVOKE ALL ON app.event_waits,app.event_wait_deliveries FROM PUBLIC;
