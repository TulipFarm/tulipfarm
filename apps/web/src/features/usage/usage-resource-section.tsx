import { useMemo, useState } from 'react';
import type { UsageResource } from '@tulipfarm/workspace-storage/model-usage-contracts';
import { Table, type TableColumn, type TableState } from '@tulipfarm/sprout/table';
import { resourceInfo } from './usage-dimensions.tsx';
import { measureInfo } from './usage-model.ts';

type ResourceRow = UsageResource & { label: string };

export function ResourceSection({
  id,
  title,
  description,
  eventsLabel,
  eventsHint,
  resources,
}: {
  id: string;
  title: string;
  description: string;
  eventsLabel: string;
  eventsHint: string;
  resources: readonly UsageResource[];
}) {
  const [sorting, setSorting] = useState<TableState['sorting']>([{ id: 'billedUsd', desc: true }]);
  const rows = useMemo<ResourceRow[]>(
    () => resources.map(resource => ({ ...resource, label: resourceInfo(resource.id).name })),
    [resources],
  );
  const columns = useMemo<TableColumn<ResourceRow>[]>(
    () => [
      {
        key: 'label',
        header: 'Resource',
        sort: true,
        pin: 'left',
        width: 260,
        cell: row => {
          const info = resourceInfo(row.id);
          return (
            <span className="inline-flex min-w-0 items-center gap-2">
              {info.icon}
              <span className="truncate">{info.name}</span>
            </span>
          );
        },
      },
      {
        key: 'billedUsd',
        header: measureInfo.billedUsd.label,
        hint: 'Estimated list-price cost of this resource usage, paid from your TulipFarm budget.',
        align: 'right',
        width: 124,
        sort: true,
        aggregate: 'sum',
        formatAggregate: measureInfo.billedUsd.format,
        cell: row => <span className="tabular-nums">{measureInfo.billedUsd.format(row.billedUsd)}</span>,
      },
      {
        key: 'events',
        header: eventsLabel,
        hint: eventsHint,
        align: 'right',
        width: 124,
        sort: true,
        aggregate: 'sum',
        formatAggregate: measureInfo.requests.format,
        cell: row => <span className="tabular-nums">{measureInfo.requests.format(row.events)}</span>,
      },
      {
        key: 'credits',
        header: measureInfo.credits.label,
        ...(measureInfo.credits.hint ? { hint: measureInfo.credits.hint } : {}),
        align: 'right',
        width: 124,
        sort: true,
        aggregate: 'sum',
        formatAggregate: measureInfo.credits.format,
        cell: row => <span className="tabular-nums">{measureInfo.credits.format(row.credits)}</span>,
      },
    ],
    [eventsLabel, eventsHint],
  );
  const sorted = useMemo(() => {
    const sort = sorting[0];
    const key = (sort?.id ?? 'billedUsd') as keyof ResourceRow;
    const direction = sort?.desc === false ? 1 : -1;
    return [...rows].sort((a, b) => {
      const left = a[key];
      const right = b[key];
      if (typeof left === 'number' && typeof right === 'number') return (left - right) * direction;
      return String(left).localeCompare(String(right)) * direction;
    });
  }, [rows, sorting]);
  const totals = useMemo(
    () =>
      rows.reduce(
        (sum, row) => ({
          events: sum.events + row.events,
          credits: sum.credits + row.credits,
          billedUsd: sum.billedUsd + row.billedUsd,
        }),
        { events: 0, credits: 0, billedUsd: 0 },
      ),
    [rows],
  );
  return (
    <section aria-labelledby={id} className="space-y-2">
      <div className="space-y-0.5">
        <h2 id={id} className="text-sm font-medium">
          {title}
        </h2>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <ul className="space-y-2 md:hidden" aria-label={`${title} breakdown`}>
        {sorted.map(row => {
          const info = resourceInfo(row.id);
          return (
            <li key={row.id} className="space-y-2 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-3">
                <span className="inline-flex min-w-0 items-center gap-2 font-medium">
                  {info.icon}
                  <span className="truncate">{info.name}</span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="block font-medium tabular-nums">{measureInfo.billedUsd.format(row.billedUsd)}</span>
                  <span className="block text-xs text-muted-foreground">{measureInfo.billedUsd.label}</span>
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="text-muted-foreground">{eventsLabel}</dt>
                  <dd className="tabular-nums">{measureInfo.requests.format(row.events)}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="text-muted-foreground">{measureInfo.credits.label}</dt>
                  <dd className="tabular-nums">{measureInfo.credits.format(row.credits)}</dd>
                </div>
              </dl>
            </li>
          );
        })}
        <li className="space-y-2 rounded-lg border bg-muted/40 p-3">
          <div className="flex items-center justify-between gap-3 font-medium">
            <span>Total</span>
            <span className="tabular-nums">{measureInfo.billedUsd.format(totals.billedUsd)}</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{eventsLabel}</dt>
              <dd className="tabular-nums">{measureInfo.requests.format(totals.events)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{measureInfo.credits.label}</dt>
              <dd className="tabular-nums">{measureInfo.credits.format(totals.credits)}</dd>
            </div>
          </dl>
        </li>
      </ul>
      <div className="hidden md:block">
        <Table
          aria-label={`${title} breakdown`}
          data={rows}
          columns={columns}
          getRowId={row => row.id}
          narrow="scroll"
          state={{ sorting }}
          onStateChange={next => setSorting(next.sorting)}
        />
      </div>
    </section>
  );
}
