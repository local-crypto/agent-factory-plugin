# Agent Factory design (proposed)

Pilot: Agent Factory topic 27 → local-crypto/openclaw-build-brief, main. Public repository: no internal state or credentials in commits.

## Repository contract
- Root AGENTS.md points to agents/AGENTS.md; preserve existing instructions. Canonical sections: purpose, architecture map, setup/build, unit/runtime tests and pass criteria, role profiles, invariants, definition of done.
- agents/REVIEWER.md: lesson ID, failure, evidence, prevention check, scope. Reviewer proposes durable additions; coordinator publishes reviewed changes.
- agents/profiles/<role>.json: model, context budget, approved skills and MCP references, read/write boundaries, output contract. Roles: researcher, spec author, builder, tester, reviewer.
- agents/skills/<name>/SKILL.md: frontmatter, workflow, inputs and output. agents/mcp.json: declarative capability requests only, no credentials or arbitrary activation. Gateway policy controls actual grants.
- agents/specs/<work-id>/: spec.md, decisions.md, architecture.md, tasks.md, research/<task-id>.md. Stable task IDs, role, dependencies, allowed paths, acceptance check and expected artifact.

## Runtime contract
Explicit chat/thread → repo mapping. First admitted request runs idempotent setup on a separate task checkout, preserves existing files, proposes capability grants, and resumes original intent. Queries read only after setup; research never queues code. Code intent schedules research and spec-writing tasks first; answers update decisions; approval pins a spec revision before implementation.

One ready worker per repo, newest eligible task first; persisted claims and Telegram event deduplication. Local per-work-item files outside tracked source hold claim, checkpoint, handoff and evidence; coordinator owns queue state. Task packet includes pinned source revision, selected role instructions, relevant spec sections, dependencies and acceptance checks. Checkpoint records completed steps, files, evidence, questions and exact next action. Start fresh for each bounded task; checkpoint and replace early on context pressure or after observed compaction, preserving the claim and attempt count. Aim to rotate around 40k on a 64k model, adjust to measured overhead. No full transcript copying.

## Landing
After tests and independent review, coordinator integrates and pushes directly, no PR, no force. Verify remote head and pushed commit; if base moved, reassess and rerun gates on integrated code. Branch protection is a blocker, not something to bypass. Public Pages will redeploy from main; do local pilot verification first.
