import { useSearch } from '@tanstack/react-router';
import { authClient } from '@/lib/auth';
import { GuidedOnboarding } from '@/features/onboarding/guided-onboarding';
import { useWorkspaceChanges } from '@/features/workspaces/changes';

export function CreateWorkspacePage() {
  const { data: session } = authClient.useSession();
  const { redirect, prompt } = useSearch({ from: '/create-workspace' });
  return session ? (
    <SignedInCreateWorkspace redirectAfter={redirect} prompt={prompt ?? null} />
  ) : (
    <GuidedOnboarding mode="fresh-user" initialPrompt={prompt ?? null} />
  );
}

function SignedInCreateWorkspace({
  redirectAfter,
  prompt,
}: {
  redirectAfter: string | undefined;
  prompt: string | null;
}) {
  const changes = useWorkspaceChanges();
  return (
    <GuidedOnboarding
      mode="new-workspace"
      initialPrompt={prompt}
      redirectAfter={redirectAfter}
      onWorkspaceCreated={changes.changed}
    />
  );
}
