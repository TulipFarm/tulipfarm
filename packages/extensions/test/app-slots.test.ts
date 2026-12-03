import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
  appBuilder,
  appHost,
  appPublisher,
  browserHost,
  registerExtension,
  resetExtensions,
  unavailableAppHost,
} from '../src/index.ts';
import { appPublisherContract, memoryAppPublisher, testAppPublisher } from '../src/testing.ts';

const context = { app: 'worker', env: {} };
const builder = { id: 'sandbox-node26-v1', build: async () => ({ ok: true }) };

beforeEach(() => resetExtensions());

test('app builder and publisher read as undefined until an extension registers them', async () => {
  assert.equal(appBuilder(), undefined);
  assert.equal(appPublisher(), undefined);
  const publisher = memoryAppPublisher();
  await registerExtension(
    {
      name: 'hosted',
      register(slots) {
        slots.appBuilder(builder);
        slots.appPublisher(publisher);
      },
    },
    context,
  );
  assert.equal(appBuilder(), builder);
  assert.equal(appPublisher(), publisher);
});

test('a second app builder or publisher fails startup and leaves the first in place', async () => {
  const publisher = memoryAppPublisher();
  await registerExtension(
    {
      name: 'hosted',
      register(slots) {
        slots.appBuilder(builder);
        slots.appPublisher(publisher);
      },
    },
    context,
  );
  await assert.rejects(
    registerExtension({ name: 'other', register: slots => slots.appBuilder({ ...builder, id: 'other' }) }, context),
    {
      name: 'ExtensionRegistrationError',
      message: 'Extension "other" cannot set the app builder: "hosted" already set it',
    },
  );
  await assert.rejects(
    registerExtension({ name: 'other', register: slots => slots.appPublisher(memoryAppPublisher()) }, context),
    {
      name: 'ExtensionRegistrationError',
      message: 'Extension "other" cannot set the app publisher: "hosted" already set it',
    },
  );
  assert.equal(appBuilder().id, 'sandbox-node26-v1');
  assert.equal(appPublisher(), publisher);
});

test('app slots refuse incomplete implementations', async () => {
  const { usage: _usage, ...noUsage } = memoryAppPublisher();
  await assert.rejects(
    registerExtension({ name: 'partial', register: slots => slots.appPublisher(noUsage) }, context),
    {
      message:
        'Extension "partial" app publisher needs stage, apply, remove, discard, list, releases and usage functions',
    },
  );
  await assert.rejects(
    registerExtension({ name: 'anonymous', register: slots => slots.appBuilder({ ...builder, id: '' }) }, context),
    { message: 'Extension "anonymous" app builder needs an id and a build function' },
  );
  assert.equal(appBuilder(), undefined);
  assert.equal(appPublisher(), undefined);
});

const host = {
  provision: async () => ({ hostRef: 'h1' }),
  switch: async () => ({ generation: 1 }),
  connect: async () => ({ url: 'https://forward.example.test/orders', headers: {} }),
  remove: async () => undefined,
  async *list() {},
};

test('a second or incomplete app host fails startup and leaves the registry as it was', async () => {
  const { switch: _switch, ...noSwitch } = host;
  await assert.rejects(registerExtension({ name: 'partial', register: slots => slots.appHost(noSwitch) }, context), {
    name: 'ExtensionRegistrationError',
    message: 'Extension "partial" app host needs provision, switch, connect, remove and list functions',
  });
  assert.equal(appHost(), unavailableAppHost);
  await registerExtension({ name: 'hosted', register: slots => slots.appHost(host) }, context);
  await assert.rejects(registerExtension({ name: 'other', register: slots => slots.appHost({ ...host }) }, context), {
    name: 'ExtensionRegistrationError',
    message: 'Extension "other" cannot set the app host: "hosted" already set it',
  });
  assert.equal(appHost(), host);
});

const browser = {
  open: async () => ({ endpoint: 'http://forward.example.test', headers: { authorization: 'Bearer t' } }),
  resolve: async () => null,
  close: async () => undefined,
};

test('a browser host reads as undefined until registered and rejects duplicates or incomplete values', async () => {
  assert.equal(browserHost(), undefined);
  const { close: _close, ...noClose } = browser;
  await assert.rejects(
    registerExtension({ name: 'partial', register: slots => slots.browserHost(noClose as never) }, context),
    {
      name: 'ExtensionRegistrationError',
      message: 'Extension "partial" browser host needs open, resolve and close functions',
    },
  );
  assert.equal(browserHost(), undefined);
  await registerExtension({ name: 'hosted', register: slots => slots.browserHost(browser) }, context);
  assert.equal(browserHost(), browser);
  await assert.rejects(
    registerExtension({ name: 'other', register: slots => slots.browserHost({ ...browser }) }, context),
    {
      name: 'ExtensionRegistrationError',
      message: 'Extension "other" cannot set the browser host: "hosted" already set it',
    },
  );
  assert.equal(browserHost(), browser);
});

let names = 0;
testAppPublisher('memory publisher', () => ({ publisher: memoryAppPublisher(), name: async () => `app-${++names}` }));

const failures = async publisher => {
  const failed = [];
  for (const contractCase of appPublisherContract) {
    try {
      await contractCase.run({ publisher, name: async () => `app-${++names}` });
    } catch (error) {
      if (error.name !== 'AssertionError') throw error;
      failed.push(contractCase.name);
    }
  }
  return failed;
};

const routedBy = (publisher, routes) => {
  const discard = publisher.discard;
  publisher.discard = async (input, signal) => {
    if (![...routes.values()].some(route => route.releaseId === input.releaseId)) await discard(input, signal);
  };
};

test('the publisher contract catches broken route versions, kinds, removes, copies and discards', async () => {
  const lastWriteWins = memoryAppPublisher();
  const routes = new Map();
  Object.assign(lastWriteWins, {
    apply: async route => (routes.set(route.name, route), { stored: route }),
    remove: async ({ name, version }) => {
      if ((routes.get(name)?.version ?? -1) < version) routes.delete(name);
    },
    list: async function* () {
      yield* routes.values();
    },
  });
  routedBy(lastWriteWins, routes);
  assert.deepEqual(await failures(lastWriteWins), [
    'apply only moves a route forward',
    'remove takes a route away only for a newer version',
  ]);

  const forgetful = memoryAppPublisher();
  const forgetfulRoutes = new Map();
  Object.assign(forgetful, {
    apply: async route => {
      if ((forgetfulRoutes.get(route.name)?.version ?? -1) < route.version) forgetfulRoutes.set(route.name, route);
      return { stored: forgetfulRoutes.get(route.name) ?? null };
    },
    remove: async ({ name, version }) => {
      if ((forgetfulRoutes.get(name)?.version ?? -1) < version) forgetfulRoutes.delete(name);
    },
    list: async function* () {
      yield* forgetfulRoutes.values();
    },
  });
  routedBy(forgetful, forgetfulRoutes);
  assert.deepEqual(await failures(forgetful), ['remove takes a route away only for a newer version']);

  const unchecked = memoryAppPublisher();
  const remove = unchecked.remove;
  unchecked.remove = ({ name }, signal) => remove({ name, version: Number.MAX_SAFE_INTEGER }, signal);
  assert.deepEqual(await failures(unchecked), ['remove takes a route away only for a newer version']);

  const recopies = memoryAppPublisher();
  const stage = recopies.stage;
  recopies.stage = async (input, signal) => {
    await recopies.discard({ releaseId: input.releaseId }, signal);
    await stage(input, signal);
  };
  assert.deepEqual(await failures(recopies), ['stage copies each file once and discard drops the release']);

  const flattening = memoryAppPublisher();
  const apply = flattening.apply;
  flattening.apply = (route, signal) =>
    apply(
      {
        name: route.name,
        kind: 'static',
        releaseId: route.releaseId ?? null,
        status: route.status,
        version: route.version,
      },
      signal,
    );
  assert.deepEqual(await failures(flattening), ['a route keeps its kind']);

  const reckless = memoryAppPublisher();
  reckless.discard = async ({ releaseId }) => {
    for (const key of reckless.objects.keys())
      if (key.startsWith(`releases/${releaseId}/`)) reckless.objects.delete(key);
  };
  assert.deepEqual(await failures(reckless), ['discard keeps a release that a route points at']);
});
