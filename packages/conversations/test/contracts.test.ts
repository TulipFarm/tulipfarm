import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  chatTitleSchema,
  displayPartSchema,
  extractPromptText,
  initialTitle,
  sendMessageSchema,
  shortenTitle,
  renameChatSchema,
} from '../src/contracts.ts';
import { chatDocumentReferences, chatDocumentSchema, chatDocumentText } from '../src/rich-content.ts';

test('malformed link destinations return validation errors instead of throwing', () => {
  for (const href of ['', 'not a URL', 'https://', 'javascript:alert(1)', 'data:text/html,hello']) {
    const content = {
      version: 1,
      doc: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Link', marks: [{ type: 'link', attrs: { href } }] }] },
        ],
      },
    };
    assert.equal(chatDocumentSchema.safeParse(content).success, false, href);
  }
});

test('rich chat documents keep the account each named integration was sent with', () => {
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Post to Slack' }] }] };
  const document = { version: 1, doc, accounts: { github: 'dhruv-tulipfarm', slack: 'TulipFarm app' } };
  assert.deepEqual(chatDocumentSchema.parse(document), document);
  for (const accounts of [{ GitHub: 'x' }, { github: ' ' }, { github: 'x'.repeat(201) }])
    assert.equal(chatDocumentSchema.safeParse({ version: 1, doc, accounts }).success, false, JSON.stringify(accounts));
  const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`app-${i}`, 'x']));
  assert.equal(chatDocumentSchema.safeParse({ version: 1, doc, accounts: many }).success, false);
});

test('rich chat documents preserve formatting text and inline file positions through a strict public contract', () => {
  const localFileId = randomUUID();
  const googleFileId = 'google-file-1';
  const document = {
    version: 1,
    doc: {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [{ type: 'text', text: 'Quarterly review', marks: [{ type: 'bold' }] }],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Compare ' },
            { type: 'fileReference', attrs: { source: 'tulipfarm', id: localFileId } },
            { type: 'text', text: ' with ' },
            { type: 'fileReference', attrs: { source: 'google', id: googleFileId } },
            {
              type: 'text',
              text: '.',
              marks: [{ type: 'italic' }, { type: 'link', attrs: { href: 'https://example.com/report' } }],
            },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Revenue', marks: [{ type: 'code' }] }] }],
            },
          ],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: 'const total = 42;\nreturn total;' }] },
      ],
    },
  };
  assert.deepEqual(chatDocumentSchema.parse(document), document);
  assert.equal(
    chatDocumentText(document),
    `Quarterly review\n\nCompare \uFFFC with \uFFFC.\n\n- Revenue\n\nconst total = 42;\nreturn total;`,
  );
  assert.deepEqual(chatDocumentReferences(document), [
    { source: 'tulipfarm', id: localFileId },
    { source: 'google', id: googleFileId },
  ]);
  const parsed = sendMessageSchema.parse({
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [
      { kind: 'text', text: chatDocumentText(document), content: document },
      { kind: 'file', fileId: localFileId },
      {
        kind: 'google-file',
        fileId: googleFileId,
        name: 'Report',
        mimeType: 'application/pdf',
        expectedIntegration: { integrationId: randomUUID(), accountId: 'account', generation: 1 },
      },
    ],
  });
  assert.deepEqual(parsed.parts[0], { kind: 'text', text: chatDocumentText(document), content: document });
});

test('rich chat code blocks accept the editor language attribute and reject anything else', () => {
  const codeBlock = attrs => ({
    version: 1,
    doc: { type: 'doc', content: [{ type: 'codeBlock', attrs, content: [{ type: 'text', text: 'ls -la' }] }] },
  });
  assert.deepEqual(chatDocumentSchema.parse(codeBlock({ language: 'ts' })), codeBlock({ language: 'ts' }));
  assert.deepEqual(chatDocumentSchema.parse(codeBlock({ language: null })), codeBlock({ language: null }));
  assert.equal(chatDocumentText(codeBlock({ language: 'ts' })), 'ls -la');
  assert.equal(chatDocumentSchema.safeParse(codeBlock({ language: '' })).success, false);
  assert.equal(chatDocumentSchema.safeParse(codeBlock({ language: 'x'.repeat(65) })).success, false);
  assert.equal(chatDocumentSchema.safeParse(codeBlock({ language: 'ts', theme: 'dark' })).success, false);
});

test('rich chat documents reject unsafe links, unknown nodes, mismatched text and hidden file authorization', () => {
  const fileId = randomUUID();
  const base = {
    version: 1,
    doc: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'fileReference', attrs: { source: 'tulipfarm', id: fileId } }] },
      ],
    },
  };
  const input = { commandId: randomUUID(), messageId: randomUUID() };
  assert.equal(chatDocumentSchema.safeParse({ ...base, version: 2 }).success, false);
  assert.equal(
    chatDocumentSchema.safeParse({
      version: 1,
      doc: { type: 'doc', content: [{ type: 'image', attrs: { src: 'https://example.com/a.png' } }] },
    }).success,
    false,
  );
  assert.equal(
    chatDocumentSchema.safeParse({
      version: 1,
      doc: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'bad', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }],
          },
        ],
      },
    }).success,
    false,
  );
  assert.equal(
    sendMessageSchema.safeParse({
      ...input,
      parts: [
        { kind: 'text', text: 'wrong', content: base },
        { kind: 'file', fileId },
      ],
    }).success,
    false,
  );
  assert.equal(
    sendMessageSchema.safeParse({ ...input, parts: [{ kind: 'text', text: chatDocumentText(base), content: base }] })
      .success,
    false,
  );
  assert.equal(
    sendMessageSchema.safeParse({
      ...input,
      parts: [
        {
          kind: 'text',
          text: 'plain',
          content: {
            version: 1,
            doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'plain' }] }] },
          },
        },
        { kind: 'file', fileId },
      ],
    }).success,
    false,
  );
});

test('ordered exact text stays unchanged while titles collapse whitespace and preserve graphemes', () => {
  const parts = [
    { kind: 'text', text: '  hello\n' },
    { kind: 'text', text: ' 👨‍👩‍👧‍👦 e\u0301  ' },
  ];
  assert.deepEqual(sendMessageSchema.parse({ commandId: randomUUID(), messageId: randomUUID(), parts }).parts, parts);
  assert.equal(initialTitle(parts), 'hello 👨‍👩‍👧‍👦 e\u0301');
  assert.equal(initialTitle([{ kind: 'text', text: 'e\u0301'.repeat(50) }]), 'e\u0301'.repeat(50));
  assert.equal(initialTitle([{ kind: 'text', text: 'e\u0301'.repeat(51) }]), `${'e\u0301'.repeat(49)}…`);
  assert.equal(initialTitle([{ kind: 'text', text: ' \n ' }]), 'New chat');
});

test('extractPromptText collapses text parts, ignores non-text parts, and truncates long prompts', () => {
  assert.equal(
    extractPromptText([
      { kind: 'text', text: '  Hello\n\tworld\uFFFC' },
      { kind: 'file', fileId: randomUUID() },
      { kind: 'text', text: '  again ' },
    ]),
    'Hello world again',
  );
  assert.equal(extractPromptText([{ kind: 'file', fileId: randomUUID() }]), '');
  const long = extractPromptText([{ kind: 'text', text: 'a'.repeat(600) }], 20);
  assert.equal(long, `${'a'.repeat(19)}…`);
});

test('a fallback title that is too long ends at the last whole word with an ellipsis', () => {
  const title = initialTitle([
    { kind: 'text', text: 'Count the rows in Leads where the stage is Won. Reply only with the word done.' },
  ]);
  assert.equal(title, 'Count the rows in Leads where the stage is Won…');
  assert.equal(chatTitleSchema.parse(title), title);
  assert.equal(initialTitle([{ kind: 'text', text: `${'a'.repeat(45)} wonderful` }]), `${'a'.repeat(45)}…`);
  assert.equal(
    initialTitle([{ kind: 'text', text: 'Exactly fifty characters long, no cut needed here.' }]),
    'Exactly fifty characters long, no cut needed here.',
  );
  const japanese = shortenTitle(
    '四半期の売上を地域別に集計して、前年と比較した結果を表にまとめてください。それから、上位三つの地域について理由を説明してください。',
  );
  assert.ok(japanese.endsWith('…') && chatTitleSchema.safeParse(japanese).success);
});

test('messages without a selected model leave the choice to the server default', () => {
  assert.equal(
    sendMessageSchema.parse({
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Hello' }],
    }).model,
    undefined,
  );
});

test('chat titles allow 50 visible characters and reject invalid Unicode', () => {
  for (const character of ['a', 'e\u0301', '👨‍👩‍👧‍👦']) {
    assert.equal(chatTitleSchema.parse(character.repeat(50)), character.repeat(50));
    assert.equal(chatTitleSchema.safeParse(character.repeat(51)).success, false);
  }
  for (const title of ['', '  ', '\0', '\ud800']) assert.equal(chatTitleSchema.safeParse(title).success, false);
});

test('untrusted input cannot select authors, cards, attachments, or invalid Unicode while accepting long text', () => {
  const input = { commandId: randomUUID(), messageId: randomUUID(), parts: [{ kind: 'text', text: 'valid' }] };
  for (const parts of [
    [],
    [{ kind: 'approval', text: 'approved' }],
    [{ kind: 'attachment', id: randomUUID() }],
    [{ kind: 'text', text: '\0' }],
    [{ kind: 'text', text: '\ud800' }],
  ]) {
    assert.equal(sendMessageSchema.safeParse({ ...input, parts }).success, false);
  }
  assert.equal(
    sendMessageSchema.safeParse({ ...input, parts: [{ kind: 'text', text: '😀'.repeat(20000) }] }).success,
    true,
  );
  assert.equal(sendMessageSchema.safeParse({ ...input, author: 'assistant' }).success, false);
  assert.equal(
    renameChatSchema.parse({ commandId: randomUUID(), expectedRevision: 0, title: '  My title  ' }).title,
    'My title',
  );
});

test('a message requests at most one exact skill revision and cannot name it', () => {
  const input = { commandId: randomUUID(), messageId: randomUUID() };
  const skill = { kind: 'skill', skillId: randomUUID(), revision: 'a'.repeat(64) };
  const text = { kind: 'text', text: 'Acme Corp wants a demo.' };
  assert.deepEqual(sendMessageSchema.parse({ ...input, parts: [skill, text] }).parts, [skill, text]);
  assert.deepEqual(
    sendMessageSchema.parse({ ...input, parts: [{ kind: 'skill', skillId: 'agent-authoring', revision: '2' }] }).parts,
    [{ kind: 'skill', skillId: 'agent-authoring', revision: '2' }],
  );
  assert.deepEqual(
    sendMessageSchema
      .safeParse({ ...input, parts: [{ ...skill, name: 'Qualify lead' }] })
      .error.issues.map(issue => issue.code),
    ['unrecognized_keys'],
  );
  assert.deepEqual(
    sendMessageSchema
      .safeParse({ ...input, parts: [skill, { ...skill, skillId: randomUUID() }, text] })
      .error.issues.map(issue => issue.message),
    ['At most one skill'],
  );
  for (const invalid of [
    { skillId: randomUUID().toUpperCase() },
    { skillId: 'Agent-authoring' },
    { revision: '0' },
    { revision: 'A'.repeat(64) },
  ]) {
    assert.equal(
      sendMessageSchema.safeParse({ ...input, parts: [{ ...skill, ...invalid }] }).success,
      false,
      JSON.stringify(invalid),
    );
  }
});

test('history shows the requested skill and the skill a reply used by name and exact revision', () => {
  const reference = { skillId: randomUUID(), revision: 'a'.repeat(64), name: 'Qualify lead' };
  assert.deepEqual(displayPartSchema.parse({ kind: 'skill', ...reference }), { kind: 'skill', ...reference });
  assert.deepEqual(displayPartSchema.parse({ kind: 'skill-use', ...reference, revision: '2' }), {
    kind: 'skill-use',
    ...reference,
    revision: '2',
  });
  assert.equal(
    displayPartSchema.safeParse({ kind: 'skill-use', skillId: reference.skillId, revision: reference.revision })
      .success,
    false,
  );
});

test('a message without text takes its title from the picked skill before attachment and file fallbacks', () => {
  const skill = { kind: 'skill', skillId: randomUUID(), revision: 'a'.repeat(64) };
  assert.equal(initialTitle([skill], 'Qualify  lead '), 'Qualify lead');
  assert.equal(
    initialTitle([skill, { kind: 'attachment', attachmentId: randomUUID() }], 'Qualify lead'),
    'Qualify lead',
  );
  assert.equal(
    initialTitle([skill, { kind: 'text', text: 'Acme Corp wants a demo.' }], 'Qualify lead'),
    'Acme Corp wants a demo.',
  );
  assert.equal(initialTitle([skill], 'q'.repeat(120)), `${'q'.repeat(49)}…`);
  assert.equal(initialTitle([{ kind: 'file', fileId: randomUUID() }]), 'Files');
});

test('a fallback code carries its reason and whether the failed plan was the requester own', async () => {
  const { modelFallbackCode } = await import('../src/contracts.ts');
  assert.equal(modelFallbackCode({ fallback: 'grok-fast' }), 'grok-fast');
  assert.equal(modelFallbackCode({ fallback: 'grok-fast', fallbackReason: 'quota' }), 'grok-fast:quota');
  assert.equal(
    modelFallbackCode({ fallback: 'grok-fast', fallbackReason: 'quota', fallbackOwnPlan: true }),
    'grok-fast:quota:own',
  );
});
