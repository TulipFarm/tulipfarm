import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessDenied, SourceAuthorizationUnavailable } from '../src/index.ts';
import {
  deferRemoteSourceChecks,
  flushDeferredRemoteSourceChecks,
  isRemoteSourceCheckRemembered,
  remoteSourceCheck,
  remoteSourceCheckDeadline,
  remoteSourceCheckLimits,
  rememberRemoteSourceCheck,
  remoteSourceCheckKey,
  RemoteSourceChecksDeferred,
  withRemoteSourceCheckBudget,
  withinSourceTransaction,
  withRemoteSourceCheckMemo,
  withoutRemoteSourceChecks,
} from '../src/remote-checks.ts';

function transaction(log, checks) {
  return async () => {
    let deferred = false;
    let open = true;
    log.push('begin');
    const result = [];
    try {
      for (const [key, check] of checks) {
        const mode = remoteSourceCheck(key, async () => {
          assert.equal(open, false, 'remote checks run with no transaction open');
          log.push(`check ${key}`);
          await check();
        });
        if (mode === 'deferred') deferred = true;
        else if (mode === 'inline') await check();
        result.push(`${key}:${mode}`);
      }
    } finally {
      open = false;
      log.push('end');
    }
    if (deferred) throw new RemoteSourceChecksDeferred();
    return result;
  };
}

test('outside a scope, checks run inline', async () => {
  const log = [];
  assert.deepEqual(await transaction(log, [['a', async () => {}]])(), ['a:inline']);
  assert.deepEqual(log, ['begin', 'end']);
});

test('checks run once between transactions, and the retried transaction sees them verified', async () => {
  const log = [];
  let calls = 0;
  const check = async () => {
    calls++;
  };
  const result = await deferRemoteSourceChecks(
    transaction(log, [
      ['a', check],
      ['b', check],
      ['a', check],
    ]),
  );
  assert.deepEqual(result, ['a:verified', 'b:verified', 'a:verified']);
  assert.equal(calls, 2, 'a source is checked once per call');
  assert.deepEqual(log, ['begin', 'end', 'check a', 'check b', 'begin', 'end']);
});

test('a failed check fails the retried transaction where an inline check would have', async () => {
  const denied = new Error('revoked');
  const log = [];
  const seen = [];
  await assert.rejects(
    deferRemoteSourceChecks(async () => {
      try {
        return await transaction(log, [
          [
            'a',
            async () => {
              throw denied;
            },
          ],
        ])();
      } catch (error) {
        seen.push(error);
        throw error;
      }
    }),
    error => error === denied,
  );
  assert.ok(seen[0] instanceof RemoteSourceChecksDeferred);
  assert.equal(seen[1], denied);
});

test('checks run inline once the rounds run out, so the call always ends', async () => {
  let round = 0;
  const log = [];
  const result = await deferRemoteSourceChecks(() => transaction(log, [[`source-${round++}`, async () => {}]])(), 2);
  assert.deepEqual(result, ['source-2:inline']);
});

test('nested scopes share the outer scope, and other failures pass through untouched', async () => {
  const failure = new Error('database down');
  await assert.rejects(
    deferRemoteSourceChecks(() =>
      deferRemoteSourceChecks(async () => {
        throw failure;
      }),
    ),
    error => error === failure,
  );
  const stray = new RemoteSourceChecksDeferred();
  await assert.rejects(
    deferRemoteSourceChecks(async () => {
      throw stray;
    }),
    error => error === stray,
    'a deferral with no pending check is not retried forever',
  );
});

test('deferred checks share one deadline, so slow sources cannot add up their timeouts', async t => {
  t.after(() => Object.assign(remoteSourceCheckLimits, { milliseconds: 10_000 }));
  remoteSourceCheckLimits.milliseconds = 60;
  const deadlines = [];
  const started = [];
  const slow = key => async () => {
    started.push(key);
    deadlines.push(remoteSourceCheckDeadline());
    await new Promise(resolve => setTimeout(resolve, 40));
  };
  const keys = ['a', 'b', 'c', 'd', 'e'];
  await assert.rejects(
    deferRemoteSourceChecks(
      transaction(
        [],
        keys.map(key => [key, slow(key)]),
      ),
    ),
    SourceAuthorizationUnavailable,
  );
  assert.deepEqual(started, ['a', 'b'], 'checks stop once the shared deadline passes');
  assert.equal(new Set(deadlines).size, 1, 'every check gets the same deadline, not a fresh one');
});

test('the shared deadline starts with the first remote check, so waiting for locks before it spends none', async t => {
  t.after(() => Object.assign(remoteSourceCheckLimits, { milliseconds: 10_000 }));
  remoteSourceCheckLimits.milliseconds = 60;
  const log = [];
  const result = await deferRemoteSourceChecks(async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    return transaction(log, [['a', async () => {}]])();
  });
  assert.deepEqual(result, ['a:verified']);
  assert.ok(log.includes('check a'));
});

test('after one source is unavailable, the rest are reported unavailable without being checked', async () => {
  const started = [];
  const checks = ['a', 'b', 'c'].map(key => [
    key,
    async () => {
      started.push(key);
      if (key === 'a') throw new SourceAuthorizationUnavailable();
    },
  ]);
  await assert.rejects(deferRemoteSourceChecks(transaction([], checks)), SourceAuthorizationUnavailable);
  assert.deepEqual(started, ['a']);
});

test('a denied source does not stop other checks', async () => {
  const started = [];
  const denied = new Error('denied');
  const checks = ['a', 'b'].map(key => [
    key,
    async () => {
      started.push(key);
      if (key === 'a') throw denied;
    },
  ]);
  await assert.rejects(deferRemoteSourceChecks(transaction([], checks)), denied);
  assert.deepEqual(started, ['a', 'b']);
});

test('the check cap covers checks nested in other checks and later calls in the same budget', async t => {
  t.after(() => Object.assign(remoteSourceCheckLimits, { checks: 32 }));
  remoteSourceCheckLimits.checks = 3;
  const started = [];
  const leaf = key => async () => {
    started.push(key);
  };
  const outer = async () => {
    started.push('outer');
    await deferRemoteSourceChecks(
      transaction(
        [],
        [
          ['n1', leaf('n1')],
          ['n2', leaf('n2')],
        ],
      ),
    );
  };
  await withRemoteSourceCheckBudget(async () => {
    assert.deepEqual(await deferRemoteSourceChecks(transaction([], [['outer', outer]])), ['outer:verified']);
    await assert.rejects(
      deferRemoteSourceChecks(transaction([], [['later', leaf('later')]])),
      SourceAuthorizationUnavailable,
    );
  });
  assert.deepEqual(started, ['outer', 'n1', 'n2']);
  assert.ok(remoteSourceCheckDeadline(5) <= Date.now() + 5);
});

test('within a memo, a passed check is reused by later calls for any key order, until it expires', async t => {
  t.mock.method(Date, 'now', () => now);
  let now = 0;
  const first = remoteSourceCheckKey(['github', { a: 1, b: { c: 2, d: 3 } }]);
  const reordered = remoteSourceCheckKey(['github', { b: { d: 3, c: 2 }, a: 1 }]);
  assert.equal(first, reordered);
  const log = [];
  await withRemoteSourceCheckMemo(async () => {
    assert.deepEqual(await deferRemoteSourceChecks(transaction(log, [[first, async () => {}]])), [`${first}:verified`]);
    log.length = 0;
    assert.deepEqual(await transaction(log, [[reordered, async () => {}]])(), [`${reordered}:verified`]);
    rememberRemoteSourceCheck('fresh');
    assert.equal(
      remoteSourceCheck('fresh', async () => {}),
      'verified',
    );
    now = remoteSourceCheckLimits.reuseMilliseconds;
    assert.equal(
      remoteSourceCheck(first, async () => {}),
      'inline',
    );
  });
  assert.deepEqual(log, ['begin', 'end']);
});

test('a memo keeps no failed checks, and nothing is remembered outside one', async () => {
  await withRemoteSourceCheckMemo(async () => {
    await assert.rejects(
      deferRemoteSourceChecks(
        transaction(
          [],
          [
            [
              'gone',
              async () => {
                throw new SourceAuthorizationUnavailable();
              },
            ],
          ],
        ),
      ),
      SourceAuthorizationUnavailable,
    );
    assert.equal(
      remoteSourceCheck('gone', async () => {}),
      'inline',
    );
  });
  rememberRemoteSourceCheck('outside');
  assert.equal(
    remoteSourceCheck('outside', async () => {}),
    'inline',
  );
});

test('flushDeferredRemoteSourceChecks stops before side effects when checks are pending and no-ops otherwise', async () => {
  flushDeferredRemoteSourceChecks();
  const log = [];
  let open = false;
  let sideEffects = 0;
  const result = await deferRemoteSourceChecks(async () => {
    open = true;
    log.push('begin');
    try {
      const mode = remoteSourceCheck('github-proof', async () => {
        assert.equal(open, false, 'deferred check runs after transaction closes');
        log.push('check');
      });
      if (mode === 'inline') log.push('inline');
      flushDeferredRemoteSourceChecks();
      sideEffects++;
      log.push('side-effect');
      return mode;
    } finally {
      open = false;
      log.push('end');
    }
  });
  assert.equal(result, 'verified');
  assert.equal(sideEffects, 1);
  assert.deepEqual(log, ['begin', 'end', 'check', 'begin', 'side-effect', 'end']);
});

test('deferRemoteSourceChecks accepts a custom millisecond budget and remoteSourceCheckDeadline respects it', async t => {
  t.mock.method(Date, 'now', () => now);
  let now = 1_000;
  let observedDeadline = 0;
  const result = await deferRemoteSourceChecks(
    transaction(
      [],
      [
        [
          'a',
          async () => {
            observedDeadline = remoteSourceCheckDeadline();
          },
        ],
      ],
    ),
    { milliseconds: 30_000 },
  );
  assert.deepEqual(result, ['a:verified']);
  assert.equal(observedDeadline, 31_000);
});

test('isRemoteSourceCheckRemembered reflects memo entries until they expire', async t => {
  t.mock.method(Date, 'now', () => now);
  let now = 0;
  assert.equal(isRemoteSourceCheckRemembered('target'), false);
  await withRemoteSourceCheckMemo(async () => {
    assert.equal(isRemoteSourceCheckRemembered('target'), false);
    rememberRemoteSourceCheck('target');
    assert.equal(isRemoteSourceCheckRemembered('target'), true);
    now = remoteSourceCheckLimits.reuseMilliseconds;
    assert.equal(isRemoteSourceCheckRemembered('target'), false);
  });
});

test('without remote checks, known answers are reused and unknown ones start no request', async () => {
  const log = [];
  const denied = new AccessDenied();
  const known = transaction(log, [['known', async () => {}]]);
  await deferRemoteSourceChecks(async () => {
    await known();
    assert.deepEqual(await withoutRemoteSourceChecks(known), ['known:verified']);
    await assert.rejects(
      withoutRemoteSourceChecks(transaction(log, [['unknown', async () => {}]])),
      SourceAuthorizationUnavailable,
    );
  });
  await assert.rejects(
    deferRemoteSourceChecks(async () => {
      const lost = transaction(log, [
        [
          'lost',
          async () => {
            throw denied;
          },
        ],
      ]);
      await lost().catch(async error => {
        if (error !== denied) throw error;
        await withoutRemoteSourceChecks(lost);
      });
    }),
    error => error === denied,
  );
  assert.equal(log.includes('check unknown'), false);
});

test('work bound to an open source transaction checks inline and leaves deferring to the transaction owner', async () => {
  const check = async () => {};
  const nested = () => withinSourceTransaction(() => deferRemoteSourceChecks(bound));
  const bound = async () => remoteSourceCheck('a', check);
  assert.equal(await nested(), 'inline');
  let rounds = 0;
  const result = await deferRemoteSourceChecks(async () => {
    rounds++;
    const mode = await nested();
    if (mode === 'deferred') throw new RemoteSourceChecksDeferred();
    return mode;
  });
  assert.equal(result, 'verified');
  assert.equal(rounds, 2);
});
