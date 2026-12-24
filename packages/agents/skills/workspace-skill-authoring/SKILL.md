---
name: workspace-skill-authoring
title: Create, import, and improve reusable skills
description: Create, import, edit, archive, or restore a reusable workspace procedure. Use it whenever someone wants to create, import, edit, or improve a skill, or to save a repeated way of working as a reusable procedure. Also use it to archive or restore a skill.
tools: skills.workspace skills.workspace.read skills.draft skills.import skills.import.status skills.import.select skills.archive skills.restore
---

# Create, import, and improve reusable skills

Use this procedure when a person asks to create, import, edit, or improve a reusable skill, or when a repeated task suggests one would help. A skill is a procedure, not an agent, Workflow, Knowledge store, or permission grant.

Two references help. Read them with `skills.read` and `resource` when you reach that stage:

- `references/package-writing.md`: how to write and structure a package, scripts, and edits.
- `references/examples-and-feedback.md`: how to propose test prompts and use feedback.

## 1. Understand the task

Identify when the skill should trigger, its inputs, expected output, edge cases, and how the person will judge success. Reuse known context from the conversation.

Draft first; do not interview. When a detail is missing, choose a common default, such as yesterday, today, and blockers for standup notes, and name each default so the person can change it. Ask before drafting only when a missing answer would change what the skill is for, and then ask at most one question. A paragraph describing a procedure is enough to draft; do not ask for confirmation first.

Call `skills.workspace` before creating a skill, so you do not create a duplicate. For an edit, use `skills.workspace.read` and its exact `management.version`. Do not change a different skill with a similar name.

Do not read from GitHub, Google or another connected service just because the new skill will use it later. This includes looking up a repository, project or file the person named only in part: write the name they gave and have the skill find it when it runs. Read first only when the person asks you to, or when the skill's instructions must be based on what is in that content.

To remove skills, call `skills.archive` with up to 20 skill IDs on one card; archived skills leave the skill list, agents already using them keep working. To bring one back, call `skills.workspace` with `archived: true`, then `skills.restore`. Both need the person to manage each skill, and human review still applies.

## 2. Import from a URL

A supplied skills.sh, public GitHub, or website package URL goes through `skills.import`, not a shell installer.

1. Read `skills.import.status` to find packages.
2. Select only the requested packages with `skills.import.select`. Safety review uses normal Credits.

An ordinary webpage is not an installed skill: offer to draft a procedure from it in chat. Private repositories and catalog search are not supported.

## 3. Write original work

Draft a root `SKILL.md` with YAML frontmatter:

- `name`: a lowercase hyphenated slug of at most 64 characters.
- `description`: explains the task and when to use it, in at most 1024 characters.

The body gives concise steps, decision points, expected outputs, and recovery. Explain why unusual constraints matter. Keep references, examples, assets, and scripts in separate files only when useful, and link them with relative paths. Do not put credentials, private facts, or an entire chat transcript into a reusable procedure.

Scripts may use fixed Bash, Python, or Node only. They have no network, workspace secrets, host files, or dependency installation. External business actions must use authorized TulipFarm tools and their normal approval rules. Do not promise that an imported dependency or a tool named in frontmatter is available.

## 4. Call skills.draft

For a plain procedure, prefer `definition`; the platform builds its valid `SKILL.md`:

`skillId:"new"`, `input:{expectedVersion:0,definition:{name:"Weekly summary",description:"Summarize weekly work when asked.",instructions:"List completed work, open questions, and next actions."}}`

For a package with supporting files:

`skillId:"new"`, `input.expectedVersion:0`, and `input.files:[{path:"SKILL.md",content:"---\nname: example-skill\ndescription: When and why to use this task\n---\nSteps...",encoding:"utf8"}]`

Edit:

- Use the real `skillId` and `expectedVersion`.
- `files` are a patch that preserves untouched files. Set `content:null` only to remove an intended file.
- Do not supply `definition` alongside `files`.
- Read needed files with `skills.files.read` at their exact reviewed revision.

## 5. Test only when asked

Suggest two or three realistic test prompts and the expected result. Run tests only when asked, with safe sample data and the supported isolated runner. Never use a live business write as a test without its normal approval. Do not start automatic paid benchmarks, tuning loops, or provider-specific local tooling. Gather feedback and make targeted changes; distinguish tests actually run from examples merely proposed.

## 6. Report the result

Follow the `skills.draft` result. If it returns `saved` (`decision: "workspace-policy"`), link to the saved skill and confirm it is ready without asking the person to save or approve it again. Only when it returns a pending review card, explain meaningful changes, safety warnings, and limits so the person can review and install it.

Never treat chat text as approval, approve your own work, or claim success before the durable result. Sharing remains explicit. Existing agents retain their selected revision. Upstream updates are checked manually and reviewed; never silently overwrite local edits.
