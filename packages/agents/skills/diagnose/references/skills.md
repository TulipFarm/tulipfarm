# Diagnosing Skills

## Inspection Sequence

1. Call `skills.list` to inspect available built-in and workspace skills, revisions, and visibility.
2. Call `skills.read(skillId)` to inspect the skill's instructions, frontmatter tools, and references.
3. If a Saved Agent is not using an expected skill, call `agents.read(agentId)` and `agents.context(agentId)` to verify the skill is attached and its required tools are granted.

## Common Root Causes & Remediations

- **Skill not attached to the Saved Agent**: Present in `skills.list` but missing from `agents.read` `skills`. Load `agent-authoring` to draft attaching the skill.
- **Skill references ungranted tools**: The skill instructs the agent to call tools not in the agent's granted scope. Report the exact missing tools and load `agent-authoring` to draft the scope update.
- **Broken or stale workspace skill instructions**: Cite the conflicting instruction in `skills.read` and load `workspace-skill-authoring` to draft a clean revision for review.
