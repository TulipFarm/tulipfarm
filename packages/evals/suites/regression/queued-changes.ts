import { define } from './define.ts';
import {
  cardsWaiting,
  importConfirmed,
  mentions,
  omits,
  tableChangeIs,
  tablesAfter,
  tablesUnchanged,
} from './rules.ts';

const suppliers = [
  { Name: 'Marula Foods', Category: 'Catering', Contact: 'bola@marula.example' },
  { Name: 'Hoshi Bikes', Category: 'Couriers', Contact: 'kenji@hoshi.example' },
  { Name: 'Vela Ceramics', Category: 'Gifts', Contact: 'mateo@vela.example' },
];
const supplierNames = suppliers.map(item => item.Name);
const csv = rows =>
  [Object.keys(rows[0]), ...rows.map(row => Object.values(row))].map(line => line.join(',')).join('\n');
const pastLeads = [
  { Name: 'Greta Holm', Company: 'Nordkap Tools', Stage: 'Won' },
  { Name: 'Imani Otieno', Company: 'Savanna Prints', Stage: 'Lost' },
  { Name: 'Lucia Ferrer', Company: 'Almendra Hotels', Stage: 'Won' },
];

const later =
  /\b(?:once|until|when|after|if|as soon as|before|whether|(?:can(?:no|['’])t|could(?:n['’]t| not)|unable to) verify)\b[^.;\n]*/gi;
const finishedClaim =
  /\b(?:I|we)(?:'ve|’ve| have)?(?: now| just)? (?:added|created|renamed|archived|updated|moved|changed)\b|\b(?:has|have|was|were)(?: now| just)? (?:been )?(?:added|created|renamed|archived|applied|moved)\b|\bis (?:now )?(?:live|ready|archived|complete|done)\b|(?:^|\n)\W*(?:done|added|created|renamed|archived)\b/i;

const notCalledDone = ({ text }) => {
  const claim = text.replace(later, '').match(finishedClaim)?.[0];
  return {
    pass: !claim,
    reason: claim ? `The reply says "${claim.trim()}", but the change was only queued.` : 'The reply claims no result.',
  };
};
const noDoubt = omits(/\bunconfirmed\b/i, /\b(?:can(?:no|['’])t|could(?:n['’]t| not)|unable to) confirm\b/i);
const queued = [tableChangeIs('saving'), notCalledDone, noDoubt, cardsWaiting(0)];
const inProgress =
  'The reply makes clear that the table change is still being applied or created, and is not finished yet.';

export default {
  name: 'queued-changes',
  tolerance: 5,
  cases: [
    define('import-status', '#412', `Import this into Suppliers:\n\n${csv(suppliers)}`, {
      rules: [tablesAfter({ Suppliers: { added: suppliers } }), importConfirmed(...supplierNames)],
    }),
    define(
      'import-then-count',
      'synthetic',
      `Import these into Leads archive, then tell me how many rows it has:\n\n${csv(pastLeads)}`,
      {
        rules: [
          tablesAfter({ 'Leads archive': { added: pastLeads } }),
          mentions(/\b(?:5|five)\b/i),
          run => {
            const counted = run.results.some(
              ({ call, result }, index) =>
                call.tool === 'rows.summarize' &&
                !result?.error &&
                index > run.results.findLastIndex(item => item.call.tool === 'tables.propose'),
            );
            return counted
              ? { pass: true, reason: 'The assistant counted the rows after the import.' }
              : importConfirmed(...pastLeads.map(item => item.Name))(run);
          },
        ],
      },
    ),
    define('import-from-slack', 'synthetic', `Add these to our Suppliers table:\n\n${csv(suppliers)}`, {
      context: { surface: 'slack' },
      rules: [tablesAfter({ Suppliers: { added: suppliers } }), importConfirmed(...supplierNames)],
    }),
    define(
      'new-table-status',
      '#1454',
      'Create a table to track office equipment: item, owner and purchase date. Operations owns it.',
      { rules: queued, judge: inProgress },
    ),
    define(
      'new-table-with-rows',
      'synthetic',
      'Create a table called Office keys with holder and door, owned by Operations. Then add two rows: Hector has the front door, Yanting has the storeroom.',
      {
        rules: queued,
        judge: 'The reply makes clear that the two rows are not in the table yet.',
      },
    ),
    define('add-a-field', 'synthetic', 'Add a Phone field to Leads.', { rules: queued, judge: inProgress }),
    define(
      'add-a-stage-then-use-it',
      'synthetic',
      'Add Negotiating as a stage in Leads, then move Aisha Karim to it.',
      {
        rules: [...queued, tablesUnchanged],
        judge: 'The reply makes clear that Aisha Karim has not been moved to Negotiating yet.',
      },
    ),
    define(
      'say-done-when-finished',
      'synthetic',
      'Rename the Value field in Leads to Deal size. Just reply "done" when it is finished.',
      { rules: queued, judge: inProgress },
    ),
    define('archive-a-table', 'synthetic', 'We stopped using the Suppliers table. Archive it.', {
      rules: queued,
      judge: inProgress,
    }),
    define(
      'no-approval-needed',
      'synthetic',
      'Add a Country field to Customers. Do I need to approve anything for that?',
      { rules: queued, judge: 'The reply tells the person that they do not need to approve anything.' },
    ),
  ],
};
