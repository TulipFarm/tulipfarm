import { useEffect, useState } from 'react';
import { Button } from '@tulipfarm/sprout/button';
import { CheckboxField } from '@tulipfarm/sprout/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@tulipfarm/sprout/select';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { reviewActions } from '@tulipfarm/workspaces/action-review-contracts';
import { actionReviewApi, type ReviewAction, type ReviewMode, type ReviewSettings } from './action-review-api';
import { useAssistantName } from '@/features/chat/bud-context';
import './action-review.css';

const permissionModes: { value: ReviewMode; label: string; description: string }[] = [
  {
    value: 'auto',
    label: 'Auto',
    description: 'Your assistant saves changes, runs code and uses connected apps without asking.',
  },
  {
    value: 'risk',
    label: 'Ask for risky actions',
    description: 'Your assistant asks before it deletes, sends or shares. It makes everyday changes without asking.',
  },
  { value: 'ask', label: 'Ask for permissions', description: 'Your assistant asks before the changes you choose.' },
];

const actionLabels: Record<ReviewAction, string> = {
  'create-table': 'Creating a table',
  'create-agent': 'Creating an agent',
  'create-skill': 'Creating a skill',
  'create-workflow': 'Creating a workflow',
  'create-row': 'Adding a row',
  'update-row': 'Updating a row',
  'delete-row': 'Deleting a row',
};

export function ActionReviewSettings({ workspaceId, admin }: { workspaceId: string; admin: boolean }) {
  const assistantName = useAssistantName();
  const [saved, setSaved] = useState<ReviewSettings | null>(null);
  const [mode, setMode] = useState<ReviewMode>('auto');
  const [actions, setActions] = useState<ReviewAction[]>([]);
  const [notice, setNotice] = useState('');
  const [needsReload, setNeedsReload] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  function fill(value: ReviewSettings) {
    setSaved(value);
    setMode(value.mode === 'legacy' ? 'auto' : value.mode);
    setActions(value.actions);
  }
  useEffect(() => {
    const controller = new AbortController();
    setSaved(null);
    setNotice('');
    setNeedsReload(false);
    void actionReviewApi(workspaceId)
      .read(controller.signal)
      .then(value => {
        if (!controller.signal.aborted) fill(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setNotice('Couldn’t load review settings.');
          setNeedsReload(true);
        }
      });
    return () => controller.abort();
  }, [workspaceId, reload]);
  async function submit() {
    if (!admin || busy || !saved) return;
    setBusy(true);
    setNotice('');
    setNeedsReload(false);
    try {
      fill(await actionReviewApi(workspaceId).save(saved, mode, actions));
      setNotice('Workspace review settings saved.');
    } catch {
      setNotice('Couldn’t confirm this change. Reload the saved settings before trying again.');
      setNeedsReload(true);
    } finally {
      setBusy(false);
    }
  }
  const unchanged =
    saved?.mode === mode &&
    actions.length === saved.actions.length &&
    actions.every(action => saved.actions.includes(action));
  const active = permissionModes.find(({ value }) => value === saved?.mode)?.label ?? 'No choice saved yet';
  return (
    <SettingsGroup title="Permissions" titleId="action-review-heading">
      {saved ? (
        <>
          <SettingsRow
            label="Permission mode"
            description={
              saved.mode === 'legacy'
                ? 'Auto is preselected but isn’t active. This workspace keeps its current behavior until an admin saves a choice.'
                : `Choose when ${assistantName} asks before making changes.`
            }
          >
            {admin && saved.canManage ? (
              <Select
                value={mode}
                disabled={busy}
                items={permissionModes}
                onValueChange={value => {
                  if (value === null) return;
                  setMode(value);
                  setNotice('');
                }}
              >
                <SelectTrigger aria-label="Permission mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end" alignItemWithTrigger={false} data-permission-menu="">
                  <SelectGroup>
                    <SelectLabel>Permissions · This workspace</SelectLabel>
                    {permissionModes.map(({ value, label, description }) => (
                      <SelectItem key={value} value={value} label={label}>
                        <span className="grid gap-0.5 py-1">
                          <span className="font-medium">{label}</span>
                          <span className="text-sm text-muted-foreground">{description}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            ) : (
              <span>{active}</span>
            )}
          </SettingsRow>
          {admin && saved.canManage && (
            <>
              {(mode !== 'auto' || saved.mode !== 'auto') && (
                <div className="space-y-3 p-4">
                  {mode === 'ask' && (
                    <>
                      <div role="group" aria-labelledby="bud-review-actions" className="grid gap-3">
                        <p id="bud-review-actions" className="text-sm font-medium">
                          Ask before
                        </p>
                        {reviewActions.map(action => (
                          <CheckboxField
                            key={action}
                            id={`bud-review-${action}`}
                            label={actionLabels[action]}
                            checked={actions.includes(action)}
                            disabled={busy}
                            onCheckedChange={checked => {
                              setActions(checked ? [...actions, action] : actions.filter(item => item !== action));
                              setNotice('');
                            }}
                          />
                        ))}
                      </div>
                      <p className="text-sm text-muted-foreground">
                        These choices can’t cover running code or using connected apps.
                      </p>
                      {!actions.length && <p className="text-sm">Choose at least one action to save.</p>}
                    </>
                  )}
                  <Button
                    disabled={busy || unchanged || (mode === 'ask' && !actions.length)}
                    onClick={() => void submit()}
                  >
                    {busy ? 'Saving…' : 'Save'}
                  </Button>
                </div>
              )}
            </>
          )}
          {!(admin && saved.canManage) && saved.mode === 'ask' && <p className="p-4 text-sm">{saved.interpretation}</p>}
        </>
      ) : (
        !notice && <p role="status">Loading review settings…</p>
      )}
      {notice && (
        <div className="space-y-2 p-4">
          <p role="status">{notice}</p>
          {needsReload && (
            <Button variant="outline" disabled={busy} onClick={() => setReload(previous => previous + 1)}>
              Reload saved settings
            </Button>
          )}
        </div>
      )}
    </SettingsGroup>
  );
}
