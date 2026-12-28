import { useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { z } from 'zod';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@tulipfarm/sprout/alert-dialog';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { CodeBlock } from '@tulipfarm/sprout/code-block';
import { webhookKeyIssuedSchema, type workflowSchema } from '@tulipfarm/workflows/contracts';
import { apiOrigin } from '@/lib/auth';
import { workflowRequest, WorkflowRequestError } from '@/features/workflows/api';
import { useWorkflowChanges } from '@/features/workflows/queries';
import { triggerName } from '@/features/workflows/triggers';
import {
  webhookCurl,
  webhookInstructions,
  webhookPayload,
  webhookStatus,
  type WebhookMode,
} from '@/features/workflows/webhook-status';
import { workspaceRoute } from '@/router';

type Workflow = z.infer<typeof workflowSchema>;
type KeyCommand = { commandId: string; expectedGeneration: number; mode: WebhookMode };

const settledFailure = (failure: unknown) =>
  failure instanceof WorkflowRequestError && failure.status < 500 && ![408, 429].includes(failure.status);

function failureMessage(failure: unknown, action: 'key' | 'test') {
  if (!settledFailure(failure))
    return action === 'key'
      ? "TulipFarm couldn't confirm that the key was created. Try again."
      : "TulipFarm couldn't confirm that the test event was sent. Try again.";
  const { status, code } = failure as WorkflowRequestError;
  if ([401, 403, 404].includes(status)) return 'Your access changed. Open the workflow to check your access.';
  if (code === 'stale-generation') return 'This workflow changed. Check its current state, then try again.';
  if (code === 'limit-reached') return 'This workflow reached its run limit. Try again later.';
  return action === 'key'
    ? 'The key was not created. Try again, or open the workflow settings.'
    : 'The test event was not sent. Try again, or open the workflow to check its status.';
}

export function WorkflowWebhookDetails({ workflow, triggerId }: { workflow: Workflow; triggerId: string }) {
  const { workspace } = workspaceRoute.useRouteContext();
  const changes = useWorkflowChanges();
  const [busy, setBusy] = useState<'key' | 'test' | null>(null);
  const [error, setError] = useState('');
  const [issued, setIssued] = useState<{ key: string | null } | null>(null);
  const [testRun, setTestRun] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const keyCommand = useRef<KeyCommand | null>(null);
  const testRequest = useRef<string | null>(null);
  const status = webhookStatus(workflow, triggerId);
  const trigger = workflow.definition.triggers.find(item => item.id === triggerId);
  const payload = webhookPayload(workflow, triggerId);
  const mode = status.mode ?? 'bearer';
  const path = `/workspaces/${workspace.id}/workflows/${workflow.id}/triggers/${triggerId}`;
  const url = `${apiOrigin}/v1${path}/webhook`;
  const params = { workspaceSlug: workspace.slug, workflowId: workflow.id };
  const triggerOn = workflow.triggers.find(item => item.id === triggerId)?.enabled === true;
  const testReason =
    !workflow.enabled || !status.active
      ? 'Activate the workflow to send a test event.'
      : !triggerOn
        ? 'Switch this trigger on to send a test event.'
        : null;

  async function run(action: 'key' | 'test', send: () => Promise<void>, settle: () => void) {
    if (busy) return;
    setBusy(action);
    setError('');
    try {
      await send();
      settle();
    } catch (failure) {
      setError(failureMessage(failure, action));
      if (settledFailure(failure)) {
        settle();
        await changes.saved(workflow.id);
      }
    } finally {
      setBusy(null);
    }
  }

  const createKey = () =>
    run(
      'key',
      async () => {
        keyCommand.current ??= {
          commandId: crypto.randomUUID(),
          expectedGeneration: workflow.generation,
          mode,
        };
        const result = webhookKeyIssuedSchema.parse(
          await workflowRequest(`${path}/webhook-key`, 'PUT', keyCommand.current),
        );
        setIssued({ key: result.key });
        await changes.saved(workflow.id);
      },
      () => {
        keyCommand.current = null;
      },
    );

  const sendTest = () =>
    run(
      'test',
      async () => {
        testRequest.current ??= crypto.randomUUID();
        const result = z
          .object({ runId: z.string() })
          .parse(await workflowRequest(`${path}/webhook-test`, 'POST', { requestId: testRequest.current }));
        setTestRun(result.runId);
      },
      () => {
        testRequest.current = null;
      },
    );

  const title = trigger ? triggerName(trigger) : 'Webhook';
  return (
    <section aria-label={`Webhook details for ${title}`} className="space-y-3 rounded-lg border border-border p-3">
      <AlertDialog open={confirmReplace} onOpenChange={setConfirmReplace}>
        <AlertDialogContent>
          <AlertDialogTitle>Replace the webhook key?</AlertDialogTitle>
          <AlertDialogDescription>
            {status.rotation
              ? 'The current key keeps working for 24 hours. Update every sender to the new key before then.'
              : 'The current key stops working at once. Senders fail until you give them the new key.'}
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep current key</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmReplace(false);
                void createKey();
              }}
            >
              Replace key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        <Badge variant={status.receiving ? 'success' : 'warning'}>
          {status.receiving ? 'Receiving' : 'Not receiving'}
        </Badge>
      </div>
      <p className="text-sm text-muted-foreground">{status.endpoint}</p>
      <CodeBlock code={url} filename="Webhook URL" lineNumbers={false} wrap />
      {issued?.key ? (
        <div className="space-y-1">
          <CodeBlock code={issued.key} filename="Webhook key" lineNumbers={false} wrap />
          <p role="status" className="text-sm text-muted-foreground">
            Copy this key now. It is shown only once, and it is not saved in this chat.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {(issued || status.configured) && (
            <p className="text-sm text-muted-foreground">
              {issued
                ? 'An earlier attempt already created this key, so it can’t be shown. Replace it to get one you can copy.'
                : 'A key is already set. It can’t be shown again.'}
            </p>
          )}
          {mode === 'stripe' ? (
            <Button
              variant="outline"
              nativeButton={false}
              render={<Link to="/$workspaceSlug/workflows/$workflowId" params={params} search={{ view: 'settings' }} />}
            >
              Change Stripe signing secret
            </Button>
          ) : (
            <Button
              variant={status.configured ? 'outline' : 'default'}
              pendingLabel="Creating key..."
              state={
                busy === 'key'
                  ? { kind: 'busy' }
                  : !status.active
                    ? { kind: 'blocked', reason: 'Activate the workflow to create its key.' }
                    : { kind: 'ready' }
              }
              onClick={() => (status.configured ? setConfirmReplace(true) : void createKey())}
            >
              {status.configured ? 'Replace key' : 'Create key'}
            </Button>
          )}
        </div>
      )}
      <CodeBlock
        code={webhookCurl(url, payload, mode, workflow.definition.steps)}
        filename="curl example"
        lineNumbers={false}
      />
      <p className="text-sm text-muted-foreground">
        Set TULIPFARM_WEBHOOK_KEY to your key before you run the example. {webhookInstructions(payload, mode)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          pendingLabel="Sending test event..."
          state={
            busy === 'test'
              ? { kind: 'busy' }
              : testReason
                ? { kind: 'blocked', reason: testReason }
                : { kind: 'ready' }
          }
          onClick={() => void sendTest()}
        >
          Send test event
        </Button>
        {testRun && (
          <Button
            variant="ghost"
            nativeButton={false}
            render={
              <Link
                to="/$workspaceSlug/workflows/$workflowId"
                params={params}
                search={{ view: 'runs', run: testRun }}
              />
            }
          >
            Open test run
          </Button>
        )}
      </div>
      <p role={testRun ? 'status' : undefined} className="text-sm text-muted-foreground">
        {testRun
          ? 'Test event sent. The run started with sample values.'
          : 'A test event starts a real run with sample values, so its messages and changes are real.'}
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
