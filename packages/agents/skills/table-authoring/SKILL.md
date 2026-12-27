---
name: table-authoring
title: Create and update business tables
description: Design, create, update, archive, or restore business table schemas and imports. Use it to define a new table, add or change fields, or archive or restore a table. Adding rows, including fake/sample tickets, to an existing table does not need this skill: inspect the fields and use the row tools.
tools: tables.definitions schema.context schema.inspect tables.propose
---

# Create and update business tables

Use this procedure when a person wants to create a table, change its fields, or archive or restore it. A table defines the shape of business data; a row is one item in it. Call `tables.propose` and follow its result. In workspaces with Auto permission mode, a schema change or import returns `saving` and applies immediately: do not ask the person to approve it, and do not link to an unpublished table or say it already exists until publication completes.

When this table is part of a larger multi-asset setup (such as with an app, agent, workflow, or external channel), use the planning skill and `plans.create` to track all deliverables and final verification, and prepare the table first; dependent assets come after it is applied. A proposal awaiting review does not complete the table deliverable.

## 1. Understand what the person needs

For a new table, read `references/table-design.md` with `skills.read` (pass `resource`) before you choose fields. It explains which questions to ask, when to split data into linked tables or keep it in one table, and how to pick field kinds. It also lists worked examples for tickets, HR, engineering, and customer support; read the closest one.

Ask only about choices that change the shape, such as the status values or who owns each row. If the request is already clear, propose directly. Asking too much slows the person down; guessing wrong costs a second review.

## 2. Discover what already exists

1. Use the tables the runtime context matched; call `tables.definitions` when the table is not listed there, to check for a similar table, or for missing details. Read a candidate schema with `schema.inspect` before deciding to reuse it. Use `rows.page` when you need to see rows. A similar table may already exist; do not create a duplicate or change it outside the person's intent.
2. For a new table, call `schema.context` without `tableId`. Choose the owning team the person asked for from `creation.eligibleOwningTeams`. If they named none, use the only eligible team; when several are eligible and `permissionMode` is `auto`, choose the one whose name best fits the table and say which you chose; otherwise ask which of the named ones should own the table before proposing. `creation.allowed` tells you whether any destination is eligible. When it is false, no team can own a new table for this person yet. Say so plainly, show the fields you would propose, and stop. Do not ask the person for a team name or ID, because you cannot use a team that discovery did not return.
3. `capabilities` describes only `capabilityTableId`. A false `manageSchema` with no selected table does not deny creation.

## 3. Build the proposal

Call `tables.propose` with `input` set to one JSON-encoded string that matches `proposalInputSchema`. `skills.read` for this skill returns that schema and its constraints.

New table plans need:

- `expectedRevision: null` and `dependsOn: []`.
- A complete `formatVersion: 2` target with `id`, `owningTeamId`, `label`, `fields`, and `uniqueKeys`.
- `transforms: {outputs: []}`.
- New UUIDs for the table and each field, copied from `newIds` in `schema.context`, never invented. `target.id` must equal `tableId`.
- Team IDs copied from discovery, never invented.
- On each field: `id`, `label`, `kind`, `required`, plus every property that its kind requires in the schema.

Choose the table title (`label`) carefully: it is fixed after creation. The system
also assigns a permanent readable name, such as `customer_orders`, for the Soul
filename and document ID. Tool payloads still use the internal UUIDs returned by
discovery. Never replace a tool's table UUID with the readable Soul name.

Existing tables:

- Keep every existing table and field identity, and keep the table's `label`.
- Use the applied table revision as `expectedRevision`, not `currentSoulRevision`.
- Specify only the schema changes, transformations, or record effects that the person asked for.

Changing a field's kind:

- A field without a transform output keeps its current value, so changing an existing field's `kind` without one blocks every row that has a value.
- Keep the field's `id`, set its new `kind` and properties in `target`, and add one output to `transforms.outputs` that converts the existing value:
  `{"fieldId":F,"expression":{"op":"convert","input":{"op":"field","fieldId":F},"to":"numeric","timezone":"UTC","onError":"error"}}`.
  Wrap the input in `{"op":"trim","input":...}` when text may have surrounding spaces.
- `convert` targets `text`, `numeric`, `boolean`, `date` and `timestamp`. Text to numeric accepts decimal text such as `100.50` or `-7.25`; exponent notation such as `1e3`, other words, and locale-specific dates fail. Options and references need `map`. `proposalInputSchema` lists every rule.
- Use `onError:"error"` so values that cannot convert are reported for the person to fix. Use `onError:"null"` only when the person asks to clear them.
- Never tell the person a conversion between these kinds is unsupported. If a proposal is blocked, report the rows that could not convert.
- A field change never creates, updates or deletes rows. Do not fix or add rows to make a conversion possible. Show the blocked report and ask the person how to fix the values; change rows only after they agree in a later message.

Archive and restore:

- To archive, propose `{kind:"archive",tableId,expectedRevision,dependsOn:[]}`. In Auto permission mode it applies at once; otherwise it stays a review until approved. It is blocked while another table links to the table, or while an active workflow or agent schedule uses it.
- To restore, find the table with `tables.definitions` and `archived:true`, then propose the same shape with `kind:"restore"`.
- Permanent table deletion is not supported.

Imports from a CSV or XLSX file:

1. Find the file. For a file the person attached, call `tables.import.attachments` to list this chat's attachments with their `attachmentId` and `contentDigest`. For a file in Files, including a CSV you made with `execution.run`, use its file ID from that result or from `files.list`; never ask the person to attach it. Both import tools are always offered; never call the API directly to import.
2. Call `tables.import.file` with the `attachmentId` and `contentDigest`, or with only the `fileId`, and `selection` as a JSON string. It prepares the file for review in this reply and writes nothing.
   - CSV: `{"format":"csv","delimiter":";","header":{"kind":"row","row":1},"conversions":{"Amount":"numeric","Order date":"date"},"empty":"null"}`. Read the delimiter (`,`, `;`, `\t` or `|`) from the file's header line.
   - XLSX: the same with `"format":"xlsx","sheet":"<tab name>"` instead of `delimiter`.
   - `conversions` maps a source column to `text`, `numeric`, `boolean`, `date` (YYYY-MM-DD) or `timestamp`. It is optional: unlisted columns stay text, and the import converts text to each destination field's type. Leave single-select and multi-select columns as text; their values are matched to the field's option labels, ignoring case. Multi-select cells may list labels separated by commas.
3. Propose `{kind:"import",tableId,expectedRevision,dependsOn:[],reference,matchFieldIds,mappings}`. `reference` is `{kind:"file",attachmentId,contentDigest}` for an attachment and `{kind:"stored-file",fileId,contentDigest}` for a file in Files. Copy the reference from step 2 unchanged; `matchFieldIds` must equal one of the table's unique keys, and each mapping pairs a source column with a field ID.

Prepare the file again in each reply that proposes the import. Never invent an `attachmentId`, `fileId` or `contentDigest`, or reuse one from an earlier reply without preparing it again.

Numeric record values are decimal strings inside typed values.

Give every proposal a `label` of 2 to 5 words that names this version, such as
`Initial schema` or `Add priority field`. The review shows it in the version list.

Revisions:

- When the person asks to change a proposal that is still pending, propose the
  whole corrected plan again and set `revises` to the earlier proposal's ID (the
  `tables.propose` tool call ID). Keep the same table and field UUIDs.
- The new proposal replaces the earlier one, which can no longer be approved.
  Never ask the person to approve an older version.

Importing a file:

- An import plan needs the applied revision of an existing table, so a proposal that creates a new table cannot include its rows.
- When the person asks to create a table from an attached file, propose the structure first. In Auto permission mode it applies at once, so continue in the same reply. Otherwise say plainly that this review holds no rows and imports nothing. After the table is ready, prepare the file with `tables.import.file` and propose an import plan for the new table.
- Never call a structure-only proposal an import.

## 4. Report the result

Follow the `tables.propose` result. When it returns `saving` (`decision: "workspace-policy"`), tell the person the table change is queued and applying automatically — do not ask them to review or approve it. If more of the request depends on that change, call `schema.status` for the table, which waits for it, then finish the rest in the same reply.

Only when `tables.propose` returns `status: "pending"` is it a review card: tell the person what the card will create or change, and ask them to review and approve it. Never supply approval yourself. Mention a review card only after `tables.propose` returned a pending proposal in this turn. If the call failed, or you did not make it, say plainly why nothing was created. Never mention a proposal version that no call returned.

## 5. After the table is applied

A new table starts empty. Do not add rows the person did not
ask for, including example or sample rows. You may offer to add an example row
in your own reply; write it only after the person accepts. When you do add rows,
read them back to confirm every value saved, and tell the person what you added.

Write rows only to the table the person named. If that table does not exist yet or its proposal is not applied, say so and write nothing; never use a similar table instead. For rows in an existing table, chat can use `rows.create`, `rows.create.batch`, `rows.update`, and `rows.delete` under the person's current permissions. Read `schema.inspect` once, use its field IDs and applied revision, and use one `rows.create.batch` call with every new row the person asked for. In Auto permission mode, chat writes every row directly. Otherwise chat writes up to 5 rows directly, and more than 5 rows in one reply, rows for a table the person didn't name, and rows changed in a reply that prepares a table change need the person's approval: the call returns one review draft for the whole batch and writes nothing until they approve it on the chat card. While that card waits, row changes to the same table are refused; ask the person to approve or dismiss it. A row-tool result, not this procedure or a draft, proves what was written. Named agents keep their separate action approval rules.

## When a call fails

- `invalid-arguments`: correct the payload and submit a new proposal.
- `import-file-failed`: `tables.import.file` could not prepare the file and returned a `reason`. It is not a permission denial, and the import tools remain available. With code `attachment-unknown`, the `attachmentId` or `contentDigest` was wrong: list the attachments again and copy them exactly. With code `file-not-found`, the `fileId` was wrong, or the file is in the trash or not shared with the person. Follow its `instruction`: correct the selection and prepare again when it says so; otherwise tell the person the `reason` in your own words, including the data row, file row, column and value it names.
- `import-values-invalid`: the file was read, but some values don't fit the table. Its `reason` and `problems` name each data row, column, value and field, and the valid options where they apply. Both import errors number data rows from the first row after the header; keep that numbering when you tell the person all of them and the next step; never drop or change values to make the import pass.
- `import-mapping-invalid`: the plan names a column the file lacks, a field the table lacks, or match fields that aren't a unique key. Correct the plan from `problems` and propose again.
- `import-not-prepared`: the import plan names a file that was not prepared in this reply. This is not a permission denial. Prepare it with `tables.import.file`, then propose again.
- `table-title-immutable`: keep the original table title and prepare a new proposal
  for the requested field changes. Neither its title nor its readable name can be renamed.
- `tool-failed`: the cause is unconfirmed. Do not say a permission is missing.
- Never say a tool is unavailable because a call failed. Load it with `tools_search` if it is not listed.
- Only an explicit `access-denied` establishes a denial. Do not guess which permission caused it.

Report unresolved failures accurately.
