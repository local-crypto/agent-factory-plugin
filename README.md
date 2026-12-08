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
