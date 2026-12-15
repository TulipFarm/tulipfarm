import type { ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@tulipfarm/sprout/tooltip';
import { formatShare, layoutSegments, USAGE_BAR_SVG_WIDTH, type UsageBarTone } from './usage-chart-theme.ts';
import './usage-breakdown-chart.css';

export type BreakdownSegment = {
  id: string;
  label: string;
  value: number;
  tone: UsageBarTone;
  shade?: 0 | 1 | 2 | 3;
};

export type BreakdownRow = {
  id: string;
  label: string;
  total: number;
  tone: UsageBarTone;
  icon?: ReactNode;
  segments: BreakdownSegment[];
};

export type BreakdownLegendItem = {
  id: string;
  label: string;
  tone: UsageBarTone;
  icon?: ReactNode;
};

type UsageBreakdownChartProps = {
  rows: BreakdownRow[];
  grandTotal: number;
  totalGroups: number;
  title: string;
  valueFormatter: (value: number) => string;
  legend?: BreakdownLegendItem[] | undefined;
};

const SVG_HEIGHT = 20;

export function UsageBreakdownChart({
  rows,
  grandTotal,
  totalGroups,
  title,
  valueFormatter,
  legend,
}: UsageBreakdownChartProps) {
  const maxTotal = rows.reduce((max, row) => Math.max(max, row.total), 0);
  const hasFooter = (legend && legend.length > 0) || totalGroups > rows.length;

  return (
    <TooltipProvider delay={120}>
      <div className="usage-breakdown">
        <ul className="usage-breakdown-list" aria-label={title}>
          {rows.map(row => {
            const rects = layoutSegments(row.segments, maxTotal);
            const share = formatShare(row.total, grandTotal);
            const showSplit =
              row.segments.length > 1 || (row.segments.length === 1 && row.segments[0]!.label !== row.label);
            return (
              <li key={row.id}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <div className="usage-breakdown-row" data-tone={row.tone} tabIndex={0}>
                        <div className="usage-breakdown-identity">
                          {row.icon ? <span className="usage-breakdown-icon">{row.icon}</span> : null}
                          <span className="usage-breakdown-name" title={row.label}>
                            {row.label}
                          </span>
                        </div>
                        <div className="usage-breakdown-track" aria-hidden="true">
                          <svg
                            className="usage-breakdown-svg"
                            viewBox={`0 0 ${USAGE_BAR_SVG_WIDTH} ${SVG_HEIGHT}`}
                            preserveAspectRatio="none"
                          >
                            {rects.map(({ segment, x, width }) => (
                              <rect
                                key={segment.id}
                                className="usage-breakdown-segment"
                                data-tone={segment.tone}
                                data-shade={segment.shade ?? 0}
                                x={x}
                                y={0}
                                width={width}
                                height={SVG_HEIGHT}
                                rx={4}
                              />
                            ))}
                          </svg>
                        </div>
                        <div className="usage-breakdown-value">
                          <span className="usage-breakdown-amount">{valueFormatter(row.total)}</span>
                          <span className="usage-breakdown-share">{share}</span>
                        </div>
                      </div>
                    }
                  />
                  <TooltipContent side="top" align="center">
                    <div className="usage-breakdown-tip">
                      <div className="usage-breakdown-tip-head">
                        <span className="usage-breakdown-tip-title">
                          {row.icon}
                          <span>{row.label}</span>
                        </span>
                        <span>
                          {valueFormatter(row.total)} ({share})
                        </span>
                      </div>
                      {showSplit && (
                        <div className="usage-breakdown-tip-rows">
                          {row.segments.map(segment => (
                            <div key={segment.id} className="usage-breakdown-tip-row">
                              <span className="usage-breakdown-tip-label">
                                <span
                                  className="usage-breakdown-swatch"
                                  data-tone={segment.tone}
                                  data-shade={segment.shade ?? 0}
                                />
                                <span>{segment.label}</span>
                              </span>
                              <span>{valueFormatter(segment.value)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </TooltipContent>
                </Tooltip>
              </li>
            );
          })}
        </ul>
        {hasFooter && (
          <div className="usage-breakdown-footer">
            {legend && legend.length > 0 ? (
              <div className="usage-breakdown-legend" aria-label="Chart legend">
                {legend.map(item => (
                  <span key={item.id} className="usage-breakdown-legend-item">
                    <span className="usage-breakdown-swatch" data-tone={item.tone} />
                    {item.icon}
                    <span>{item.label}</span>
                  </span>
                ))}
              </div>
            ) : (
              <span />
            )}
            {totalGroups > rows.length && (
              <span>
                Showing top {rows.length} of {totalGroups}
              </span>
            )}
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}
