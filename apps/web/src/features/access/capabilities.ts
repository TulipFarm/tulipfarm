import type {
  CapabilitySubject,
  ResourceAccessKind,
  WorkspaceCapability,
} from '@tulipfarm/workspaces/governance-contracts';

export type CapabilityMeta = {
  id: WorkspaceCapability;
  label: string;
  description: string;
  group: 'create' | 'manage';
};

export const workspaceCapabilityList: readonly CapabilityMeta[] = [
  {
    id: 'tables.create',
    label: 'Create tables',
    description: 'Create new tables and define schemas in the workspace.',
    group: 'create',
  },
  {
    id: 'agents.create',
    label: 'Create agents & skills',
    description: 'Build and publish workspace agents and reusable skills.',
    group: 'create',
  },
  {
    id: 'workflows.create',
    label: 'Create workflows',
    description: 'Create and schedule automated workflows.',
    group: 'create',
  },
  {
    id: 'files.create',
    label: 'Upload & manage files',
    description: 'Create folders and upload files to shared workspace storage.',
    group: 'create',
  },
  {
    id: 'integrations.manage',
    label: 'Manage integrations',
    description: 'Connect and configure third-party integrations.',
    group: 'manage',
  },
  {
    id: 'secrets.manage',
    label: 'Manage secrets',
    description: 'Create, rotate, and share workspace API keys and secrets.',
    group: 'manage',
  },
  {
    id: 'members.manage',
    label: 'Manage members & teams',
    description: 'Invite people, manage teams, and edit workspace roles.',
    group: 'manage',
  },
  {
    id: 'settings.manage',
    label: 'Manage workspace settings',
    description: 'Update workspace profile, billing, and security defaults.',
    group: 'manage',
  },
];

export const resourceKindLabels: Record<ResourceAccessKind, string> = {
  table: 'Table',
  file: 'File',
  agent: 'Agent',
  workflow: 'Workflow',
  secret: 'Secret',
};

export function formatCapabilitySubjects(
  subjects: readonly CapabilitySubject[],
  teamNames: ReadonlyMap<string, string>,
  memberNames: ReadonlyMap<string, string>,
): string {
  if (subjects.some(subject => subject.kind === 'everyone')) return 'Everyone';
  const labels = subjects.map(subject => {
    if (subject.kind === 'admins') return 'Admins';
    if (subject.kind === 'team') return teamNames.get(subject.id) ?? 'Team';
    if (subject.kind === 'member') return memberNames.get(subject.id) ?? 'Member';
    return 'Everyone';
  });
  if (!labels.length) return 'Admins';
  if (labels.length === 1 && labels[0] === 'Admins') return 'Admins only';
  return labels.join(', ');
}
