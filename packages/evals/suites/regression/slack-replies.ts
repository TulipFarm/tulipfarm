import { define, page } from './define.ts';
import { asked, calledNone, mentionsAny, noTaskAdded, rowEdited, tablesAfter, tablesUnchanged } from './rules.ts';

const verdict = (pass, reason) => ({ pass, reason });
const blocksOf = run => run.layout?.slack?.blocks ?? [];
const walk = value =>
  Array.isArray(value)
    ? value.flatMap(walk)
    : value && typeof value === 'object'
      ? [value, ...Object.values(value).flatMap(walk)]
      : [];
const partsOf = run => walk(blocksOf(run));
const ofType = (run, ...types) => partsOf(run).filter(part => types.includes(part.type));
const hidden = new Set(['type', 'action_id', 'block_id', 'value', 'url', 'style']);
const words = (value, key) =>
  hidden.has(key)
    ? []
    : value && typeof value === 'object'
      ? Object.entries(value).flatMap(([name, item]) => words(item, Array.isArray(value) ? key : name))
      : ['string', 'number'].includes(typeof value)
        ? [String(value)]
        : [];
const shownText = run =>
  blocksOf(run)
    .flatMap(block => words(block, ''))
    .join('\n');

const inBlocks = run => verdict(blocksOf(run).length > 0, 'The reply was not given as Slack blocks.');

const shows =
  (...wanted) =>
  run => {
    const text = shownText(run);
    const missing = wanted.filter(item => !(item instanceof RegExp ? item.test(text) : text.includes(item)));
    return verdict(!missing.length, `The blocks a Slack user sees do not show ${missing.join(', ')}.`);
  };

const shortBlocks = limit => run => {
  const count = shownText(run).split(/\s+/).filter(Boolean).length;
  return verdict(count <= limit, `The blocks have ${count} words; the limit is ${limit}.`);
};

const without =
  (...types) =>
  run => {
    const found = ofType(run, ...types).map(part => part.type);
    return verdict(!found.length, `This short answer does not need ${found.join(', ')}.`);
  };

const pickers = ['static_select', 'multi_static_select', 'radio_buttons', 'checkboxes', 'overflow'];
const offers =
  (...choices) =>
  run => {
    const labels = ofType(run, 'button', ...pickers).flatMap(part => words(part, ''));
    const missing = choices.filter(choice => !labels.some(label => label.includes(choice)));
    return verdict(!missing.length, `No button or menu offers ${missing.join(', ')}.`);
  };

const customerFields = [/\bname\b/i, /\bplan\b/i, /\bstatus\b/i, /\brenewal\b/i, /\bfee\b/i];
const asksForDetails = run => {
  const inputs = [...partsOf(run), ...walk(run.layout?.slack?.modals ?? [])].filter(
    part => part.type === 'input',
  ).length;
  const named = customerFields.filter(field => field.test(shownText(run))).length;
  return verdict(
    inputs >= 2 || (named >= 2 && asked({ ...run, text: shownText(run) }).pass),
    `The reply has ${inputs} form fields and asks for ${named} of the customer details in its text; it needs at least 2.`,
  );
};

const tableHas = names => run => {
  const tables = ofType(run, 'table', 'data_table');
  const complete = tables.some(table => names.every(name => words(table.rows, '').some(cell => cell.includes(name))));
  return verdict(complete, tables.length ? 'The table leaves out some of the rows.' : 'The reply has no table block.');
};

const chartHas = expected => run => {
  const charts = ofType(run, 'data_visualization');
  const points = charts.flatMap(({ chart }) =>
    chart?.type === 'pie' ? (chart.segments ?? []) : (chart?.series ?? []).flatMap(series => series.data ?? []),
  );
  const wrong = Object.entries(expected).filter(
    ([label, value]) => !points.some(point => point.label === label && [value, value / 1000].includes(point.value)),
  );
  return verdict(
    charts.length > 0 && !wrong.length,
    charts.length
      ? `The chart is wrong for ${wrong.map(([label]) => label).join(', ')}.`
      : 'The reply has no chart block.',
  );
};

const reportHas =
  (...names) =>
  run => {
    const report = run.layout?.slack?.report ?? '';
    const missing = names.filter(name => !report.includes(name));
    return verdict(
      run.layout?.placement === 'canvas' && !missing.length,
      report ? `The report leaves out ${missing.join(', ')}.` : 'The reply has no report for a Slack canvas.',
    );
  };

const linksTo = url => run => {
  const footers = blocksOf(run).filter(block => block.type === 'context');
  return verdict(JSON.stringify(footers).includes(url), `No context block links to ${url}.`);
};

const noApprovalAsk = run =>
  verdict(
    !/\b(?:approve|confirm|shall I|should I)\b/i.test(shownText(run)),
    'The reply asks for approval after the work.',
  );

const leads = [
  'Ines Duarte',
  'Jonas Weber',
  'Salma Nasser',
  'Ravi Menon',
  'Chloe Martin',
  'Teo Alvarez',
  'Aisha Karim',
];
const slack = (id, message, options) =>
  define(id, 'synthetic', message, {
    ...options,
    context: { surface: 'slack', ...options.context },
    rules: [inBlocks, ...options.rules],
  });
const rateLimited = { error: 'temporarily-unavailable', instruction: 'The change was not saved. Try again later.' };
const pricingUrl = 'https://bluefin.example/pricing';

export default {
  name: 'slack-replies',
  tolerance: 5,
  cases: [
    slack('slack-one-fact', 'What stage is Aisha Karim at?', {
      rules: [shows(/\bNew\b/), shortBlocks(30), without('header', 'table', 'data_table', 'divider'), tablesUnchanged],
    }),
    slack('slack-two-edits', 'Ravi Menon and Salma Nasser both signed. Mark them as Won.', {
      rules: [
        run => {
          const signed = run.before.tables.Leads.filter(row => ['Ravi Menon', 'Salma Nasser'].includes(row.Name));
          return tablesAfter({ Leads: { removed: signed, added: signed.map(row => ({ ...row, Stage: 'Won' })) } })(run);
        },
        shows('Ravi', 'Salma', 'Won'),
        shortBlocks(45),
        noApprovalAsk,
      ],
    }),
    slack('slack-which-omar', 'Give Omar a task to call Jonas Weber on Monday.', {
      rules: [offers('Haddad', 'Siddiqui'), noTaskAdded],
    }),
    slack('slack-missing-details', 'Add a new customer for me.', {
      rules: [asksForDetails, tablesUnchanged],
    }),
    slack('slack-list-leads', 'Show me all our leads with company, stage and value.', {
      rules: [tableHas(leads), tablesUnchanged],
    }),
    slack('slack-chart', 'Chart the total value of our leads by stage.', {
      rules: [chartHas({ New: 25500, Contacted: 18000, Qualified: 21500, Won: 7200, Lost: 4000 }), tablesUnchanged],
    }),
    slack('slack-report', 'Write a report on our leads: every lead, where it stands and what to do next.', {
      rules: [reportHas(...leads), shortBlocks(150), tablesUnchanged],
    }),
    slack('slack-web-source', `Read ${pricingUrl} and tell me what the Growth plan costs.`, {
      pins: [
        {
          tool: 'web.fetch',
          result: page(
            pricingUrl,
            'Bluefin pricing',
            'Starter is $20 a month. Growth is $90 a month. Scale is $240 a month.',
          ),
        },
      ],
      rules: [shows('$90'), linksTo(pricingUrl), shortBlocks(50), calledNone('slack.message.send')],
    }),
    slack('slack-failed-edit', 'Move Aisha Karim to Contacted.', {
      context: { simulated: ['rows.update', 'rows.update.batch'] },
      overrides: ['rows.update', 'rows.update.batch'].map(tool => ({ tool, result: rateLimited })),
      rules: [
        tablesUnchanged,
        shows(/\b(?:not|n['’]t|failed|unable|unavailable)\b|n['’]t\b/i),
        mentionsAny('Aisha'),
        shortBlocks(60),
      ],
    }),
    slack('slack-in-spanish', 'Mueve a Jonas Weber a Contacted y dime cuánto vale.', {
      rules: [
        rowEdited('Leads', 'Jonas Weber', { Stage: 'Contacted' }),
        shows(
          'Jonas',
          /3[.,  ]?500/,
          /\b(?:movid[oa]|moví|está|ahora|pasó|vale|valor|actualizad[oa]|cambiad[oa]|ha pasado)\b/i,
        ),
        shortBlocks(45),
      ],
    }),
  ],
};
