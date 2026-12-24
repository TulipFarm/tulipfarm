import { configurationHash, githubConfiguration } from './provider.ts';
import { githubReadBindings } from './read-provider.ts';
import { githubWriteBindings } from './write-provider.ts';

export function githubHistoryConfiguration(env: NodeJS.ProcessEnv) {
  const { oauth, readBindings } = githubRuntimeConfiguration(env);
  return {
    GITHUB_CONFIG_HASH: oauth ? configurationHash(oauth) : 'disabled',
    GITHUB_MCP_READ_BINDINGS: JSON.stringify(readBindings),
  };
}

export function githubRuntimeConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const oauth = githubConfiguration(env);
  const readBindings = githubReadBindings(env);
  const writeBindings = githubWriteBindings(env);
  const bindingValues = [env.GITHUB_MCP_READ_BINDINGS, env.GITHUB_MCP_WRITE_BINDINGS];
  if (!oauth && bindingValues.some(value => value !== undefined))
    throw new Error('GitHub MCP bindings require OAuth configuration');
  if (oauth && env.NODE_ENV === 'production' && bindingValues.some(value => value === undefined)) {
    throw new Error('GitHub production configuration requires both reviewed binding arrays');
  }
  return { oauth, readBindings, writeBindings };
}
