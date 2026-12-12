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
git clone https://github.com/thirstyeggplant/assembly-line && cd assembly-line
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

The starter catalog that ships with `asm`:

| Template | For | What it does |
|---|---|---|
| `starter/software-feature` | engineering | spec, plan, build step by step, run the checks, independent review, delivery note |
| `starter/software-feature-pr` | engineering | the same, then commit, push and open a pull request after a required sign-off |
| `starter/docs-update` | docs, engineering, support | outline, edit the pages, docs check, independent review |
| `starter/design-spec` | design, product | problem, three options, design spec, independent review, owner sign-off |
| `starter/product-brief` | product, design, marketing | frame, research, brief, independent review, owner sign-off |
| `starter/data-analysis` | data, finance, operations | question, analysis, independent recheck of the numbers, report |
| `starter/ops-runbook` | operations, SRE, IT | scope, runbook, two independent reviewers, owner sign-off |
| `starter/support-reply` | support, customer success | case notes, draft reply, independent check, a person approves sending |
| `starter/independent-review` | any | building block: a reviewer who did not do the work judges it |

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
`on_fail`, `timeout_minutes`, `locked`, `reviewers` + `pass`, `each`, `variants`.

`asm line show <line>` prints the resolved stations; `asm line validate` checks every line
in the project, including that each input is produced by an earlier station.

### Several reviewers

```yaml
  - id: review
    role: reviewer
    verdict: true
    independent: true
    reviewers: 3          # three separate reviews, run at the same time
    pass: majority        # all (default) | majority | any
    outputs: [review.md]
    on_fail: { goto: build }
```

Each reviewer gets the same packet and cannot see the others. Where routing gives the
reviewer role more than one usable harness, the reviewers are spread across them. The
individual reviews and the tally are combined into the station's output.
When a session is driving the run itself (`--host`), it does a single review.

### One dispatch per plan step

```yaml
  - id: build
    workspace: write
    inputs: [spec.md, plan.md]
    outputs: [build-notes.md]
    each: plan.md         # an earlier artifact that holds a step list
```

The step list is a fenced block in the plan (or a whole YAML or JSON file):

````markdown
```steps
- title: Add the export endpoint
  role: implementer
  detail: src/reports/export.ts
- title: Rename the old route
  role: mechanical
```
````

The station is then run once per step, in order, and each step is routed by its own
`role`. That is how a strong model can plan while routine steps go to a cheaper one: give
`mechanical` a fast model in your routing. Notes from the steps are collected into the
station's output. If a run stops part way, `asm retry` carries on at the step that
failed. Work that a check or reviewer sends back is fixed in a single dispatch with the
feedback. With no step list in the artifact, or when a session is driving the run itself
(`--host`), the station runs once as usual.

### Different wording per model

```yaml
  - id: plan
    role: planner
    prompt: prompts/plan.md
    variants:
      openai:        { prompt: prompts/plan.openai.md }      # a model family
      gemini:        { append_instructions: "Keep it under two pages." }   # a harness
      "model:*haiku*": { instructions: "Plan in five bullets." }           # a model name
```

The most specific match wins: model, then harness, then family. Stations with no matching
variant use their normal instructions.

### Testing a line

A fixture runs a line with scripted stations instead of models, so you can check its
gates and rework loops in a second, for free, before anyone relies on it.

```yaml
# .assembly-line/fixtures/docs-fix/sent-back-once.yaml
request: Fix the install steps
replies:                       # what an agent station says, by visit (the last repeats)
  review.check: ["Step 2 is wrong.\n\nVERDICT: REVISE", "VERDICT: APPROVE"]
shell: { links: [1, 0] }       # exit codes of a shell station, by visit
gates: { publish: approve }    # approve (default) or reject
expect:
  status: done
  visits: { fix: 3, review.check: 2 }
  artifacts: [review.md]
```

`asm line test` runs every fixture in the project; `asm line test <line>` runs one line's;
`asm line test --catalog <name>` runs a whole catalog's, which is what a catalog's CI
should do. A template keeps its fixtures in `templates/<name>/fixtures/`, and
`asm template publish` copies a line's fixtures along with it. `expect` can also check
`order` (stations in the order they started), `steps` and the text of a `failure`.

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

### Hooks

Shell commands that run around stations, set in any settings layer (so an org can
enforce them from its catalog):

```yaml
hooks:
  before_station: ["./scripts/change-freeze-check.sh"]   # non-zero exit stops the run
  after_station:  ["./scripts/record.sh"]
  on_gate:        ["./scripts/notify.sh \"$ASM_LINE is waiting at $ASM_STATION\""]
  on_finish:      ["./scripts/notify.sh \"$ASM_LINE ended: $ASM_STATUS\""]
```

Each command gets `ASM_EVENT`, `ASM_RUN_ID`, `ASM_LINE`, `ASM_STATION`, `ASM_STATUS`,
`ASM_ARTIFACTS` and `ASM_PROJECT`, runs in the project folder and is stopped after a
minute. Only `before_station` can stop a run; failures of the others are recorded in the
run's log. Hooks are ordinary shell commands with your permissions, exactly like shell
stations, so add a catalog only from a source you trust.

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
- **Failover.** If a harness errors or is rate limited, the station goes to the next
  candidate: the route's `fallback` list, or with `harness: auto` every other installed,
  allowed harness in `prefer` order. If every candidate is rate limited the run can wait
  and try again (`limits: { rate_limit_retries: 3, rate_limit_wait_minutes: 10 }`; off by
  default). A harness that ran out of time is not failed over. The run records who
  actually did the work.

`asm stats` reads the run history and reports, per line, how runs ended and how long they
took, and per harness and model: calls, failures, rate limits, average time, how often
its work was sent back, and how its reviews split between approve and revise.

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
- Cost tracking and budgets. `asm stats` reports time and pass rates per model; token
  cost is not recorded.
- A pull request integration beyond the `software-feature-pr` template, which commits,
  pushes and calls `gh pr create` after a required sign-off. Nothing watches the pull
  request afterwards.

## Development

```bash
npm test        # compiles and runs the test suite
```
