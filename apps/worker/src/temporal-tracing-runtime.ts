import { inWorkflowContext } from '@temporalio/workflow';

if (inWorkflowContext()) {
  Object.assign(globalThis, {
    performance: {
      timeOrigin: Date.now(),
      now() {
        return Date.now() - this.timeOrigin;
      },
    },
    window: globalThis,
  });
}
