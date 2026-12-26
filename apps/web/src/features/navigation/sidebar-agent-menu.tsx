import { useMemo, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  ChatAddIcon,
  DeleteIcon,
  EditIcon,
  EyeIcon,
  EyeOffIcon,
  MoreIcon,
  PinIcon,
  PinOffIcon,
  RefreshIcon,
} from '@tulipfarm/icons';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@tulipfarm/sprout/alert-dialog';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { agentApi } from '@/features/agents/api';
import { useAgentApi, useAgentDetail } from '@/features/agents/queries';
import { canEditAgent } from '@/features/agents/setup';
import { WriteFeedback } from '@/features/tables/feedback';
import { useTableWrite } from '@/features/tables/use-table-write';

export type SidebarAgent = { id: string; name: string };

export function SidebarAgentMenu({
  workspaceId,
  workspaceSlug,
  agent,
  pinned,
  hidden,
  onPin,
  onHide,
  onDelete,
  onNavigate,
}: {
  workspaceId: string;
  workspaceSlug: string;
  agent: SidebarAgent;
  pinned: boolean;
  hidden: boolean;
  onPin: (pinned: boolean) => void;
  onHide: (hidden: boolean) => void;
  onDelete: () => void;
  onNavigate: () => void;
}) {
  const [open, setOpen] = useState(false);
  const api = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const detail = useAgentDetail(api, agent.id, open);
  const capabilities = detail.state.kind === 'ready' ? detail.state.data.capabilities : [];
  const unavailable = detail.state.kind === 'error' || detail.state.kind === 'unavailable';
  const params = { workspaceSlug, agentId: agent.id };

  return (
    <span className="ongoing-agent-menu">
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger
          render={<Button variant="ghost" size="icon-xs" aria-label={`More actions for ${agent.name}`} />}
        >
          <MoreIcon size="sm" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent size="menu" side="bottom" align="end">
          <DropdownMenuGroup>
            <DropdownMenuItem
              render={<Link to="/$workspaceSlug/agents/$agentId" params={params} />}
              onClick={onNavigate}
            >
              <ChatAddIcon size="sm" aria-hidden="true" />
              New chat
            </DropdownMenuItem>
            {!hidden && (
              <DropdownMenuItem onClick={() => onPin(!pinned)}>
                {pinned ? <PinOffIcon size="sm" aria-hidden="true" /> : <PinIcon size="sm" aria-hidden="true" />}
                {pinned ? 'Unpin' : 'Pin'}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => onHide(!hidden)}>
              {hidden ? <EyeIcon size="sm" aria-hidden="true" /> : <EyeOffIcon size="sm" aria-hidden="true" />}
              {hidden ? 'Show in sidebar' : 'Hide from sidebar'}
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            {unavailable && (
              <DropdownMenuItem closeOnClick={false} onClick={() => void detail.refresh()}>
                <RefreshIcon size="sm" aria-hidden="true" />
                Could not load permissions. Retry
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              disabled={!canEditAgent(capabilities)}
              render={<Link to="/$workspaceSlug/agents/$agentId/edit" params={params} />}
              onClick={onNavigate}
            >
              <EditIcon size="sm" aria-hidden="true" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" disabled={!capabilities.includes('delete')} onClick={onDelete}>
              <DeleteIcon size="sm" aria-hidden="true" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

export function SidebarAgentDelete({
  workspaceId,
  workspaceSlug,
  agent,
  viewing,
  onClose,
}: {
  workspaceId: string;
  workspaceSlug: string;
  agent: SidebarAgent;
  viewing: boolean;
  onClose: () => void;
}) {
  const api = useAgentApi(workspaceId);
  const navigate = useNavigate();
  const write = useTableWrite(
    (id: string) => api.remove(id),
    () => {
      onClose();
      if (viewing) void navigate({ to: '/$workspaceSlug/agents', params: { workspaceSlug } });
    },
  );
  const sending = write.state.kind === 'sending';

  return (
    <AlertDialog
      open
      onOpenChange={open => {
        if (!open && !sending) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>Delete {agent.name}?</AlertDialogTitle>
        <AlertDialogDescription>
          This permanently deletes the agent, stops active runs, and archives its triggers.
        </AlertDialogDescription>
        <WriteFeedback state={write.state} checkStatus={onClose} retry={id => void write.submit(id)} />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={sending}>Keep agent</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            pendingLabel="Deleting agent…"
            state={
              sending
                ? { kind: 'busy' }
                : write.state.kind === 'uncertain'
                  ? { kind: 'blocked', reason: 'Check whether the agent was deleted before trying again.' }
                  : { kind: 'ready' }
            }
            onClick={() => void write.submit(agent.id)}
          >
            Delete agent
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
