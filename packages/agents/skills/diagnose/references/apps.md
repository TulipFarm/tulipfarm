# Diagnosing Workspace Apps

## Inspection Sequence

1. Call `apps.list` to resolve `appId`, `slug`, `kind`, and role.
2. Call `apps.status(appId)` to inspect draft state, revision, live release, edge status, latest build status, file inventory, and Data Views (`blockers`, `actions`, `parameters`, `fields`).
3. Call `apps.builds(appId)` to inspect recent build history and truncated build failure messages.
4. Call `apps.files.list(appId)` and `apps.files.read(appId, path)` on `app.json` and failing source files cited in the build error.

## Common Root Causes & Remediations

- **Build or recipe failure**: Cite the exact build ID, commit, failure code, and message from `apps.builds`, plus the offending line from `apps.files.read`. Load `app-authoring` and use `apps.code.run` (or targeted `apps.files.write` for a trivial fix) to repair and rebuild.
- **Blocked Data View**: `apps.status` shows a Data View with non-empty `blockers` (for example, awaiting human approval or invalid table field). Explain the exact blocker. Fix `not-approved` with `apps.data.share`, then `apps.data.approve`, when the person has that access: an app editor shares, and a workspace admin approves (in Auto permission mode, an admin's own share is approved at once). On `waiting-approval`, ask the person and call the tool again after they say yes.
- **Data View 401 / 403 at runtime**: Verify the app forwards `TulipFarm-Request` header inside an active visitor request (`401` means outside request) and that the Data View allows the requested action/fields (`403`).
- **Draft built but not live**: `draft` is `built` while `live` is null or on an older release. Explain that the user needs to publish the new build explicitly.
