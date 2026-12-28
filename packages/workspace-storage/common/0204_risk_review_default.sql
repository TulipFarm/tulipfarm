UPDATE {{schema}}.tf_action_review SET mode = 'risk'
  WHERE id = 1 AND mode = 'auto' AND revision = 0
    AND NOT EXISTS (SELECT 1 FROM {{schema}}.tf_provisioning);
