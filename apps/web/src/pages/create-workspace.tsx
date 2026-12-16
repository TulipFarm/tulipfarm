import { useSearch } from '@tanstack/react-router';
import { authClient } from '@/lib/auth';
import { GuidedOnboarding } from '@/features/onboarding/guided-onboarding';
import { useWorkspaceChanges } from '@/features/workspaces/changes';

export function CreateWorkspacePage() {
  const { data: session } = authClient.useSession();
  const { redirect } = useSearch({ from: '/create-workspace' });
  return session ? <SignedInCreateWorkspace redirectAfter={redirect} /> : <GuidedOnboarding mode="fresh-user" />;
}

function SignedInCreateWorkspace({ redirectAfter }: { redirectAfter: string | undefined }) {
  const changes = useWorkspaceChanges();
  return <GuidedOnboarding mode="new-workspace" redirectAfter={redirectAfter} onWorkspaceCreated={changes.changed} />;
}
