import { MonsterAvatar, monsterAvatarPresets } from '@tulipfarm/sprout/monster-avatar';

const budAvatar = monsterAvatarPresets.find(preset => preset.name === 'Bud')?.config;
export const budColor = budAvatar?.color;

export function Bud({ size = 40 }: { size?: 24 | 32 | 40 }) {
  return (
    <span className="flex shrink-0">
      <MonsterAvatar config={budAvatar} size={size} />
    </span>
  );
}
