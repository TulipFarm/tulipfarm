import type { CapabilitySubject, WorkspaceCapability } from '@tulipfarm/workspaces/governance-contracts';
import { everyoneLabel, teamLabel, workspaceAdminsLabel } from '@/features/governance/team-labels';

export type CapabilityMeta = {
  id: WorkspaceCapability;
  label: string;
  description: string;
  group: 'create' | 'manage';
};

export function formatCapabilitySubjects(
  subjects: readonly CapabilitySubject[],
  teams: ReadonlyMap<string, string>,
  members: ReadonlyMap<string, string>,
): string {
  if (subjects.some(subject => subject.kind === 'everyone')) return everyoneLabel;
  if (subjects.length === 0 || (subjects.length === 1 && subjects[0]?.kind === 'admins')) return workspaceAdminsLabel;
  const labels = subjects.map(subject => {
    if (subject.kind === 'admins') return workspaceAdminsLabel;
    if (subject.kind === 'everyone') return everyoneLabel;
    if (subject.kind === 'team') {
      const name = teams.get(subject.id);
      return name ? teamLabel(name) : 'Team';
    }
    return members.get(subject.id) ?? 'Member';
  });
  return labels.join(', ');
}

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
