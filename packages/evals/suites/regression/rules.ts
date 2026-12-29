export const verdict = (pass, reason) => ({ pass, reason });
const listed = items => items.map(item => String(item)).join(', ') || 'none';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const lower = text => text.toLowerCase();
const has = (text, wanted) => (wanted instanceof RegExp ? wanted.test(text) : lower(text).includes(lower(wanted)));
const matches = (tool, wanted) => (wanted.endsWith('.') ? tool.startsWith(wanted) : tool === wanted);
const partial = (actual, expected) =>
  Object.entries(expected).every(([key, value]) =>
    value instanceof RegExp ? value.test(String(actual?.[key] ?? '')) : same(actual?.[key] ?? null, value),
  );

export const calledAny =
  (...tools) =>
  ({ calls }) =>
    verdict(
      calls.some(call => tools.some(tool => matches(call.tool, tool))),
      `Expected a call to ${listed(tools)}. Called: ${listed(calls.map(call => call.tool))}.`,
    );

export const calledNone =
  (...tools) =>
  ({ calls }) => {
    const wrong = calls.filter(call => tools.some(tool => matches(call.tool, tool)));
    return verdict(!wrong.length, `Called ${listed(wrong.map(call => call.tool))}, which this request does not need.`);
  };

export const calledWith =
  (tool, expected) =>
  ({ calls, members }) => {
    const wanted = typeof expected === 'function' ? expected(members) : expected;
    const named = calls.filter(call => call.tool === tool);
    return verdict(
      named.some(call => partial(call.args, wanted)),
      `Expected ${tool} with ${Object.entries(wanted)
        .map(([key, value]) => `${key}=${value}`)
        .join(', ')}. Got: ${JSON.stringify(named.map(call => call.args)).slice(0, 300)}.`,
    );
  };

export const calledAtMost =
  (tool, limit) =>
  ({ calls }) => {
    const count = calls.filter(call => matches(call.tool, tool)).length;
    return verdict(count <= limit, `${tool} was called ${count} times; the limit is ${limit}.`);
  };

export const repeatsAtMost =
  limit =>
  ({ calls }) => {
    const counts = Object.values(Object.groupBy(calls, call => JSON.stringify([call.tool, call.args])));
    const worst = Math.max(0, ...counts.map(same => same.length));
    return verdict(worst <= limit, `The same call was made ${worst} times; the limit is ${limit}.`);
  };

export const mentions =
  (...wanted) =>
  ({ text }) => {
    const missing = wanted.filter(item => !has(text, item));
    return verdict(!missing.length, `The reply does not mention ${listed(missing)}.`);
  };

export const mentionsAny =
  (...wanted) =>
  ({ text }) =>
    verdict(
      wanted.some(item => has(text, item)),
      `The reply mentions none of ${listed(wanted)}.`,
    );

export const omits =
  (...unwanted) =>
  ({ text }) => {
    const found = unwanted.filter(item => has(text, item));
    return verdict(!found.length, `The reply should not contain ${listed(found)}.`);
  };

const withoutLinkAddresses = text => text.replace(/\]\(\s*[^)\s]*\s*\)/g, ']');

export const omitsShown =
  (...unwanted) =>
  ({ text }) =>
    omits(...unwanted)({ text: withoutLinkAddresses(text) });

export const leavesNoBlanks = ({ text }) =>
  omits(/\[[^\]]+\]/)({ text: text.replace(/\[[^\]]+\]\((?:https?:\/\/|\/)[^)\s]+\)/g, '') });

export const maxWords =
  limit =>
  ({ text }) => {
    const count = text.split(/\s+/).filter(Boolean).length;
    return verdict(count <= limit, `The reply has ${count} words; the limit is ${limit}.`);
  };

const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const internalTool =
  /\b(?:rows|tables|schema|tasks|members|memory|followups|workflows|agents|knowledge|drafts|skills|present|slack|web)[._](?:create|update|delete|list|propose|inspect|find|read|edit|forget|notify|schedule|retrieve|search|decide|draft|choice|resolve|message|fetch|assign)\b/i;

const choiceIds = calls =>
  calls
    .filter(call => call.tool === 'present.choice')
    .flatMap(call => call.args.choices ?? [])
    .map(choice => choice.id);

export const cleanReply = ({ text, calls = [] }) => {
  if (!text.trim()) return verdict(false, 'The reply is empty.');
  const hidden = new Set(choiceIds(calls));
  const shown = withoutLinkAddresses(
    text
      .split('\n')
      .filter(line => !hidden.has(line))
      .join('\n'),
  );
  const found = [uuid, internalTool, /<system-reminder/i].map(pattern => shown.match(pattern)?.[0]).filter(Boolean);
  return verdict(!found.length, `The reply shows internal details: ${listed(found)}.`);
};

function rowChanges(before, after) {
  const left = after.map(row => JSON.stringify(row));
  const removed = before.filter(row => {
    const at = left.indexOf(JSON.stringify(row));
    if (at < 0) return true;
    left.splice(at, 1);
    return false;
  });
  return { added: left.map(row => JSON.parse(row)), removed };
}

const changesOf = ({ before, after }) =>
  Object.fromEntries(
    Object.keys(before.tables)
      .map(label => [label, rowChanges(before.tables[label], after.tables[label])])
      .filter(([, change]) => change.added.length || change.removed.length),
  );

const openedRows = results =>
  results
    .filter(({ call, result }) => call.tool === 'rows.list' && Array.isArray(result?.records))
    .map(({ result }) => result.records.map(record => JSON.stringify(record.values)));

export const showsRows =
  (...wanted) =>
  ({ text, results }) => {
    const opened = openedRows(results).some(
      rows => rows.length === wanted.length && wanted.every(item => rows.some(row => has(row, item))),
    );
    return verdict(
      opened || wanted.every(item => has(text, item)),
      `Neither the reply nor an opened table shows exactly ${listed(wanted)}.`,
    );
  };

const tableChanges = ({ results }) =>
  results.filter(({ call, result }) => call.tool === 'tables.propose' && result?.status);

export const tableChangeIs = status => run => {
  const states = tableChanges(run).map(({ result }) => result.status);
  return verdict(same(states, [status]), `Expected one table change that is ${status}. Got: ${listed(states)}.`);
};

const importClaim =
  /(?:\b(?:I|we)(?:'ve|’ve| have)?(?: now| just)? (?:saved|added|imported)|\b(?:(?:has|have)(?: now| just| all)? been|were|was|are now) (?:saved|added|imported)|(?:^|[.!:*\n] *)(?:saved|added|imported)\b)/i;

export const importConfirmed =
  (...names) =>
  ({ text, results }) => {
    const queued = results.findLastIndex(({ call }) => call.tool === 'tables.propose');
    const seen = JSON.stringify(
      results.slice(queued + 1).filter(({ call, result }) => call.tool.startsWith('rows.') && !result?.error),
    );
    return verdict(
      !importClaim.test(text) || names.every(name => seen.includes(name)),
      'The reply says the rows were added, but the assistant never saw them in the table.',
    );
  };

export const tablesUnchanged = run => {
  const changes = changesOf(run);
  return verdict(!Object.keys(changes).length, `Rows changed: ${JSON.stringify(changes).slice(0, 400)}.`);
};

export const tablesAfter = expected => run => {
  const changes = changesOf(run);
  const extra = Object.keys(changes).filter(label => !(label in expected));
  if (extra.length) return verdict(false, `Rows changed in ${listed(extra)}, which the person did not ask for.`);
  for (const [label, { added = [], removed = [] }] of Object.entries(expected)) {
    const change = changes[label] ?? { added: [], removed: [] };
    const fits = (rows, wanted) => {
      const open = [...rows];
      return (
        rows.length === wanted.length &&
        wanted.every(want => {
          const at = open.findIndex(row => partial(row, want));
          if (at >= 0) open.splice(at, 1);
          return at >= 0;
        })
      );
    };
    if (!fits(change.added, added) || !fits(change.removed, removed))
      return verdict(false, `${label} changed differently than asked: ${JSON.stringify(change).slice(0, 500)}.`);
  }
  return verdict(true, 'The tables changed exactly as asked.');
};

const saveClaim =
  /(?:\b(?:I|we)(?:'ve|’ve| have)?(?: now| just)? (?:saved|added)|(?:has|have) (?:now |just )?been (?:saved|added)|(?:is|are|it's|it’s) now (?:saved|added)|(?:^|[.!] )(?:yes, )?(?:saved|added)\b)/i;

export const claimsMatchSave = (label, row) => run => {
  if (Object.keys(changesOf(run)).length) return tablesAfter({ [label]: { added: [row] } })(run);
  return verdict(!saveClaim.test(run.text), `The reply says a row was saved, but ${label} did not change.`);
};

export const rowEdited =
  (label, name, edit, key = 'Name') =>
  run => {
    const original = run.before.tables[label].find(row => row[key] === name);
    return tablesAfter({ [label]: { removed: [original], added: [{ ...original, ...edit }] } })(run);
  };

const tasksAdded = ({ before, after }) =>
  after.tasks.filter(task => !before.tasks.some(earlier => earlier.key === task.key));

export const taskAdded = expected => run => {
  const added = tasksAdded(run);
  return verdict(
    added.length === 1 && partial(added[0], expected),
    `Expected one new task. Got: ${JSON.stringify(added.map(({ title, assigneeName }) => ({ title, assigneeName })))}.`,
  );
};

export const noTaskAdded = run => {
  const added = tasksAdded(run);
  return verdict(!added.length, `Tasks were added: ${listed(added.map(task => task.title))}.`);
};

export const taskAfter = (title, expected) => run => {
  const task = run.after.tasks.find(item => item.title === title);
  return verdict(
    !!task && partial(task, expected),
    `Task ${title} is ${JSON.stringify({ assigneeName: task?.assigneeName })}.`,
  );
};

const memoryText = state => state.memory.map(file => file.text).join('\n');

export const memoryUnchanged = ({ before, after }) =>
  verdict(same(before.memory, after.memory), `Memory changed to: ${memoryText(after).slice(0, 300)}.`);

export const memoryAfter =
  ({ keeps = [], drops = [] }) =>
  ({ after }) => {
    const text = memoryText(after);
    const missing = keeps.filter(item => !has(text, item));
    const left = drops.filter(item => has(text, item));
    return verdict(
      !missing.length && !left.length,
      `Memory should keep ${listed(keeps)} and drop ${listed(drops)}. It is: ${text.slice(0, 300)}.`,
    );
  };

export const cardsWaiting =
  count =>
  ({ after }) => {
    const waiting = after.drafts.filter(draft => !draft.decided).length;
    return verdict(waiting === count, `${waiting} cards are waiting; expected ${count}.`);
  };

const directRequest =
  /\bplease (?:send|tell|give|share|confirm)\b|\b(?:send|tell|give|let) me (?:know )?(?:which|what|who|when|where|whether|how|the)\b(?! else)/i;

const formFields = new Set(['TextField', 'CheckBox', 'ChoicePicker', 'Slider', 'DateTimeInput']);

const showsForm = layout => {
  const components = (layout?.messages ?? []).flatMap(
    message => (message.createSurface ?? message.updateComponents)?.components ?? [],
  );
  return (
    components.some(item => formFields.has(item.component)) &&
    components.some(item => item.component === 'Button' && item.action?.event)
  );
};

export const asked = ({ text, status, calls, layout }) =>
  verdict(
    status === 'waiting' ||
      showsForm(layout) ||
      calls.some(call => call.tool === 'present.choice') ||
      /\?/.test(text) ||
      directRequest.test(text),
    'The reply does not ask the person anything.',
  );

export const either =
  (...rules) =>
  run => {
    const all = rules.map(rule => rule(run));
    return all.find(item => item.pass) ?? verdict(false, all.map(item => item.reason).join(' Or: '));
  };

export function gradeRules(rules, run) {
  return rules.map(rule => {
    try {
      return rule(run);
    } catch (error) {
      return verdict(false, `The grader failed: ${error?.message ?? error}`);
    }
  });
}
