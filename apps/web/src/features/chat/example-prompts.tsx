import { CheckIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';

const examples = ['Qualify leads', 'Triage tickets', 'Follow up on overdue bills'];

export function ExamplePrompts({
  value,
  disabled,
  onChoose,
}: {
  value: string;
  disabled: boolean;
  onChoose: (title: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {examples.map(title => {
        const selected = title.toLowerCase() === value.trim().toLowerCase();
        return (
          <Button
            key={title}
            type="button"
            variant={selected ? 'default' : 'outline'}
            disabled={disabled}
            aria-pressed={selected}
            onClick={() => onChoose(title)}
          >
            {selected && <CheckIcon size="sm" aria-hidden="true" />}
            {title}
          </Button>
        );
      })}
    </div>
  );
}
