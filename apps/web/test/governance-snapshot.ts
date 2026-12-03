export function governanceSnapshot({
  resources,
  tables = resources ?? [],
  members = [],
  teams = [],
  directory,
  tableTeamIds = [],
  grants = [],
  ...rest
}) {
  return {
    ...rest,
    members,
    directory: directory ?? members.map(({ id, name, email }) => ({ id, name, email, image: null })),
    teams: teams.map(team => ({ managerIds: [], canManage: false, canLeave: true, ...team })),
    tableTeamIds,
    tables,
    grants,
  };
}
