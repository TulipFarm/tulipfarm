DROP TABLE app.operation_drafts;
DROP TABLE app.operation_preview_usage;
UPDATE app.onboarding_drafts SET details = details - 'operation' WHERE details ? 'operation';
