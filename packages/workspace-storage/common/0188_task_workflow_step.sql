CREATE INDEX tf_workflow_steps_task ON {{schema}}.tf_workflow_steps USING hash ((output->>'taskId'));
