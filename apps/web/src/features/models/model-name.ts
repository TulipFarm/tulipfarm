import { planModelNameFromId, planModelOfFamily } from '@tulipfarm/config/plan-models';

export function modelName(families: readonly { id: string; displayName: string }[] | undefined, id: string): string {
  const listed = families?.find(family => family.id === id)?.displayName;
  if (listed) return listed;
  const plan = planModelOfFamily(id);
  return plan && /\d/.test(plan.model) ? planModelNameFromId(plan.model) : id;
}
