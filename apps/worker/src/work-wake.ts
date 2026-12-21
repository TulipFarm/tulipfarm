import { condition, defineSignal, setHandler } from '@temporalio/workflow';

export function createWorkWake(name: string) {
  let revision = 0;
  const wake = () => {
    revision++;
  };
  setHandler(defineSignal(name), wake);
  return {
    wake,
    observe() {
      const observed = revision;
      const changed = () => revision !== observed;
      return {
        changed,
        async wait(timeout?: number) {
          if (changed()) return;
          if (timeout === undefined) await condition(changed);
          else await condition(changed, timeout);
        },
      };
    },
  };
}
