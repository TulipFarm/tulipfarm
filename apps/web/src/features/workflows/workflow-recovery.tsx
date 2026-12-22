import type { z } from 'zod';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import type { workflowSchema } from '@tulipfarm/workflows/contracts';
import { formatWorkflowTime } from './format-time';

type Recovery = NonNullable<z.infer<typeof workflowSchema>['recovery']>;

const waitingRuns = (count: number) =>
  count === 1 ? '1 run is waiting' : `${count.toLocaleString()} runs are waiting`;

export function recoveryMessage(recovery: Recovery) {
  if (recovery.status === 'catching-up')
    return {
      title: 'Catching up',
      text: `The problem is fixed. ${waitingRuns(recovery.waiting)} and will finish in order.`,
    };
  if (recovery.status === 'recovered') return null;
  const waiting = recovery.waiting ? ` ${waitingRuns(recovery.waiting)}.` : '';
  const next = recovery.nextAttemptAt ? ` Next try: ${formatWorkflowTime(recovery.nextAttemptAt)}.` : '';
  return recovery.errorCode?.startsWith('http-')
    ? {
        title: 'A service this workflow uses is not responding',
        text: `TulipFarm keeps trying and will continue when it responds. You do not need to do anything.${waiting}${next}`,
      }
    : {
        title: 'TulipFarm has a problem running this workflow',
        text: `TulipFarm keeps trying and will continue when it is fixed. You do not need to do anything.${waiting}${next}`,
      };
}

export function WorkflowRecoveryNotice({
  recovery,
  openRun,
}: {
  recovery: Recovery;
  openRun: (runId: string) => void;
}) {
  const message = recoveryMessage(recovery);
  return (
    <>
      {message && (
        <Alert role="status">
          <AlertTitle>{message.title}</AlertTitle>
          <AlertDescription>{message.text}</AlertDescription>
        </Alert>
      )}
      {recovery.check.length > 0 && (
        <Alert>
          <AlertTitle>
            {recovery.check.length === 1 ? 'Check 1 run' : `Check ${recovery.check.length.toLocaleString()} runs`}
          </AlertTitle>
          <AlertDescription>
            <div className="space-y-3">
              <p>
                These runs may have already sent something or changed data, so TulipFarm did not repeat them. Check the
                result before you retry.
              </p>
              <div className="flex flex-wrap gap-2">
                {recovery.check.slice(0, 5).map((run, index) => (
                  <Button key={run.runId} size="sm" variant="outline" onClick={() => openRun(run.runId)}>
                    {recovery.check.length === 1 ? 'Open run' : `Open run ${index + 1}`}
                  </Button>
                ))}
              </div>
            </div>
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}
