# assembly-line

A software factory you can reshape. Work moves down a **line**: an ordered set of
**stations** that write a spec, build, run checks, get an independent review, and stop
for a person where a person should decide. Lines are plain YAML, shared between teams as
**templates**, and run on whichever agent CLI you already use.

It is not only for code. The starter templates cover engineering, product, data and
support work, and a team can publish its own.

```
request ─▶ spec ─▶ plan ─▶ build ─▶ verify ─▶ review ─▶ deliver
            │ gate            ▲        │         │        │ gate
            ▼                 └────────┴─────────┘        ▼
          person           sent back with feedback      person
```

## Install

Requires Node 20.11 or newer.

```bash
git clone https://github.com/solanummelongena/assembly-line && cd assembly-line
npm install && npm link
```

## Five-minute tour

```bash
cd your-project
asm init --harness claude-code     # or codex, cursor, gemini, pi, opencode, antigravity
asm line list                      # what you can run
asm run starter/software-feature "Add CSV export to the reports page"
```

The run stops when it needs something and says what:

```
  [x] spec                   claude-code (opus)
  [ ] plan
  ...
Next: Waiting for sign-off on "spec". Review: .../artifacts/spec.md.
      Then "asm approve <run>" or "asm reject <run> --feedback ...".
```

`asm approve` moves it on. `asm status`, `asm log`, `asm retry` and `asm cancel` do what
they say. To try it without any agent installed, add `--harness mock`.

## Three ways to use it

| Where you work | How |
|---|---|
| **A terminal** | `asm run ...` launches agent CLIs headless for each station and stops at gates. Add `--json` for scripts and CI. |
| **Inside an agent harness** | `asm install <harness>` writes an [Agent Skill](https://agentskills.io) the harness picks up. Ask it to "run the software-feature line for X"; the session does the stations itself and calls `asm` to move the run along. |
| **A chat app** | `asm mcp` serves the same operations over the Model Context Protocol. `asm install claude-code --mcp` or `asm install cursor --mcp` writes the config. |

A run's state is files under `.assembly-line/runs/<id>/`, so you can start in one place
and continue in another.

## Lines

```yaml
# .assembly-line/lines/docs-fix.yaml
description: Fix a documentation problem and check the links.
params:
  link_check: { default: "npx markdown-link-check README.md" }
stations:
  - id: fix
    role: implementer          # a role, never a model name
    workspace: write           # none | read | write
    instructions: Fix this documentation problem. {{request}}
    outputs: [changes.md]
  - id: links
    run: "{{params.link_check}}"            # a shell check
    on_fail: { goto: fix, max_attempts: 3 } # send the work back with the output
  - id: review
    line: starter/independent-review        # reuse another line as a station
    with: { criteria: changes.md, work: changes.md, subject: the documentation change }
    on_fail: { goto: fix }
  - id: publish
    kind: human                # a person decides
    gate: required-approval    # never skipped, even with --auto
```

Station fields: `id`, `name`, `kind` (`agent`, `shell`, `human`, `line`), `role`,
`instructions` or `prompt` (a Markdown file), `inputs`, `outputs`, `workspace`, `run`,
`line` + `with`, `gate` (`approval`, `required-approval`), `verdict`, `independent`,
`on_fail`, `timeout_minutes`, `locked`.

`asm line show <line>` prints the resolved stations; `asm line validate` checks every line
in the project, including that each input is produced by an earlier station.

## Templates: share, customise, lock

A **catalog** is a folder (usually a git repo) of templates plus an optional policy. An
org keeps one; people add it once.

```bash
# The org sets one up
asm catalog init ../payments-catalog --name payments --owner "Payments"
asm catalog add payments ../payments-catalog
asm template publish my-line --catalog payments --release 1.0.0
# ...then commits and pushes that folder to a private git repo.

# Everyone else
asm catalog add payments https://github.com/acme/payments-catalog.git --repo
asm template list --audience engineering
```

`--repo` records the catalog in the project's config so teammates get it automatically.
Access is whatever the git repo allows; changes to templates go through pull requests.

There are three ways to use a template, from least to most changed:

1. **Run it as it is**, with your own parameter values:
   `asm run payments/pay-feature "..." --param test_command="make test"`
2. **Extend it** and stay linked, so you keep receiving the org's updates:
   `asm template use payments/pay-feature --as checkout` writes a small file you edit:

   ```yaml
   extends: payments/pay-feature
   with: { test_command: "make test-checkout" }
   patch:
     - update: { id: spec, append_instructions: "State the rollout plan." }
     - insert: { after: verify, station: { id: lint, run: "make lint" } }
     - remove: deliver
   ```
3. **Fork it** into a full private copy that no longer follows the template:
   `asm template use payments/pay-feature --as checkout --fork`

Extending chains: a company template can be extended by an org, whose template is
extended by a team, whose line is adjusted in one repo.

A template author can mark a station `locked: true`. Lines that extend the template
cannot remove, replace or change it:

```
asm: Station "security" is locked by payments/pay-feature and cannot be removed
```

## Settings and policy

Settings are layered, later wins:

1. built-in defaults
2. each catalog's `policy.yaml` → `defaults`
3. the project: `.assembly-line/config.yaml`
4. the person: `~/.assembly-line/config.yaml`
5. each catalog's `policy.yaml` → `enforce` (overrides everything)

```yaml
# policy.yaml in a company catalog
defaults:
  routing: { roles: { reviewer: { harness: codex } } }
enforce:
  harnesses: { allow: [claude-code, codex] }      # nothing else is launched
  routing: { independence: require-cross-family }
```

`asm doctor` shows which layers are in effect, what is locked, and any setting that
tried to override a locked one.

## Models and harnesses

Stations name a **role**; config decides who does it. Nothing in a line names a model, so
the same template works for a team on one harness and a team on five.

```yaml
routing:
  default: { harness: auto }          # first installed, allowed harness
  roles:
    planner:     { harness: claude-code, tier: strong }
    implementer: { tier: standard, escalate: { tier: strong }, escalate_after: 2 }
    mechanical:  { harness: pi, model: "openrouter/some-cheap-model" }
    reviewer:    { harness: codex, fallback: [{ harness: claude-code, tier: strong }] }
  independence: prefer-cross-family
harnesses:
  prefer: [claude-code, codex, cursor, gemini, pi, opencode]
```

- **Tiers** (`strong`, `standard`, `fast`) map to a model per harness, so a role can ask
  for capability without naming a model. Set `model` when you want a specific one.
- **Independent stations** (reviews, verification) are never judged in the builder's
  context. `independence` chooses how strictly: `fresh-context` (a new session, the
  default), `prefer-cross-family` (a model from a different lab when one is installed),
  or `require-cross-family` (fail rather than settle for less).
- **One harness is enough.** With a single CLI installed every role goes to it. With none,
  stations wait for whoever is driving the run.
- **Checks decide.** Shell stations pass or fail on their exit code; model review sits on
  top of them, not instead of them.

Supported harnesses, and how each adapter was checked:

| Harness | Launched by `asm` | Driven from inside | Flags checked against |
|---|---|---|---|
| Claude Code | yes | skill in `.claude/skills`, MCP | `claude` 2.1.346, and real runs in read and write mode |
| Gemini CLI | yes | skill in `.agents/skills` | `gemini` 0.73.0 `--help` |
| pi | yes | skill in `.agents/skills` | `pi` 0.73.1 `--help` |
| OpenCode | yes | skill in `.agents/skills` | `opencode` 1.19.6 `run --help` |
| Codex CLI | yes | skill in `.agents/skills` + `AGENTS.md` | **not checked against a real binary** |
| Cursor CLI | yes | skill in `.cursor/skills`, MCP | **not checked against a real binary** |
| Antigravity | no | skill in `.agents/skills` | n/a |

Adapters are data. If a CLI changes its flags, or you use one that is not listed, define
it in config without touching code:

```yaml
harnesses:
  definitions:
    codex: { args: { write: ["--sandbox", "workspace-write"] } }   # correct a built-in
    my-agent:                                                      # add your own
      bin: [my-agent]
      family: openai
      args: { base: [run], prompt: ["{prompt}"], model: ["--model", "{model}"] }
```

## What is on disk

```
.assembly-line/
  config.yaml          project settings and pinned catalogs (commit this)
  lines/               this project's lines (commit these)
  runs/<id>/           one folder per run (ignored by git)
    run.json           state, including a copy of the line as it was when the run started
    events.jsonl       audit trail: who or what did each thing, and when
    artifacts/         what stations produced
    packets/           the exact instructions each station was given
```

## Not built yet

- A server: single sign-on, roles and permissions, a shared run board, cross-machine
  runs. Today access control is the catalog's git repo, and policy is enforced on the
  machine that runs `asm`, so a determined person can bypass it locally.
- Parallel stations, scheduled and event-triggered runs.
- Cloud agents as workers (Cursor Cloud, Codex cloud).
- Cost tracking and budgets. Durations and the harness and model used are recorded;
  token cost is not.
- Automatic failover when a harness hits a rate limit mid-run. The run stops with the
  reason and `asm retry` resumes it.

## Development

```bash
npm test        # compiles and runs the test suite
```
