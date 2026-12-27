import { readFileSync } from 'node:fs';

const { filename } = JSON.parse(process.argv[2]);
process.stdin.resume();
switch (filename) {
  case 'crash':
    process.kill(process.pid, 'SIGSEGV');
    break;
  case 'exit':
    process.exit(7);
    break;
  case 'content-limit':
    process.stdout.write('{"kind":"failed","failure":"resource-limited"}');
    break;
  case 'hang':
    while (process.pid) Math.sqrt(37);
    break;
  case 'memory': {
    const allocations = [];
    setInterval(() => allocations.push(Buffer.alloc(16 * 1024 * 1024, 42)), 10);
    break;
  }
  case 'output': {
    const chunk = Buffer.alloc(1024 * 1024, 97);
    for (let index = 0; index < 40; index += 1) process.stdout.write(chunk);
    break;
  }
  case 'stderr':
    process.stderr.write('x'.repeat(20_000));
    setInterval(() => {}, 1000);
    break;
  case 'invalid':
    process.stdout.write('{"kind":"ready","result":{}}');
    break;
  case 'credentials': {
    const unexpected = Object.keys(process.env).filter(
      key =>
        ![
          'PATH',
          'LANG',
          'TZ',
          'UV_THREADPOOL_SIZE',
          'NAPI_RS_ENFORCE_VERSION_CHECK',
          'PWD',
          'SHLVL',
          '__CF_USER_TEXT_ENCODING',
        ].includes(key),
    );
    process.stdout.write(JSON.stringify({ kind: 'failed', failure: unexpected.length ? 'malformed' : 'unsupported' }));
    break;
  }
  case 'slow':
  case 'slow-1':
  case 'slow-2':
  case 'slow-3':
    setTimeout(() => process.stdout.write('{"kind":"failed","failure":"unsupported"}'), 200);
    setTimeout(() => process.exit(0), 250);
    break;
  case 'kill-order': {
    const first = readFileSync('/proc/self/oom_score_adj', 'utf8').trim() === '1000';
    process.stdout.write(JSON.stringify({ kind: 'failed', failure: first ? 'unsupported' : 'malformed' }));
    break;
  }
  case 'pid':
    process.stdout.write(String(process.pid));
    setInterval(() => {}, 1000);
    break;
}
