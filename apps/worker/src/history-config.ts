import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSecretFiles } from '@tulipfarm/config/secret-files';
import { githubHistoryConfiguration } from '@tulipfarm/github/configuration';

loadSecretFiles();
for (const [name, value] of Object.entries(githubHistoryConfiguration(process.env)))
  await writeFile(join('/run/history-provider', name), value, { mode: 0o600 });
