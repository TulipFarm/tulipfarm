import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { trace } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NativeConnection, Worker } from '@temporalio/worker';
import { privateSpanExporter } from '@tulipfarm/observability';
import { startRustApiServer } from '@tulipfarm/test-harness/api-server';
import { createTemporalClient } from '@tulipfarm/test-harness/temporal';
import * as activities from '../src/activities.ts';
import { workerTelemetry } from '../src/telemetry.ts';

test(
  'API request traces cross a real Temporal workflow and activity without leaking payloads',
  { timeout: 60000 },
  async () => {
    const spans = new InMemorySpanExporter();
    const processor = new SimpleSpanProcessor(privateSpanExporter(spans));
    const resource = resourceFromAttributes({ 'service.name': 'telemetry-integration' });
    const sdk = new NodeSDK({ resource, autoDetectResources: false, spanProcessors: [processor] });
    sdk.start();
    const taskQueue = `telemetry-test-${randomUUID()}`;
    process.env.TEMPORAL_TASK_QUEUE = taskQueue;
    const app = await startRustApiServer({
      env: {
        DATABASE_URL:
          process.env.DATABASE_URL ??
          process.env.TEST_ADMIN_DATABASE_URL ??
          'postgresql://postgres:local-postgres@127.0.0.1:5432/postgres',
        TEMPORAL_TASK_QUEUE: taskQueue,
        TEMPORAL_ADDRESS: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
        WORKSPACE_STORAGE_CAPABILITY: 'disabled',
      },
    });
    const connection = await NativeConnection.connect({ address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233' });
    const temporal = createTemporalClient();
    try {
      const worker = await Worker.create({
        connection,
        taskQueue,
        workflowsPath: new URL('../src/workflows.ts', import.meta.url).pathname,
        activities,
        ...workerTelemetry({ resource, spanProcessor: processor }),
      });
      await worker.runUntil(async () => {
        const response = await app.inject('/v1/health?private=SECRET_QUERY');
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.headers.traceparent, undefined);
        assert.equal(response.headers['x-telemetry-traceparent'], undefined);
        const denied = await app.inject('/no-such-route/SECRET_PATH?token=SECRET_QUERY');
        assert.equal(denied.statusCode, 404);
        const tracer = trace.getTracer('telemetry-integration');
        await tracer.startActiveSpan('GET /v1/health', async span => {
          try {
            const result = await temporal.client.workflow.execute('healthCheck', {
              taskQueue,
              workflowId: `health-trace-${randomUUID()}`,
              args: [],
            });
            assert.equal(result, 'ok');
          } finally {
            span.end();
          }
        });
      });
      await processor.forceFlush();
      const exported = spans.getFinishedSpans();
      const root = exported.find(span => span.name === 'GET /v1/health');
      assert.ok(root, exported.map(span => span.name).join(', '));
      const sameTrace = exported.filter(span => span.spanContext().traceId === root.spanContext().traceId);
      assert.ok(
        sameTrace.some(span => span.name.includes('healthCheck')),
        sameTrace.map(span => span.name).join(', '),
      );
      assert.ok(sameTrace.some(span => span.name === 'ping'));
      for (const name of ['StartWorkflow:healthCheck', 'RunWorkflow:healthCheck', 'RunActivity:ping']) {
        assert.ok(
          sameTrace.some(span => span.name === name),
          `${name}: ${sameTrace.map(span => span.name).join(', ')}`,
        );
      }
      const activitySpan = sameTrace.find(span => span.name === 'ping');
      assert.ok(sameTrace.some(span => span.spanContext().spanId === activitySpan.parentSpanContext?.spanId));
      assert.doesNotMatch(JSON.stringify(exported), /SECRET|temporalWorkflowId|temporalActivityId|run_id/);
    } finally {
      await temporal.connection.close();
      await app.close();
      await connection.close();
      await sdk.shutdown();
    }
  },
);
