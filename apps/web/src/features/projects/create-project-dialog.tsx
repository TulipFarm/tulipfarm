import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { workspaceRoute } from '@/router';
import { Button } from '@tulipfarm/sprout/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@tulipfarm/sprout/dialog';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { WriteFeedback } from '@/features/tables/feedback';
import { useTableWrite } from '@/features/tables/use-table-write';
import type { ProjectApi } from './api';
import { useProjectChanges } from './queries';

export function CreateProjectDialog({
  api,
  open,
  onOpenChange,
}: {
  api: ProjectApi;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { workspaceSlug } = workspaceRoute.useParams();
  const navigate = useNavigate();
  const changed = useProjectChanges();
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [id, setId] = useState(() => crypto.randomUUID());
  const write = useTableWrite(
    async (input: { id: string; name: string; instructions: string }) => {
      const project = await api.create(input.id, input.name);
      if (input.instructions) {
        await api.edit(project.id, {
          expectedRevision: project.revision,
          name: project.name,
          instructions: input.instructions,
          archived: false,
        });
      }
      void changed(project.id);
      return project;
    },
    project => {
      setName('');
      setInstructions('');
      setId(crypto.randomUUID());
      onOpenChange(false);
      void navigate({ to: '/$workspaceSlug/projects/$projectId', params: { workspaceSlug, projectId: project.id } });
    },
  );
  const busy = write.state.kind === 'sending';
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!busy) {
          onOpenChange(next);
          write.reset();
        }
      }}
    >
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>
            You become its manager. You can add members and files after creating the project.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={event => {
            event.preventDefault();
            if (!busy && name.trim()) void write.submit({ id, name: name.trim(), instructions: instructions.trim() });
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="project-name">Project name</Label>
            <Input
              id="project-name"
              autoFocus
              value={name}
              maxLength={160}
              required
              disabled={busy}
              placeholder="For example, Spring launch"
              onChange={event => setName(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="project-instructions">Instructions (optional)</Label>
            <Textarea
              id="project-instructions"
              value={instructions}
              rows={3}
              disabled={busy}
              placeholder="Shared guidance, goals, or tone every chat in this project should follow…"
              onChange={event => setInstructions(event.target.value)}
            />
          </div>
          <WriteFeedback
            state={write.state}
            checkStatus={() => void changed()}
            retry={input => void write.submit(input)}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !name.trim()} aria-busy={busy}>
              Create project
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
