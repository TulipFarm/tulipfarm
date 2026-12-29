ALTER TABLE {{schema}}.tf_agent_plans
  ADD COLUMN document_pdf_request uuid,
  ADD COLUMN document_pdf_dispatched_at timestamptz,
  ADD COLUMN document_pdf_error text CHECK (document_pdf_error IN ('render','too-large','quota','files')),
  ADD CONSTRAINT tf_agent_plans_pdf_request CHECK (
    document_pdf_request IS NULL AND document_pdf_dispatched_at IS NULL OR
    document_pdf_request IS NOT NULL AND document_pdf_error IS NULL
  );
CREATE INDEX tf_agent_plans_pdf_requests ON {{schema}}.tf_agent_plans (document_pdf_dispatched_at)
  WHERE document_pdf_request IS NOT NULL;
GRANT UPDATE (document_pdf_request, document_pdf_dispatched_at, document_pdf_error) ON {{schema}}.tf_agent_plans TO {{runtime}};

UPDATE {{schema}}.tf_agent_plan_documents SET status = 'ready', error = NULL
WHERE status = 'failed' AND error <> 'render' AND html_object_key IS NOT NULL;
