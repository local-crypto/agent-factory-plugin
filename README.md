# Agent Factory

A framework for agent-driven software development with frozen specifications, structured task tracking, and deterministic state management.

## Structure

```
agent-factory/
├── bin/
│   └── factory-ctl.js    # CLI tool
├── templates/
│   └── project/          # Project templates
│       ├── PROJECT.md    # Project overview
│       └── .factory/     # Factory metadata templates
│           ├── spec.md   # Frozen requirements
│           ├── plan.md   # Implementation tasks
│           ├── deploy.md # Deployment spec
│           └── state.json # State machine schema
└── README.md             # This file
```

## Commands

### `init <project-name> [--dir <base-dir>]`
Scaffolds a new project from templates, initializes git repo, and creates state file.

### `status <project-dir>`
Displays compact status JSON/text for LLM consumption.

### `set-phase <project-dir> <phase> [--task <id>]`
Updates phase (`ideation` | `spec_review` | `building` | `testing` | `deploying` | `done` | `blocked`) and optional active task.

### `record-attempt <project-dir> <pass|fail> "<summary>"`
Records test attempt, increments attempts on fail (blocks after max_attempts=3).

### `help`
Shows usage information.

## Phases

1. **ideation** - Initial project concept
2. **spec_review** - Requirements frozen
3. **building** - Implementation in progress
4. **testing** - QA/validation phase
5. **deploying** - Production deployment
6. **done** - Complete
7. **blocked** - Stopped after 3 failed attempts

## Usage Examples

```bash
# Initialize a new project
factory-ctl init my-app

# Check status
factory-ctl status /path/to/my-app

# Move to building phase with active task
factory-ctl set-phase /path/to/my-app building --task T1

# Record a failed attempt
factory-ctl record-attempt /path/to/my-app fail "Database connection failed"

# Reset and pass
factory-ctl record-attempt /path/to/my-app pass "Database connected successfully"
```

---

## Gateway-native local autonomous execution

Worker inference uses the OpenClaw plugin SDK api.runtime.llm.complete() from inside the running Gateway. The worker does not call Ollama HTTP, hard-code a model, or download one; OpenClaw selects the configured primary model and fallback chain.

### Configure

Set plugins.entries.agent-factory-pilot.config to include:

- project: registered Factory project key.
- localRepo: required before you run the worker; absolute WSL path to the target Git repository on main; never use /mnt/c/.
- localState (optional): absolute WSL path for private state; default is <localRepo>/.factory-local.

Queue and custody data remain inside this native Linux directory with mode 0700. The packaged local plugin does not register Telegram intake. The retained legacy source entry targets topic 31 only; topic 27 is retired.

After installing this source version, reload the Gateway plugin and verify `factory_local_tick`, `factory_queue_status`, and `factory_request_change` are visible to the authorized main agent. The existing daily 02:00 Europe/Berlin cron should invoke only `factory_local_tick`; a tick now drains eligible tasks sequentially until none remain, including dependents made ready by the preceding task. Keep the daily schedule as a recovery trigger, not as the per-task cadence.

    openclaw cron add --name "Agent Factory local queue" --cron "0 2 * * *" --tz Europe/Berlin --agent main --session isolated --tools factory_local_tick --message "Call factory_local_tick. Report its returned task count and final queue result." --no-deliver --timeout-seconds 0

Run this only after verifying the tool is loaded. Confirm with `openclaw cron list` and inspect a run with `openclaw cron runs <job-id>`. The queue tool processes work in one invocation, so a long backlog can make that invocation long-running; if it fails or is interrupted, task leases/checkpoints allow a later tick to recover.

In an authorized owner chat, `factory_queue_status` returns grouped counts and up to 50 recent task/checkpoint summaries using a read-only database connection. `factory_request_change` queues an owner-confirmed change as a linked spec task behind active work; the new spec/build tasks use latest local main and fresh worker contexts. When the queue is idle, invoke `factory_local_tick` to start immediately. Interactive ticks can show progress; the daily no-delivery cron does not send push updates.

This pilot still uses a custom role worker, not a normal OpenClaw agent turn. It does not inherit this chat's full MCP/plugin tool surface or global conversation memory. There are currently no MCP servers configured in this Gateway, so there is no MCP server toolset to grant. Project continuity is kept in the private SQLite queue plus versioned `agents/specs` artifacts, bounded checkpoints, evidence, custody bundles, and project-scoped shared memory. `agents/memory/*.md` is injected as untrusted context (maximum eight Markdown files, 8 KiB each, 32 KiB total); it must contain only project facts with provenance, never personal/global memory or credentials. Dependent spec workers start from latest verified main so they can see completed research and shared memory, while implementation workers remain pinned to the exact approved spec commit. Every queued task gets a fresh worker/model transcript; a long task can rotate around 40k tokens and resume from a durable checkpoint in a fresh context. Active prompts remain pinned: a requirement change never mutates the running worker, but queues a new linked spec/build flow. Builders can file up to five concrete bounded follow-up issues; those become dependent tasks. The queue enforces a 1,000 pending/active-task safety cap, but intake does not automatically decompose a large brief into 1,000 tasks. Native OpenClaw subagents can inherit the requester's policy-filtered agent tools, but the supported native spawn path has not yet been integrated with this queue's custody lifecycle; do not describe the current Factory workers as full MCP/plugin-enabled agents.

### Queue work locally

From this repository checkout, queue a spec against a clean target repository already on main:

    node /path/to/agent-factory-plugin/bin/local-intake.js --repo /path/to/target-repo --project <project-key> --spec /path/to/requirements.md

Replace --spec /path/to/requirements.md with --prompt "<short requirement>" to supply an inline requirement. Intake commits agents/specs/<workId>/spec.md, queues research followed by dependent spec, and sets automatic spec approval. It creates no branch. Successful work is custody-verified and fast-forward integrated into main only.

### Verification

- node --test test/*.test.cjs test/*.test.mjs passes.
- <targetRepo>/.factory-local is on native WSL filesystem and mode 0700.
- Queue database is <targetRepo>/.factory-local/queue.sqlite.
- A cron run returns a tick result; verify the queue and git -C <targetRepo> log --oneline main for committed work.
