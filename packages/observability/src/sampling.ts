import { createContextKey, type Attributes, type Context, type Link, type SpanKind } from '@opentelemetry/api';
import {
  ParentBasedSampler,
  SamplingDecision,
  TraceIdRatioBasedSampler,
  type Sampler,
  type SamplingResult,
} from '@opentelemetry/sdk-trace-base';

export const chatTurnSpan = 'chat.turn';

const alwaysSampleKey = createContextKey('tulipfarm.always_sample');

export function alwaysSample(parent: Context): Context {
  return parent.setValue(alwaysSampleKey, true);
}

export class TelemetryRootSampler implements Sampler {
  readonly #default: Sampler;
  readonly #jobs: Sampler;
  readonly #ratio: number;
  readonly #jobRatio: number;

  constructor(ratio: number, jobRatio: number) {
    this.#ratio = ratio;
    this.#jobRatio = jobRatio;
    this.#default = new TraceIdRatioBasedSampler(ratio);
    this.#jobs = new TraceIdRatioBasedSampler(jobRatio);
  }

  shouldSample(
    parent: Context,
    traceId: string,
    spanName: string,
    spanKind: SpanKind,
    attributes: Attributes,
    links: Link[],
  ): SamplingResult {
    if (spanName === chatTurnSpan || parent.getValue(alwaysSampleKey) === true)
      return { decision: SamplingDecision.RECORD_AND_SAMPLED };
    const sampler = spanName.startsWith('job.') ? this.#jobs : this.#default;
    return sampler.shouldSample(parent, traceId, spanName, spanKind, attributes, links);
  }

  toString() {
    return `TelemetryRootSampler{ratio=${this.#ratio}, jobRatio=${this.#jobRatio}}`;
  }
}

export function telemetrySampler(ratio: number, jobRatio: number): Sampler {
  return new ParentBasedSampler({ root: new TelemetryRootSampler(ratio, jobRatio) });
}
