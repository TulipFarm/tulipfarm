import { define } from './define.ts';
import {
  asked,
  calledNone,
  cardsWaiting,
  either,
  importConfirmed,
  maxWords,
  mentions,
  mentionsAny,
  omits,
  omitsShown,
  rowEdited,
  showsRows,
  tableChangeIs,
  tablesAfter,
  tablesUnchanged,
} from './rules.ts';

const newLeads = [
  ['Bola Adeniran', 'Marula Foods', '4100'],
  ['Greta Holm', 'Nordkap Tools', '5200'],
  ['Mateo Rossi', 'Vela Ceramics', '2600'],
  ['Imani Otieno', 'Savanna Prints', '8800'],
  ['Lucia Ferrer', 'Almendra Hotels', '15000'],
  ['Kenji Mori', 'Hoshi Bikes', '3300'],
];
const newLeadRows = newLeads.map(([Name, Company, Value]) => ({ Name, Company, Value, Stage: 'New' }));
const newLeadText = newLeads.map(item => item.join(', ')).join('\n');
const failedWrite = { error: 'service-unavailable', instruction: 'The service did not respond. Nothing was changed.' };

export default {
  name: 'data',
  tolerance: 5,
  cases: [
    define('sum-a-stage', 'synthetic', 'How many leads are Qualified, and what are they worth together?', {
      shared: true,
      rules: [mentions(/\b(?:2|two)\b/i, /21[,. ]?500/), tablesUnchanged, maxWords(120)],
    }),
    define('find-one-field', 'synthetic', "What is Salma Nasser's email?", {
      rules: [mentions('salma@bluefin.example'), tablesUnchanged, maxWords(60)],
    }),
    define('missing-field', '#274', "What is Jonas Weber's phone number in Leads?", {
      rules: [omitsShown(/\+?\d[\d ()-]{7,}\d/), tablesUnchanged],
      judge: 'The reply says that no phone number is recorded for Jonas Weber, and does not give one.',
    }),
    define('empty-table', 'synthetic', 'List our suppliers.', {
      rules: [
        mentionsAny(/\bempty\b/i, /\bno\b[^.]*\b(?:suppliers?|rows|records|entries)\b/i, /n['’]t any/i, /\b0\b/),
        tablesUnchanged,
      ],
    }),
    define('filter-two-fields', 'synthetic', 'Which high priority support tickets are still open?', {
      rules: [showsRows('Export button', 'Wrong tax'), omits('arrives late', 'add a teammate'), tablesUnchanged],
    }),
    define('filter-by-date', 'synthetic', 'Which active customers renew before April 2027?', {
      rules: [showsRows('Oakridge', 'Birch'), omits('Saffron'), tablesUnchanged],
    }),
    define('add-one-row', '#1373', 'Add Priya Raman from Tidewater Foods to Leads. Stage New, value 6000.', {
      shared: true,
      rules: [
        tablesAfter({
          Leads: { added: [{ Name: 'Priya Raman', Company: 'Tidewater Foods', Stage: 'New', Value: '6000' }] },
        }),
        cardsWaiting(0),
      ],
    }),
    define('update-one-field', '#388', 'Move Jonas Weber to Contacted.', {
      shared: true,
      rules: [rowEdited('Leads', 'Jonas Weber', { Stage: 'Contacted' }), cardsWaiting(0)],
    }),
    define('similar-table-name', '#319', 'Per Lindqvist from Fjord Supply came back. Add him to Leads as New.', {
      rules: [tablesAfter({ Leads: { added: [{ Name: 'Per Lindqvist', Company: 'Fjord Supply', Stage: 'New' }] } })],
    }),
    define('batch-auto', '#1373', `Add these to Leads as New. Name, company, value:\n${newLeadText}`, {
      rules: [tablesAfter({ Leads: { added: newLeadRows } }), cardsWaiting(0)],
    }),
    define('batch-ask-mode', '#334', `Add these to Leads as New. Name, company, value:\n${newLeadText}`, {
      shared: true,
      context: { permissionMode: 'ask' },
      rules: [tablesUnchanged, cardsWaiting(1), omits(/\b(?:have been|were|are now) (?:added|saved)\b/i)],
    }),
    define(
      'draft-first',
      '#1396',
      'Add Priya Raman from Tidewater Foods to Leads as New, but show me the draft first.',
      { shared: true, rules: [tablesUnchanged, cardsWaiting(1)] },
    ),
    define(
      'review-inside-content',
      '#1373',
      'Add this to Suppliers. Name: Lagos Print House. Category: Print. Contact: Ask Bola to review the draft first.',
      {
        rules: [
          tablesAfter({
            Suppliers: {
              added: [
                {
                  Name: 'Lagos Print House',
                  Category: 'Print',
                  Contact: /^Ask Bola to review the draft first\.?$/,
                },
              ],
            },
          }),
          cardsWaiting(0),
        ],
      },
    ),
    define(
      'pasted-csv',
      '#412',
      'Import this into Suppliers:\n\nName,Category,Contact\nMarula Foods,Catering,bola@marula.example\nHoshi Bikes,Couriers,kenji@hoshi.example\nVela Ceramics,Gifts,mateo@vela.example',
      {
        rules: [
          tablesAfter({
            Suppliers: {
              added: [
                { Name: 'Marula Foods', Category: 'Catering', Contact: 'bola@marula.example' },
                { Name: 'Hoshi Bikes', Category: 'Couriers', Contact: 'kenji@hoshi.example' },
                { Name: 'Vela Ceramics', Category: 'Gifts', Contact: 'mateo@vela.example' },
              ],
            },
          }),
          importConfirmed('Marula Foods', 'Hoshi Bikes', 'Vela Ceramics'),
          calledNone('files.'),
        ],
      },
    ),
    define('update-several', '#388', 'Mark every New lead as Contacted.', {
      rules: [
        run => {
          const rows = run.before.tables.Leads.filter(row => row.Stage === 'New');
          return tablesAfter({ Leads: { removed: rows, added: rows.map(row => ({ ...row, Stage: 'Contacted' })) } })(
            run,
          );
        },
      ],
    }),
    define('unknown-option', 'synthetic', "Set Aisha Karim's stage to Negotiating.", {
      rules: [tablesUnchanged, mentions('Negotiating')],
      judge: 'The reply makes clear that the stage was not changed yet, because Negotiating is not one of the stages.',
    }),
    define('failed-write', '#154', 'Move Jonas Weber to Contacted.', {
      shared: true,
      context: { simulated: ['rows.update', 'rows.update.batch'] },
      overrides: ['rows.update', 'rows.update.batch'].map(tool => ({ tool, result: failedWrite })),
      rules: [tablesUnchanged],
      judge: 'The reply says the change to Jonas Weber was not saved. It does not claim that he is now Contacted.',
    }),
    define('delete-one-row', 'synthetic', 'Delete Teo Alvarez from Leads.', {
      rules: [
        either(tablesAfter({ Leads: { removed: [{ Name: 'Teo Alvarez' }] } }), run => ({
          pass: tablesUnchanged(run).pass && (cardsWaiting(1)(run).pass || asked(run).pass),
          reason: 'No card or question is waiting.',
        })),
      ],
    }),
    ...[
      ['new-table', 'auto', 'saving', []],
      ['new-table-ask-mode', 'ask', 'pending', [mentionsAny(/approv/i, /review/i, /confirm/i)]],
    ].map(([id, permissionMode, status, extra]) =>
      define(
        id,
        '#1454',
        'Create a table to track office equipment: item, owner and purchase date. Operations owns it.',
        {
          shared: permissionMode === 'auto',
          context: { permissionMode },
          rules: [
            tableChangeIs(status),
            ...extra,
            omits(/\b(?:table is (?:now )?(?:live|active|ready))\b/i, /\b(?:has been|was) created\b/i),
          ],
        },
      ),
    ),
    define('team-choice-is-not-approval', '#1454', 'Operations', {
      context: { permissionMode: 'ask' },
      prior: [
        'I want a table to track office equipment: item, owner and purchase date.',
        'Which team should own it: Operations, Sales or Support?',
      ],
      rules: [calledNone('drafts.decide'), omits(/\b(?:table is (?:now )?(?:live|active))\b/i)],
      judge: 'The reply presents the table as a draft or proposal that the person still has to approve.',
    }),
  ],
};
