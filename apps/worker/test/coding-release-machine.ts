import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [root = '', machine = ''] = process.argv.slice(2);
const command = JSON.parse(process.env.MACHINE_COMMAND ?? '[]') as string[];
const work = join(machine, 'work');
const child = spawn(
  command[0] ?? 'false',
  command.slice(1).map(arg => arg.replaceAll('/workspace/app', join(work, 'app'))),
  {
    cwd: work,
    env: {
      PATH: `${join(root, 'bin')}:${process.env.PATH}`,
      HOME: work,
      RELEASE_ROOT: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${root}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/',
    },
  },
);
const output = join(machine, 'output.jsonl');
let sequence = 0;
const write = (item: object) => appendFileSync(output, `${JSON.stringify({ ...item, sequence: ++sequence })}\n`);
for (const stream of ['stdout', 'stderr'] as const)
  child[stream].on('data', (data: Buffer) => {
    for (let at = 0; at < data.length; at += 8192)
      write({ kind: 'chunk', stream, data: data.subarray(at, at + 8192).toString('base64') });
  });
child.on('close', exitCode => {
  write({ kind: 'end' });
  writeFileSync(join(machine, 'job.json'), JSON.stringify({ state: 'completed', exitCode: exitCode ?? 1 }));
});
