import { UsersIcon } from '@tulipfarm/icons';
import { EntityAvatar, type EntityAvatarSize } from '@tulipfarm/sprout/avatar';

export function AudienceAvatar({
  kind,
  id,
  name,
  image,
  size = 'md',
}: {
  kind: 'person' | 'team';
  id: string;
  name: string;
  image?: string | null | undefined;
  size?: EntityAvatarSize;
}) {
  if (kind === 'team') {
    const boxClass = size === 'sm' ? 'size-6 rounded-md' : size === 'lg' ? 'size-10 rounded-lg' : 'size-8 rounded-lg';
    return (
      <span
        className={`flex ${boxClass} shrink-0 items-center justify-center border border-border bg-muted text-foreground`}
        aria-hidden="true"
      >
        <UsersIcon size="sm" />
      </span>
    );
  }
  return <EntityAvatar seed={id} name={name} image={image} size={size} />;
}
