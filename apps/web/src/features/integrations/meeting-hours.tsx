import type { MeetingHours } from '@tulipfarm/workspace-storage/proactivity-contracts';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { SettingsRow } from '@tulipfarm/sprout/settings-list';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';

const days = Array.from({ length: 7 }, (_, index) => {
  const at = new Date(Date.UTC(2024, 0, index + 1));
  const name = (weekday: 'short' | 'long') => at.toLocaleDateString(undefined, { weekday, timeZone: 'UTC' });
  return { value: String(index + 1), short: name('short'), long: name('long') };
});
const times = Array.from({ length: 49 }, (_, index) => ({
  value: index * 30,
  label:
    index === 48
      ? 'Midnight'
      : new Date(Date.UTC(2024, 0, 1, 0, index * 30)).toLocaleTimeString(undefined, {
          timeStyle: 'short',
          timeZone: 'UTC',
        }),
}));

export function MeetingHoursRow({
  hours,
  disabled,
  assistantName,
  save,
}: {
  hours: MeetingHours;
  disabled: boolean;
  assistantName: string;
  save: (hours: MeetingHours) => void;
}) {
  return (
    <SettingsRow
      label="Meeting hours"
      description={`When someone asks to meet, ${assistantName} reads the busy times in your main Google Calendar and offers free times within these hours. It never reads event names or guests. Applies only to you.`}
    >
      <div className="flex flex-col gap-2">
        <ToggleGroup
          multiple
          aria-label="Meeting days"
          variant="outline"
          size="sm"
          spacing={0}
          disabled={disabled}
          value={hours.days.map(String)}
          onValueChange={value => {
            if (value.length) save({ ...hours, days: value.map(Number).sort((a, b) => a - b) });
          }}
        >
          {days.map(({ value, short, long }) => (
            <ToggleGroupItem key={value} value={value} aria-label={long}>
              {short}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <TimeSelect
            label="Meetings start"
            value={hours.start}
            options={times.filter(({ value }) => value < hours.end)}
            disabled={disabled}
            onChange={start => save({ ...hours, start })}
          />
          to
          <TimeSelect
            label="Meetings end"
            value={hours.end}
            options={times.filter(({ value }) => value > hours.start)}
            disabled={disabled}
            onChange={end => save({ ...hours, end })}
          />
        </div>
      </div>
    </SettingsRow>
  );
}

function TimeSelect({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  options: typeof times;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <Select
      value={value}
      items={options}
      disabled={disabled}
      onValueChange={next => {
        if (next !== null && next !== value) onChange(next);
      }}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {options.map(option => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
