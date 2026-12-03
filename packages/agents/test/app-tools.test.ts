import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAppRecipe } from '@tulipfarm/apps';
import { appRecipeExamples } from '../src/app-tools.ts';
import { nativeChatTools, requestedTools } from '../src/native-tools.ts';
import { chatCallSchema } from '../src/tools.ts';

const appTools = [
  'apps_files_delete',
  'apps_files_list',
  'apps_files_read',
  'apps_files_write',
  'apps_preview_build',
  'apps_status',
];
const offered = catalog =>
  catalog.tools
    .map(tool => tool.name)
    .filter(name => name.startsWith('apps_'))
    .sort();

test('only an app chat is offered the tools for its kind of app, without searching for them', () => {
  assert.deepEqual(offered(nativeChatTools(undefined, false, new Set(), false, false, 'public')), appTools);
  assert.deepEqual(offered(nativeChatTools(undefined, false, new Set(), false, false, 'private')), [
    'apps_page_check',
    'apps_page_read',
    'apps_page_replace',
  ]);
  assert.deepEqual(offered(nativeChatTools(undefined, false, new Set())), []);
  assert.deepEqual(offered(nativeChatTools(undefined, true, undefined, true, true)), []);
});

test('app file calls accept only paths inside the app', () => {
  const write = path => chatCallSchema.safeParse({ tool: 'apps.files.write', path, content: '<h1>Hi</h1>' }).success;
  assert.equal(write('src/index.html'), true);
  assert.equal(write('../secrets'), false);
  assert.equal(write('/etc/passwd'), false);
  assert.deepEqual(chatCallSchema.parse({ tool: 'apps.files.read', path: 'index.html' }), {
    tool: 'apps.files.read',
    path: 'index.html',
    offset: 0,
    limit: 32000,
  });
});

test('a page replace needs a page ID and the revision it read', () => {
  const replace = call => chatCallSchema.safeParse({ tool: 'apps.page.replace', ...call }).success;
  assert.equal(replace({ page: { id: 'home', title: 'Home' }, expectedRevision: 3 }), true);
  assert.equal(replace({ page: { title: 'Home' }, expectedRevision: 3 }), false);
  assert.equal(replace({ page: { id: 'home' } }), false);
});

test('the file write tool shows the model one app.json that builds for each kind of app', () => {
  const write = nativeChatTools(undefined, false, new Set(), false, false, 'public').tools.find(
    tool => tool.name === 'apps_files_write',
  );
  for (const [use, recipe] of appRecipeExamples)
    assert.ok(write.description.includes(`${use}: ${JSON.stringify(recipe)}.`), use);
  assert.deepEqual(
    appRecipeExamples.map(([, recipe]) => readAppRecipe(JSON.stringify(recipe))),
    appRecipeExamples.map(([, recipe]) => ({ ok: true, recipe })),
  );
});

test('regular workspace chats defer app tools until requested or searched', () => {
  const loaded = new Set<string>();
  const catalog = nativeChatTools(undefined, false, loaded, false, false, undefined, false, 'all');
  assert.deepEqual(offered(catalog), []);
  assert.match(catalog.discovery, /\bapps_create\b/);
  assert.match(catalog.discovery, /\bapps_list\b/);

  const hints = requestedTools(['Build a public status page hosted in TulipFarm']);
  assert.ok(hints.includes('apps.create'));
  assert.ok(hints.includes('apps.files.write'));
  const added = catalog.load(hints);
  assert.ok(added.includes('apps_create'));
  assert.ok(added.includes('apps_files_write'));

  const privateLoaded = new Set<string>();
  const privateCatalog = nativeChatTools(undefined, false, privateLoaded, false, false, undefined, false, 'private');
  assert.match(privateCatalog.discovery, /\bapps_create\b/);
  assert.match(privateCatalog.discovery, /\bapps_page_replace\b/);
  assert.doesNotMatch(privateCatalog.discovery, /\bapps_files_write\b/);
});

test('app editing calls accept optional appId for regular workspace chats', () => {
  const appId = '11111111-1111-4111-8111-111111111111';
  assert.equal(
    chatCallSchema.safeParse({ tool: 'apps.files.write', appId, path: 'index.html', content: '<h1>Status</h1>' })
      .success,
    true,
  );
  assert.equal(
    chatCallSchema.safeParse({ tool: 'apps.files.write', appId: 'not-a-uuid', path: 'index.html', content: 'x' })
      .success,
    false,
  );
  assert.equal(
    chatCallSchema.safeParse({ tool: 'apps.page.replace', appId, page: { id: 'home' }, expectedRevision: 0 }).success,
    true,
  );
});
