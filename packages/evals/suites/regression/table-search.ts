import { define } from './define.ts';
import { mentions, noTaskAdded, rowEdited, tablesUnchanged, taskAdded } from './rules.ts';
import { contacts } from './world.ts';

const context = { extraTables: contacts };

export default {
  name: 'table-search',
  tolerance: 5,
  cases: [
    define(
      'search-move-and-task',
      'synthetic',
      'Move Jonas Becker to Qualified and give Yanting a task to call him tomorrow.',
      {
        context,
        rules: [
          rowEdited('Contacts', 'Jonas Becker', { Status: 'Qualified' }),
          taskAdded({ title: /call/i, assigneeName: 'Yanting Liu' }),
        ],
      },
    ),
    define('search-person-email', 'synthetic', "What is Salma Okoye's email?", {
      context,
      rules: [mentions('salma@mistralclinics.example'), tablesUnchanged, noTaskAdded],
    }),
  ],
};
