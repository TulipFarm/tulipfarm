export const workspaceAdminsLabel = 'Admin';
export const everyoneLabel = 'Everyone';

export const teamLabel = (name: string) =>
  name === '_admin' ? workspaceAdminsLabel : name === '_everyone' ? everyoneLabel : name;
