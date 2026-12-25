import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { knowledgeFixture } from '../../api/test/knowledge-fixture.ts';
import { createWorkspaceFixture, serveWorkspaceShellEvent, workspaceShellReads } from './workspace.fixture.ts';

const shots = process.env.FILES_SCREENSHOTS ?? 'reports/check/files-browser';

test(
  'files move to Trash from their own page, and owners delete Trash items forever; folders holding others’ files are refused',
  { timeout: 240000 },
  async () => {
    const f = await knowledgeFixture();
    let server, browser;
    const errors = [];
    const base = `/v1/workspaces/${f.workspace.id}/files`;
    try {
      const { workspace } = createWorkspaceFixture({
        id: f.workspace.id,
        userId: f.signed.owner.id,
        slug: 'files-live',
        name: 'Files live',
      });
      await f.db.platform.query('UPDATE app.users SET name=$2 WHERE id=$1', [f.signed.owner.id, 'Files owner']);
      await f.db.platform.query('UPDATE app.users SET name=$2 WHERE id=$1', [f.signed.admin.id, 'Ada Admin']);
      const session = await f.signed.auth.api.getSession({ headers: new Headers({ cookie: f.signed.owner.cookie }) });
      const root = fileURLToPath(new URL('..', import.meta.url));
      server = await createServer({
        root,
        configFile: `${root}/vite.config.ts`,
        envDir: false,
        logLevel: 'error',
        server: { host: '127.0.0.1', port: 0 },
      });
      await server.listen();
      const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
      browser = await chromium.launch();
      const context = await browser.newContext({ serviceWorkers: 'block' });
      await context.addCookies(
        f.signed.owner.cookie.split('; ').map(cookie => {
          const at = cookie.indexOf('=');
          return {
            name: cookie.slice(0, at),
            value: cookie.slice(at + 1),
            url: origin,
            httpOnly: true,
            sameSite: 'Lax',
          };
        }),
      );
      const writes = [];
      const faults = new Set();
      await context.route('**/v1/**', async route => {
        try {
          const request = route.request(),
            url = new URL(request.url()),
            path = url.pathname,
            method = request.method();
          const cors = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' };
          if (method === 'OPTIONS')
            return route.fulfill({
              status: 204,
              headers: {
                ...cors,
                'access-control-allow-methods': 'GET,POST,PUT,PATCH,OPTIONS',
                'access-control-allow-headers': 'content-type',
              },
            });
          if (await serveWorkspaceShellEvent(route, workspace)) return;
          if (path.startsWith(base)) {
            if (method !== 'GET') writes.push(`${method} ${path.slice(base.length)}`);
            if (faults.delete(`${method} ${path.slice(base.length)}`))
              return route.fulfill({ status: 503, json: { error: 'files-unavailable' }, headers: cors });
            const body = request.postDataBuffer();
            const response = await fetch(`${f.origin}${path}${url.search}`, {
              method,
              headers: {
                cookie: f.signed.owner.cookie,
                origin: 'http://localhost:5173',
                ...(request.headers()['content-type'] ? { 'content-type': request.headers()['content-type'] } : {}),
              },
              ...(body === null ? {} : { body }),
            });
            assert.equal(response.headers.get('cache-control'), 'no-store');
            return route.fulfill({
              status: response.status,
              body: Buffer.from(await response.arrayBuffer()),
              headers: { ...Object.fromEntries(response.headers), ...cors },
            });
          }
          const shell = new Map([
            ...workspaceShellReads(workspace.id),
            [`/v1/workspaces/${workspace.id}/conversations/pinned`, { chats: [] }],
            [`/v1/workspaces/${workspace.id}/conversations`, { chats: [], nextCursor: null }],
            [`/v1/workspaces/${workspace.id}/agents/recent`, []],
            [`/v1/workspaces/${workspace.id}/agents`, { agents: [], nextCursor: null }],
            [`/v1/workspaces/${workspace.id}/workflows`, []],
            ['/v1/feature-flags', {}],
            ['/v1/auth/get-session', session],
            ['/v1/user/visit', { firstSession: false }],
            ['/v1/workspaces', [workspace]],
            [`/v1/workspaces/${workspace.slug}`, workspace],
            [
              `/v1/workspaces/${workspace.id}/governance/me`,
              {
                membershipId: f.workspace.membershipId,
                role: 'member',
                teams: [],
                capabilities: { manageGovernance: false, canLeave: true },
              },
            ],
            [
              `/v1/workspaces/${workspace.id}/credits`,
              { available: 1000, granted: 1000, used: 0, held: 0, days: [], breakdown: [], series: [] },
            ],
            ['/v1/google-workspace/availability', { configured: true }],
            [`/v1/workspaces/${workspace.id}/google-workspace`, { status: 'disconnected' }],
          ]);
          assert.ok(shell.has(path), `Unexpected browser route ${method} ${path}`);
          return route.fulfill({ status: 200, json: shell.get(path), headers: cors });
        } catch (error) {
          errors.push(error);
          await route.abort().catch(() => {});
        }
      });
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
      page.on('pageerror', error => errors.push(error));
      const text = (value, options = {}) => page.getByText(value, { exact: true, ...options });
      await mkdir(shots, { recursive: true });
      await page.goto(`${origin}/${workspace.slug}/files`);
      await text('No files yet').waitFor();

      const adminMembership = (
        await f.db.platform.query(`SELECT id FROM "${f.workspace.names.schema}".tf_memberships WHERE user_id=$1`, [
          f.signed.admin.id,
        ])
      ).rows[0].id;
      const ledger = randomUUID(),
        mixed = randomUUID(),
        theirs = randomUUID();
      assert.equal(
        (
          await f.call(
            `${base}/${ledger}/content?${new URLSearchParams({ name: 'Old ledger.csv', mediaType: 'text/csv', parentId: 'null' })}`,
            { method: 'PUT', body: Buffer.from('date,amount\n2026-01-01,40\n') },
          )
        ).status,
        200,
      );
      const entryId = randomUUID();
      const privateEntryId = randomUUID();
      assert.equal((await f.share(ledger, 'viewer')).status, 200);
      assert.equal(
        (
          await f.save(privateEntryId, f.command({ kind: 'file', fileId: ledger }), {
            cookie: f.signed.admin.cookie,
          })
        ).status,
        200,
      );
      assert.equal((await f.call(`${base}/${ledger}/trash`, { method: 'PUT', body: { trashed: true } })).status, 200);
      await page.goto(`${origin}/${workspace.slug}/files?section=trash`);
      await page.getByRole('button', { name: 'Delete Old ledger.csv forever' }).click();
      const privatePreview = page.getByRole('dialog');
      await privatePreview.getByText('1 KB of storage will be freed.').waitFor();
      assert.equal(
        await privatePreview.getByText(/This also removes/).count(),
        0,
        'private entries saved by another person do not cause a warning',
      );
      await page.screenshot({ path: `${shots}/delete-forever-private-knowledge.png` });
      await privatePreview.getByRole('button', { name: 'Cancel', exact: true }).click();
      assert.equal((await f.call(`${base}/${ledger}/trash`, { method: 'PUT', body: { trashed: false } })).status, 200);
      const entry = f.command({ kind: 'file', fileId: ledger });
      assert.equal((await f.save(entryId, entry)).status, 200);
      await f.process(entry.commandId);
      assert.equal(
        (
          await f.call(`${base}/${mixed}/folder`, {
            method: 'PUT',
            body: { name: 'Supplier contracts', parentId: null },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await f.call(`${base}/${mixed}/sharing`, {
            method: 'PUT',
            body: { subject: { kind: 'individual', id: adminMembership }, role: 'editor' },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await f.call(
            `${base}/${theirs}/content?${new URLSearchParams({ name: 'Ada signed copy.pdf', mediaType: 'application/pdf', parentId: mixed })}`,
            { method: 'PUT', cookie: f.signed.admin.cookie, body: Buffer.from('%PDF-1.4 signed') },
          )
        ).status,
        200,
      );
      for (const id of [ledger, mixed])
        assert.equal((await f.call(`${base}/${id}/trash`, { method: 'PUT', body: { trashed: true } })).status, 200);
      await page.goto(`${origin}/${workspace.slug}/files?section=trash`);
      await page.getByRole('button', { name: 'Delete Old ledger.csv forever' }).waitFor();
      const storage = page.getByRole('region', { name: 'Storage' });
      await storage.getByText('1 KB', { exact: true }).waitFor();
      await storage.getByText('of 1 GB used, including Trash.').waitFor();
      await storage.getByText('Up to 10 MB per file.').waitFor();
      for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: width === 375 ? 760 : 850 });
        await page.screenshot({ path: `${shots}/trash-${width}.png`, fullPage: true });
      }
      await page.setViewportSize({ width: 1280, height: 850 });
      await page.getByRole('button', { name: 'Delete Supplier contracts forever' }).click();
      const confirm = page.getByRole('dialog');
      await confirm.getByText('“Supplier contracts” can’t be deleted forever yet').waitFor();
      const blockers = confirm.getByRole('list', { name: 'Items owned by other people' });
      assert.deepEqual(await blockers.getByRole('listitem').allTextContents(), ['Ada signed copy.pdfAda Admin']);
      assert.equal(
        await confirm.getByRole('button', { name: 'Delete forever' }).count(),
        0,
        'a folder holding another person’s file offers no permanent deletion',
      );
      await page.screenshot({ path: `${shots}/delete-forever-blocked-1280.png` });
      await confirm.getByRole('button', { name: 'Close' }).first().click();

      f.object.faults.remove = true;
      await page.getByRole('button', { name: 'Delete Old ledger.csv forever' }).click();
      await confirm.getByText('This can’t be undone.', { exact: false }).waitFor();
      await confirm.getByText('1 KB of storage will be freed.').waitFor();
      await confirm.getByText('This also removes its Knowledge entry.', { exact: true }).waitFor();
      await page.screenshot({ path: `${shots}/delete-forever-confirm-1280.png` });
      const removals = () => writes.filter(write => write === `POST /${ledger}/delete-forever`).length;
      await confirm.getByRole('button', { name: 'Delete forever' }).dblclick();
      await text(
        '“Old ledger.csv” can’t be restored, but its deletion hasn’t finished. It still uses storage. Retry deletion from Trash, or it finishes automatically when storage is reachable.',
      ).waitFor();
      assert.equal(removals(), 1, 'a double click sends one permanent deletion');
      await text('Deletion didn’t finish').waitFor();
      assert.equal(
        await page.getByRole('button', { name: 'Restore Old ledger.csv' }).count(),
        0,
        'a deleting item cannot be restored',
      );
      assert.equal((await f.call(`${base}/${ledger}/content`)).status, 404, 'reads stop before bytes are removed');
      assert.ok([...f.object.objects.keys()].length >= 2, 'the failed removal kept the stored bytes');
      for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: width === 375 ? 760 : 850 });
        await page.screenshot({ path: `${shots}/trash-deletion-failed-${width}.png`, fullPage: true });
      }
      await page.setViewportSize({ width: 1280, height: 850 });
      const charged = (await f.call(`${base}/usage`)).json().usedBytes;
      f.object.faults.remove = false;
      await page.getByRole('button', { name: 'Retry deleting Old ledger.csv' }).click();
      await text('“Old ledger.csv” was deleted forever.').waitFor();
      await page.getByRole('button', { name: 'Delete Old ledger.csv forever' }).waitFor({ state: 'detached' });
      assert.equal(
        (await f.call(`${base}/usage`)).json().usedBytes,
        charged - 26,
        'storage is released once the bytes are gone',
      );
      assert.equal(await page.getByRole('button', { name: 'Restore Supplier contracts' }).count(), 1);

      const auto = route =>
        route.fulfill({
          json: { mode: 'auto', revision: 2, rule: null, interpretation: null, actions: [], canManage: true },
          headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' },
        });
      const outdated = randomUUID();
      assert.equal(
        (
          await f.call(
            `${base}/${outdated}/content?${new URLSearchParams({ name: 'Outdated list.csv', mediaType: 'text/csv', parentId: 'null' })}`,
            { method: 'PUT', body: Buffer.from('item,amount\nSeeds,40\n') },
          )
        ).status,
        200,
      );
      assert.equal((await f.call(`${base}/${outdated}/trash`, { method: 'PUT', body: { trashed: true } })).status, 200);
      await page.route('**/settings/action-review', auto);
      await page.reload();
      await page.getByRole('button', { name: 'Delete Outdated list.csv forever' }).click();
      await text('“Outdated list.csv” was deleted forever.').waitFor();
      assert.equal(await confirm.count(), 0, 'Auto deletes forever in one press');
      await page.getByRole('button', { name: 'Delete Supplier contracts forever' }).click();
      await confirm.getByText('“Supplier contracts” can’t be deleted forever yet').waitFor();
      await confirm.getByRole('button', { name: 'Close' }).first().click();
      await page.unroute('**/settings/action-review', auto);
      await page.reload();
      await page.getByRole('button', { name: 'Restore Supplier contracts' }).waitFor();

      const budget = randomUUID(),
        plans = randomUUID(),
        roster = randomUUID();
      const created = await f.call(`${base}/${plans}/folder`, {
        method: 'PUT',
        body: { name: 'Budget plans', parentId: null },
      });
      assert.equal(created.status, 200);
      for (const [id, name, cookie] of [
        [budget, 'Spring budget.csv', f.signed.owner.cookie],
        [roster, 'Shift roster.csv', f.signed.admin.cookie],
      ])
        assert.equal(
          (
            await f.call(
              `${base}/${id}/content?${new URLSearchParams({ name, mediaType: 'text/csv', parentId: 'null' })}`,
              { method: 'PUT', cookie, body: Buffer.from('item,amount\nSeeds,40\n') },
            )
          ).status,
          200,
        );
      const grantRoster = async role =>
        assert.equal(
          (
            await f.call(`${base}/${roster}/sharing`, {
              method: 'PUT',
              cookie: f.signed.admin.cookie,
              body: { subject: { kind: 'individual', id: f.workspace.membershipId }, role },
            })
          ).status,
          200,
        );
      const summary = async id => (await f.call(`${base}/${id}`)).json();
      const menu = page.getByRole('button', { name: 'More file actions' });
      const menuItem = name => page.getByRole('menuitem', { name, exact: true });
      const heading = name => page.getByRole('heading', { name, level: 1 });
      const undo = page.getByRole('button', { name: 'Undo', exact: true });
      const settledShot = async name => {
        await page.waitForFunction(() =>
          document
            .getAnimations()
            .every(
              animation =>
                animation.playState !== 'running' || animation.effect?.getComputedTiming().iterations === Infinity,
            ),
        );
        await page.screenshot({ path: `${shots}/${name}.png` });
      };
      const undoFocused = async () => {
        await undo.waitFor();
        await page
          .waitForFunction(() => document.activeElement?.textContent === 'Undo', null, { timeout: 2000 })
          .catch(() => {});
        assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Undo');
      };

      await page.goto(`${origin}/${workspace.slug}/files?sort=name&order=desc`);
      await page.getByRole('link', { name: 'Spring budget.csv', exact: true }).click();
      await heading('Spring budget.csv').waitFor();
      await text('Seeds').waitFor();
      await menu.click();
      await menuItem('Share').waitFor();
      await settledShot('file-page-menu-1280');
      assert.deepEqual(await page.getByRole('menuitem').allTextContents(), [
        'Add to Knowledge',
        'Add to project',
        'Details',
        'Versions',
        'Copy link',
        'Share',
        'Rename',
        'Move',
        'Move to trash',
      ]);

      await menuItem('Rename').click();
      await page.getByLabel('Name', { exact: true }).fill('Summer budget.csv');
      await page.getByRole('button', { name: 'Rename', exact: true }).click();
      await text('Renamed to “Summer budget.csv”.').waitFor();
      await heading('Summer budget.csv').waitFor();
      await menu.click();
      await menuItem('Move').click();
      const move = page.getByRole('dialog', { name: 'Move “Summer budget.csv”' });
      await move.getByRole('button', { name: 'Budget plans', exact: true }).click();
      await move.getByRole('button', { name: 'Review move to “Budget plans”' }).click();
      await move.getByRole('button', { name: 'Move 1 item' }).click();
      await text('Moved “Summer budget.csv” to “Budget plans”.').waitFor();
      await heading('Summer budget.csv').waitFor();
      assert.equal((await summary(budget)).parentId, plans);

      const plansFor = async role =>
        assert.equal(
          (
            await f.call(`${base}/${plans}/sharing`, {
              method: 'PUT',
              body: { subject: { kind: 'individual', id: f.adminMembership }, role },
            })
          ).status,
          200,
        );
      await page.route('**/settings/action-review', auto);
      await page.reload();
      await heading('Summer budget.csv').waitFor();
      await menu.click();
      await menuItem('Move').click();
      await move.getByRole('button', { name: 'Move to My files', exact: true }).click();
      await text('Moved “Summer budget.csv” to My files.').waitFor();
      assert.equal((await summary(budget)).parentId, null, 'Auto moves at once when nobody gains or loses access');
      await settledShot('file-page-moved-auto-1280');
      await plansFor('viewer');
      await menu.click();
      await menuItem('Move').click();
      await move.getByRole('button', { name: 'Budget plans', exact: true }).click();
      await move.getByRole('button', { name: 'Move to “Budget plans”', exact: true }).click();
      await move.getByText('Gains access: Ada Admin.').waitFor();
      assert.equal((await summary(budget)).parentId, null, 'Auto still asks when the move changes access');
      await settledShot('file-page-move-access-auto-1280');
      await move.getByRole('button', { name: 'Move 1 item' }).click();
      await text('Moved “Summer budget.csv” to “Budget plans”.').waitFor();
      assert.equal((await summary(budget)).parentId, plans);
      await plansFor(null);
      const team = randomUUID();
      await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Reviewers')`, [team]);
      const teamAccess = async role =>
        assert.equal(
          (
            await f.call(`${base}/${plans}/sharing`, {
              method: 'PUT',
              body: { subject: { kind: 'team', id: team }, role },
            })
          ).status,
          200,
        );
      await teamAccess('viewer');
      await menu.click();
      await menuItem('Move').click();
      await move.getByRole('button', { name: 'Move to My files', exact: true }).click();
      await move.getByText('Team access changes, including for people who join a team later.').waitFor();
      assert.equal((await summary(budget)).parentId, plans, 'Auto still asks when only a team without members changes');
      await settledShot('file-page-move-team-auto-1280');
      await move.getByRole('button', { name: 'Cancel', exact: true }).click();
      await teamAccess(null);
      await page.unroute('**/settings/action-review', auto);
      await page.reload();
      await heading('Summer budget.csv').waitFor();

      const filePage = page.url();
      faults.add(`PUT /${budget}/trash`);
      await menu.click();
      await menuItem('Move to trash').click();
      await page
        .getByRole('alert')
        .getByText(
          '“Summer budget.csv”: We couldn’t confirm whether it moved to Trash. Files are being updated. Try again in a few minutes.',
          { exact: true },
        )
        .waitFor();
      assert.equal(page.url(), filePage, 'a failed move keeps the page open');
      await heading('Summer budget.csv').waitFor();
      assert.equal((await summary(budget)).trashed, false);
      await settledShot('file-page-trash-failed-1280');

      await menu.click();
      await menuItem('Move to trash').click();
      await text('“Summer budget.csv” moved to Trash.').waitFor();
      await undoFocused();
      assert.equal(new URL(page.url()).pathname, `/${workspace.slug}/files`);
      assert.equal(new URL(page.url()).search, '?sort=name&order=desc', 'Files keeps the view the file opened from');
      assert.equal(await page.getByRole('alert').count(), 0);
      await settledShot('file-page-trashed-1280');
      const trashedItems = (await f.call(`${base}/library?section=trash&query=&sort=name&order=asc`)).json().items;
      assert.ok(
        trashedItems.some(item => item.id === budget),
        'the file is in Trash',
      );
      await undo.click();
      await text('“Summer budget.csv” restored to its original location.').waitFor();
      assert.deepEqual([(await summary(budget)).trashed, (await summary(budget)).parentId], [false, plans]);

      await page.goto(`${origin}/${workspace.slug}/files?q=Summer&scope=all`);
      await page.getByRole('link', { name: 'Summer budget.csv', exact: true }).click();
      await heading('Summer budget.csv').waitFor();
      await menu.click();
      await menuItem('Move to trash').click();
      await text('“Summer budget.csv” moved to Trash.').waitFor();
      await undoFocused();
      await page.getByRole('link', { name: 'Summer budget.csv', exact: true }).waitFor({ state: 'detached' });
      await page.reload();
      await text('Search results from all sources').waitFor();
      assert.equal(await undo.count(), 0, 'reloading Files does not repeat an old message');

      await grantRoster('editor');
      await page.goto(`${origin}/${workspace.slug}/files/${roster}`);
      await heading('Shift roster.csv').waitFor();
      await menu.click();
      await menuItem('Copy link').waitFor();
      for (const name of ['Rename', 'Move', 'Move to trash', 'Share'])
        assert.equal(await menuItem(name).count(), 0, `an editor is not offered ${name}`);
      await grantRoster('manager');
      await page.reload();
      await menu.click();
      await menuItem('Move to trash').waitFor();
      await grantRoster('viewer');
      await menuItem('Move to trash').click();
      await page
        .getByRole('alert')
        .getByText('“Shift roster.csv”: This item is unavailable, or your access changed. It wasn’t moved to Trash.', {
          exact: true,
        })
        .waitFor();
      await heading('Shift roster.csv').waitFor();
      await menu.click();
      await menuItem('Copy link').waitFor();
      await menuItem('Move to trash').waitFor({ state: 'detached' });
      assert.equal((await summary(roster)).trashed, false);
      assert.deepEqual(errors, []);
      await context.close();
    } finally {
      await browser?.close();
      await server?.close();
      await f.close();
    }
  },
);
