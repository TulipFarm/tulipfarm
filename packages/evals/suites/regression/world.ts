import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createConversationExecutor } from '@tulipfarm/conversations/runtime';
import { configureKeepPersonalMemory as configurePackageMemory } from '@tulipfarm/conversations/personal-memory';
import { activeGeneration, projectWorkspaceMemberProfile, readRecords } from '../../../tables/dist/store.js';
import { createTableExecution } from '../../../tables/dist/execution.js';
import { createTableWithRows, tableDefinition } from '../../../tables/test/fixture.ts';
import { seedPlatformUser } from '../../../workspace-storage/test/integration/fixture.ts';
import {
  configureKeepPersonalMemory,
  createPersonalMemoryService,
} from '../../../conversations/src/personal-memory.ts';
import { conversationFixture } from '../../../conversations/test/fixture.ts';
import { fakeKeep } from '../../../conversations/test/fake-keep.ts';
import { createChatTools } from '../../../agents/src/tools.ts';
import { tableExecutionAccess } from '../../../../apps/worker/src/table-access.ts';

export const people = [
  { key: 'funmi', name: 'Funmi Adeyemi', email: 'funmi@example.test', team: 'Operations', manager: true },
  { key: 'yanting', name: 'Yanting Liu', email: 'yanting@example.test', team: 'Sales' },
  { key: 'omarh', name: 'Omar Haddad', email: 'omar.haddad@example.test', team: 'Support' },
  { key: 'omars', name: 'Omar Siddiqui', email: 'omar.siddiqui@example.test', team: 'Sales' },
  { key: 'hector', name: 'Hector Salinas', email: 'hector@example.test', team: 'Operations' },
];

export const pendingInvitation = 'meera@example.test';

const text = label => ({ label, kind: 'text', required: false, maxLength: 2000 });
const number = label => ({ label, kind: 'numeric', required: false, precision: 12, scale: 2 });
const date = label => ({ label, kind: 'date', required: false });
const select = (label, ...options) => ({ label, kind: 'single-select', required: false, options });

export const tables = {
  Leads: {
    team: 'Sales',
    fields: [
      text('Name'),
      text('Company'),
      text('Email'),
      select('Stage', 'New', 'Contacted', 'Qualified', 'Won', 'Lost'),
      number('Value'),
      text('Notes'),
    ],
    rows: [
      ['Ines Duarte', 'Harbor Lane Studio', 'ines@harborlane.example', 'Qualified', '12000', 'Wants a security review'],
      ['Jonas Weber', 'Kiteworks Bakery', 'jonas@kitebakery.example', 'New', '3500', null],
      ['Salma Nasser', 'Bluefin Logistics', 'salma@bluefin.example', 'Contacted', '18000', 'Asked for a call in March'],
      ['Ravi Menon', 'Cedar & Finch', 'ravi@cedarfinch.example', 'Qualified', '9500', null],
      ['Chloe Martin', 'Oakridge Dental', 'chloe@oakridge.example', 'Won', '7200', 'Signed'],
      ['Teo Alvarez', 'Pinecrest Tours', 'teo@pinecrest.example', 'Lost', '4000', 'Went with a cheaper option'],
      ['Aisha Karim', 'Lumen Optics', 'aisha@lumenoptics.example', 'New', '22000', null],
    ],
  },
  'Leads archive': {
    team: 'Sales',
    fields: [text('Name'), text('Company'), select('Stage', 'Won', 'Lost')],
    rows: [
      ['Per Lindqvist', 'Fjord Supply', 'Lost'],
      ['Nadia Petrova', 'Birch Interiors', 'Won'],
    ],
  },
  Customers: {
    team: 'Operations',
    fields: [
      text('Name'),
      select('Plan', 'Starter', 'Growth', 'Scale'),
      select('Status', 'Active', 'Churned'),
      date('Renewal'),
      number('Monthly fee'),
    ],
    rows: [
      ['Oakridge Dental', 'Growth', 'Active', '2027-03-01', '600'],
      ['Birch Interiors', 'Starter', 'Active', '2027-01-15', '150'],
      ['Quill & Co', 'Scale', 'Active', '2027-06-30', '2400'],
      ['Saffron Kitchens', 'Growth', 'Churned', null, '600'],
    ],
  },
  'Support tickets': {
    team: 'Support',
    fields: [
      text('Title'),
      text('Customer'),
      select('Priority', 'Low', 'Medium', 'High'),
      select('Status', 'Open', 'Waiting', 'Closed'),
    ],
    rows: [
      ['Export button does nothing', 'Oakridge Dental', 'High', 'Open'],
      ['Wrong tax on March bill', 'Quill & Co', 'High', 'Open'],
      ['How do I add a teammate?', 'Birch Interiors', 'Low', 'Closed'],
      ['Login email arrives late', 'Quill & Co', 'Medium', 'Waiting'],
    ],
  },
  Suppliers: { team: 'Operations', fields: [text('Name'), text('Category'), text('Contact')], rows: [] },
};

export const contacts = {
  Contacts: {
    team: 'Sales',
    fields: [
      text('Name'),
      text('Company'),
      text('Email'),
      select('Status', 'New', 'Contacted', 'Qualified', 'Customer'),
    ],
    rows: [
      ['Jonas Becker', 'Alder Freight', 'jonas@alderfreight.example', 'New'],
      ['Salma Okoye', 'Mistral Clinics', 'salma@mistralclinics.example', 'Contacted'],
      ['Lena Fischer', 'Tidewater Labs', 'lena@tidewater.example', 'Qualified'],
      ['Tariq Aziz', 'Copper Kettle', 'tariq@copperkettle.example', 'New'],
    ],
  },
};

export const memoryLines = [
  '- Prefers short answers.',
  '- Runs operations at a 12-person company in Lagos.',
  '- Reports go out on Thursdays.',
];

export const seededTasks = [
  { title: 'Renew the domain', assignee: 'hector' },
  { title: 'Prepare the Q1 board update', assignee: 'funmi' },
];

const typed = (field, value) => {
  if (value === null) return null;
  if (field.kind === 'single-select')
    return { kind: 'single-select', optionId: field.options.find(option => option.label === value).id };
  return { kind: field.kind, value };
};

export const plain = (field, value) => {
  if (!value) return null;
  if (value.kind === 'single-select') return field.options.find(option => option.id === value.optionId)?.label ?? null;
  if (value.kind === 'numeric') return String(Number(value.value));
  return value.value ?? value;
};

const currentKeep = new AsyncLocalStorage();
const keepClient = new Proxy({}, { get: (_, key) => currentKeep.getStore()?.client[key] });

export function withWorld(options, use) {
  configureKeepPersonalMemory({ client: keepClient });
  configurePackageMemory({ client: keepClient });
  const keep = fakeKeep();
  return currentKeep.run(keep, async () => {
    const world = await openWorld(keep, options);
    try {
      return await use(world);
    } finally {
      await world.close();
    }
  });
}

async function openWorld(keep, { permissionMode = 'auto', memory = true, extraTables = {} } = {}) {
  const f = await conversationFixture();
  const { close } = f;
  try {
    const w = f.workspace;
    const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
    const teams = Object.fromEntries(['Operations', 'Sales', 'Support'].map(name => [name, randomUUID()]));
    for (const [name, id] of Object.entries(teams))
      await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,$2)`, [id, name]);
    const members = {};
    for (const person of people) {
      const owner = person.manager === true;
      const userId = owner ? w.userId : randomUUID();
      const membershipId = owner ? w.membershipId : randomUUID();
      await seedPlatformUser(f.db.platform, { id: userId, name: person.name, email: person.email });
      if (!owner)
        await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
          membershipId,
          userId,
        ]);
      const [{ member_id: memberId }] = (
        await f.db.platform.query(`SELECT member_id FROM ${f.table('tf_workspace_member_accounts')} WHERE user_id=$1`, [
          userId,
        ])
      ).rows;
      await f.runtime.transaction(w.id, commonCompatibility, tx =>
        projectWorkspaceMemberProfile(tx, {
          memberId,
          membershipId,
          profile: { id: userId, revision: '1', name: person.name, email: person.email, image: null },
        }),
      );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,$3)`,
        [membershipId, teams[person.team], owner ? 'manager' : 'member'],
      );
      members[person.key] = { ...person, userId, membershipId };
    }
    for (const id of [teams.Sales, teams.Support])
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,'manager')`,
        [w.membershipId, id],
      );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_invitations')}(id,issuer_membership_id,kind,email,token_hash,assignments) VALUES($1,$2,'email',$3,$4,$5)`,
      [
        randomUUID(),
        w.membershipId,
        pendingInvitation,
        '0'.repeat(64),
        { teams: [{ id: teams.Support, name: 'Support', role: 'member' }], policies: [] },
      ],
    );
    const seeded = {};
    const revision = 'a'.repeat(40);
    for (const [label, source] of Object.entries({ ...tables, ...extraTables })) {
      const fields = source.fields.map(field => ({
        ...field,
        id: randomUUID(),
        ...(field.options
          ? { options: field.options.map(option => ({ id: randomUUID(), label: option, retired: false })) }
          : {}),
      }));
      const created = await createTableWithRows({
        db: f.db,
        workspace: w,
        runtime: f.runtime,
        revision,
        definition: tableDefinition({ owningTeamId: teams[source.team], label, fields }),
        hooks: { readableFiles: async () => new Set() },
        records: source.rows.map(row => ({
          values: Object.fromEntries(fields.map((field, index) => [field.id, typed(field, row[index])])),
        })),
      });
      seeded[label] = { id: created.tableId, fields };
    }
    await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1`, [revision]);
    await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='auto' WHERE id=1`);
    const personalMemory = createPersonalMemoryService(f.runtime);
    if (memory)
      await personalMemory.saveFile(w.id, w.userId, {
        path: '/profile.md',
        content: memoryLines.join('\n'),
        expectedRevisionId: null,
      });
    const setupChat = randomUUID();
    await f.store.create(w.id, w.userId, { chatId: setupChat, commandId: randomUUID() });
    const runTool = async call => {
      const sent = await f.store.send(w.id, w.userId, setupChat, {
        commandId: randomUUID(),
        messageId: randomUUID(),
        parts: [{ kind: 'text', text: 'Set up the workspace.' }],
      });
      let output;
      await createConversationExecutor(f.runtime, async ({ executeTool }) => {
        output = (
          await executeTool(
            call.tool,
            false,
            context => createChatTools(context.runtime).invokeWithSources(context, call),
            [],
            call,
          )
        ).result;
        return { text: 'Done.', sources: [] };
      }).process({ workspaceId: w.id, conversationId: setupChat, turnId: sent.turnId, generation: 0 });
      return output;
    };
    for (const task of seededTasks) {
      const output = await runTool({
        tool: 'tasks.create',
        title: task.title,
        assignee: `member:${members[task.assignee].membershipId}`,
      });
      if (output?.error) throw new Error(`Task setup failed: ${JSON.stringify(output).slice(0, 300)}`);
    }
    if (permissionMode === 'ask')
      await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='legacy' WHERE id=1`);
    const rows = async label => {
      const table = seeded[label];
      return f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const records = await readRecords(tx, await activeGeneration(tx, table.id), { after: null, limit: 1000 });
        return records.map(record =>
          Object.fromEntries(table.fields.map(field => [field.label, plain(field, record.values[field.id])])),
        );
      });
    };
    const advance = createTableExecution({
      ...tableExecutionAccess,
      resolveMigrationCredential: async () => f.db.login(w, 'migration'),
    });
    const applyImport = async proposalId => {
      let state;
      for (let step = 0; step < 20 && state !== 'completed' && state !== 'blocked'; step++)
        state = await advance(w.id, proposalId);
      if (state !== 'completed') throw new Error(`The test workspace could not apply an import (${state})`);
    };
    const snapshot = async () => {
      const data = {};
      for (const label of Object.keys(seeded)) data[label] = await rows(label);
      const listed = await runTool({ tool: 'tasks.list', limit: 50 });
      return { tables: data, tasks: listed };
    };
    return { ...f, actor, members, teams, seeded, personalMemory, keep, rows, runTool, applyImport, snapshot };
  } catch (error) {
    await close();
    throw error;
  }
}
