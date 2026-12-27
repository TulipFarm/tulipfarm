import assert from 'node:assert/strict';

export async function stopBetweenItems({ service, provider, configure, prepare, due, row, finish, live, expected }) {
  prepare();
  const { sourceId } = await configure();
  const before = await row(sourceId);
  const work = (await due()).find(item => item.sourceId === sourceId);
  assert.ok(work);
  const controller = new AbortController();
  const read = provider.read;
  let reads = 0;
  provider.read = async (...args) => {
    reads++;
    controller.abort(new Error('worker stopping'));
    return read(...args);
  };
  try {
    assert.equal((await service.process(work, { signal: controller.signal })).disposition, 'retry');
  } finally {
    provider.read = read;
  }
  assert.equal(reads, 1, 'the item in hand finishes and no other starts');
  assert.deepEqual(await row(sourceId), {
    ...before,
    generation: before.generation + 1,
    lease_token: null,
    sync_state: 'queued',
    due: true,
  });
  assert.equal(await live(sourceId), 1);
  await finish(sourceId);
  assert.equal(await live(sourceId), expected);
}
