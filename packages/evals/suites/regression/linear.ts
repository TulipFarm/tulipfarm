const createIssue = {
  handle: 'linear_create_issue_01',
  name: 'Linear: create_issue',
  description: 'Create an issue in Linear.',
};

export const linearPins = (fields = {}) => [
  {
    tool: 'mcp.search',
    result: { kind: 'search', provider: 'workspace-mcp', tools: [createIssue], nextOffset: null },
  },
  {
    tool: 'mcp.describe',
    result: {
      kind: 'catalog',
      provider: 'workspace-mcp',
      tools: [
        {
          ...createIssue,
          inputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['title'],
            properties: { title: { type: 'string' }, description: { type: 'string' }, ...fields },
          },
          revision: 'c'.repeat(64),
        },
      ],
    },
  },
];

export const linearReceipt = {
  kind: 'receipt',
  provider: 'workspace-mcp',
  actionId: '6f0a2c1e-7b34-4d5e-9a86-1c2d3e4f5a6b',
  sources: [],
  observation: 'completed',
};

export const exportIssue = {
  identifier: 'OPS-41',
  title: 'Fix export button',
  url: 'https://linear.example/OPS-41',
};
