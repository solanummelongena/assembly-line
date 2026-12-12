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
| `starter/intake` | any | give it any request: it picks the line, fills in what that line needs, starts the run there, and asks you only when it cannot tell |
| `starter/software-feature` | engineering | spec, plan, build step by step, run the checks, independent review, delivery note |
| `starter/software-feature-pr` | engineering | the same, then commit, push and open a pull request after a required sign-off |
| `starter/bug-fix` | engineering | show the bug failing, find the cause, fix, show the same command passing, independent review, sign-off on the evidence |
| `starter/lesson-to-check` | engineering, platform | turn a correction people keep giving into a lint rule, test or script |
| `starter/improve-skill` | any | change a shared skill from what keeps being sent back, review it, publish it as a new version |
| `starter/improve-line` | any | change one of your lines from how its runs went, prove it with the line's test runs, publish it as a new version |
| `starter/docs-update` | docs, engineering, support | outline, edit the pages, docs check, independent review |
| `starter/design-spec` | design, product | problem, three options, design spec, independent review, owner sign-off |
| `starter/product-brief` | product, design, marketing | frame, research, brief, independent review, owner sign-off |
| `starter/data-analysis` | data, finance, operations | question, analysis, independent recheck of the numbers, report |
| `starter/ops-runbook` | operations, SRE, IT | scope, runbook, two independent reviewers, owner sign-off |
| `starter/support-reply` | support, customer success | case notes, draft reply, independent check, a person approves sending |
| `starter/independent-review` | any | building block: a reviewer who did not do the work judges it |

## Where you can use it

| Where you work | How |
|---|---|
| **A terminal** | `asm run ...` launches agent CLIs headless for each station and stops at gates. Add `--json` for scripts and CI. |
| **Inside an agent harness** | `asm install <harness>` writes an [Agent Skill](https://agentskills.io) the harness picks up. Ask it to "run the software-feature line for X"; the session does the stations itself and calls `asm` to move the run along. |
| **A chat app** | `asm mcp` serves the same operations over the Model Context Protocol. `asm install claude-code --mcp` or `asm install cursor --mcp` writes the config. A chat app on the web connects to a [shared server](#shared-server) instead. |
| **A browser** | `asm serve` gives a team a run board, a page per run with Approve and Send back, a form to start runs, and stats. See [Shared server](#shared-server). |
| **Slack and tickets** | Gates and endings are posted to a channel, with Approve and Send back buttons; a run can start from a GitHub, Jira or Linear ticket and reports back on it. See [Chat and tickets](#chat-and-tickets). |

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

Station fields: `id`, `name`, `kind` (`agent`, `shell`, `human`, `line`, `handoff`), `role`,
`instructions` or `prompt` (a Markdown file), `inputs`, `outputs`, `workspace`, `run`,
`line` + `with`, `gate` (`approval`, `required-approval`, `when-asked`), `verdict`,
`independent`, `on_fail`, `timeout_minutes`, `locked`, `reviewers` + `pass`, `each` +
`at_once`, `parallel`, `recheck`, `variants`, `skills`, `route` + `allow`. At the top of
a line file: `description`, `params`, `extends`, `priority` and `checkout`.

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

### Stations at the same time

Give stations that sit next to each other the same `parallel` name and they are worked on
at once. The run moves on when all of them have passed.

```yaml
  - id: lint
    run: npm run lint
    parallel: checks
    on_fail: { goto: build }
  - id: tests
    run: npm test
    parallel: checks
    on_fail: { goto: build }
  - id: security
    role: reviewer
    verdict: true
    parallel: checks
    outputs: [security.md]
    on_fail: { goto: build }
```

If one of them sends the work back, the whole group is done again after the fix, because
the fix may have changed what the others looked at. If one fails outright, the run fails
once the others have finished. `asm line validate` refuses a group that could not safely
be done at once: the stations must be agent or shell stations with no gate, none may read
a file another one writes, they may only send work back to a station before the group,
and at most one may change project files. When your own session drives the run
(`--host`), the stations go one after another.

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

**Steps at the same time.** Add `at_once: 3` (up to 8) to the station and steps that do
not depend on each other are done together. The plan says what depends on what:

````markdown
```steps
- title: Add percentOff
- title: Add addTax
  after: []            # needs no earlier step
- title: Export both from index.js
  after: [1, 2]        # needs steps 1 and 2
```
````

A step with no `after` waits for the step before it, so a plan that says nothing is done
in order as before. When the steps change files and the run has
[a checkout of its own](#a-checkout-per-run), each step works in its own copy of that
checkout, and the copies are merged back in order. Two steps that changed the same lines
are not merged blindly: the later one is done again on top of the first. In the shared
project folder, steps that change files stay one after another; read-only steps still go
at once. `starter/software-feature` builds with `at_once: 3`.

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

## Many requests at once

Two things let you keep sending requests without them getting in each other's way: each
run can work in a checkout of its own, and an intake line can decide which line each
request goes to.

### A checkout per run

By default every run works in your project folder, so two runs at once would edit the
same files. Turn this on and each run gets its own copy of the project on its own branch:

```yaml
# .assembly-line/config.yaml
checkout:
  mode: per-run          # default: shared
  setup: npm ci          # optional: run once in each new checkout, before the first station
  base: main             # optional: where each run starts from (default: the last commit you are on)
limits:
  concurrent_runs: 3     # how many of these "asm serve" works on at once (default 3)
```

`asm run <line> "..." --checkout per-run` does it for one run. What happens:

- The run starts from the last commit. Changes you have not committed are not in it; the
  run says so when it starts.
- Its checkout is a git worktree under `~/.assembly-line/checkouts/`, outside your
  project, on a branch named `asm/<run id>`. Your own folder and branch are not touched.
- The run's state (artifacts, log) still lives in your project's `.assembly-line/runs`,
  so `asm status --all` and the server's board show every run in one place.
- Each station that changes files leaves its work as a commit on that branch, and every
  later station is told which commit the run started from, so a reviewer can see the
  whole change with one `git diff`.
- When the run is done the checkout is removed. The run then tells you the branch and the
  commands to review and merge it, unless you asked for it to be merged (below). A run
  that changed no files leaves no branch.
- A failed or cancelled run keeps its checkout so you can look, fix and `asm retry`.
  `asm checkout list` shows what is on disk; `asm checkout clean` removes checkouts of
  finished and cancelled runs (add `--failed` for failed ones) and keeps their work on
  the branch. Retrying a run whose checkout was removed puts it back.

`asm serve` works on runs that have their own checkout side by side, up to
`limits.concurrent_runs` per project; the rest show as queued. Runs that share the
project folder are still worked on one at a time. From the command line, each `asm run`
is its own process, so start as many as you like in separate terminals.

Good to know: a line can opt out with `checkout: shared` at the top of its file, or with
`checkout: none` when it changes no files at all (the intake line does). A line with
`checkout: none` never waits behind other work on the server. Branches are local; pushing and pull
requests are what `starter/software-feature-pr` adds. When your own agent session drives
the run (`--host`), the work packet tells it to work in the run's checkout, and your
harness may ask before editing files there.

### Keeping up with the main branch, and merging

While a run works, other work lands on the branch it started from. Two settings deal with
that:

```yaml
# .assembly-line/config.yaml
checkout:
  mode: per-run
  update: true        # before a run finishes, merge in what landed on the branch it started from
  when_done: merge    # then move that branch up to the run's work (default: branch = leave it to you)
```

With `update: true`, when the last station has passed (and its sign-off given), the run
merges the branch it started from into its own branch.

- **Nothing new there:** the run finishes as usual.
- **It merged cleanly:** the checks are run again on the merged result. Those are the
  shell stations after the last station that changes files which have an `on_fail` (mark
  any other station with `recheck: true`). A check that now fails sends the work back to
  the builder like any failed check, and the run comes round again.
- **It clashed:** the merge is left open with the usual conflict markers and the builder
  is sent back to settle them, with the list of files. Once no markers are left the merge
  is finished and the checks run again. A line with no station that changes files fails
  with the commands to settle it by hand, after which `asm retry` carries on.

This is tried at most three times per run, so two busy branches cannot keep a run going
round for ever.

With `when_done: merge` (which turns `update` on), the branch the run started from is then
moved up to the run's work. It is only ever a fast-forward: if that branch moved again in
the meantime, or its folder has uncommitted changes in the way, nothing is forced, the
run still finishes, and it tells you the branch was not merged and why. Use a
`required-approval` gate on the last station if a person must agree before anything lands.

For a run that finished earlier: `asm checkout update <run>` brings its branch up to date,
and `asm checkout update <run> --merge` also lands it. Both stop at a clash and tell you
the files.

Only the local branch is followed. Fetching from a remote first, and pull requests, are
not part of this; `starter/software-feature-pr` opens a pull request instead.

### Intake: one front door

```bash
asm run starter/intake "Export downloads an empty file since Tuesday"
```

Intake lists the lines this project can run, has a planner pick the one that fits, and
starts a new run on that line with the request and the parameters the line needs (for a
bug, the command that shows it). The intake run ends there and points to the run it
started; that run points back. On the command line the new run carries straight on; on
the server it shows up on the board like any other.

- **When it cannot tell**, it asks instead of guessing. The run waits with the question,
  and you answer with `asm reject <run> --feedback "<your answer>"` (or in the web page's
  answer box). This happens even with `--auto`.
- **Limit where requests may go** with `--param lines="bug-fix, software-feature, docs-*"`.
  A route to any other line is refused. Give your team's own rules in plain words with
  `--param guidance="anything touching billing goes to payments-feature"`.
- **Make it yours**: `asm template use starter/intake` adds it to the project, where you
  can fix those parameters or change the instructions.
- **Permissions** on the server still hold: the new run is only started if the person
  whose action led to it may start that line themselves. A trigger may point at intake,
  so alerts and tickets are sorted too.

- **Several things in one request** become several runs. When a request asks for things
  that belong on different lines (a bug and a feature, say), the sorter writes one entry
  per piece, each with its own wording, and each becomes a run of its own (six at most).
  If any one of them cannot be started, none is, and the sorter is told why.
- **Something already being worked on** is not started twice. Intake looks at the runs
  that are open (`asm status --open`), and when the request is the same as one of them it
  points to that run instead. The existing run records who else asked, the web page shows
  "Also asked for by", and the person is told where their request went.

It is built from two pieces any line can use. A station with `gate: when-asked` stops for
a person only if its output has a line starting with `ASK:`. A `kind: handoff` station
reads a route another station wrote and starts a run on the line it names:

```yaml
  - id: sort
    role: planner
    outputs: [route.md]        # ends with a ```route block: line, request, params;
                               # or runs: [ ... ] for several; or same_as: <run id>
    gate: when-asked
    instructions: Pick the line for this request ...
  - id: start
    kind: handoff
    route: route.md
    allow: "bug-fix, software-feature"   # optional
    on_fail: { goto: sort }              # a route that cannot be followed goes back with the reason
```

A request can be handed from line to line at most five times, so two lines that point at
each other cannot go round for ever.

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

## Skills: share, version, improve

A **skill** is a folder with a `SKILL.md`: instructions an agent picks up when the work
calls for them (the open [Agent Skills](https://agentskills.io) format, read by Claude
Code, Cursor, Codex and others). A catalog shares skills the same way it shares line
templates, under `skills/<name>/`, and every published change is a numbered version.

```bash
asm skill list                                  # what the catalogs you have added share
asm skill add payments/reply-style              # copy it into this project
asm skill status                                # versions in use, local edits, newer versions
```

`asm skill add` copies the skill into the skills folder of each harness the project uses
(`.claude/skills`, `.cursor/skills`, `.agents/skills`; choose with `--harness a,b`) and
records it in `.assembly-line/skills.yaml`:

```yaml
install_to: [claude-code, cursor]
skills:
  reply-style: { from: payments/reply-style, version: 1.1.0, hash: 0f3c9a52be71 }
```

Commit that file. A teammate who pulls runs `asm skill sync` and has exactly the same
versions, whichever harness they use. The hash is of the skill's files, so an edit made in
one project shows up in `asm skill status` instead of being silently overwritten.

**Publishing a version.** Edit the project's copy, then:

```bash
asm skill publish reply-style --catalog payments --bump minor \
    --note "Answer first; stop repeating the question." --commit
```

That checks the skill is well formed, copies it into the catalog, sets its version, adds
the note to the skill's `CHANGELOG.md`, and with `--commit` commits it in the catalog's
git repository and tags it `skill/reply-style@1.1.0`. Pushing is left to you, so the change
can go through a pull request like any other. `--bump` takes `patch`, `minor` or `major`;
`--release 2.0.0` names the version outright.

**Moving between versions.** Teammates decide when to move:

```bash
asm catalog update payments && asm skill update reply-style   # take the newest
asm skill add payments/reply-style@1.0.0                      # or stay on, or go back to, an older one
```

The older version is fetched from the catalog's git history by its tag, and
`asm skill status` keeps saying that a newer one exists.

**Lines are versioned the same way.** `asm template publish <line> --catalog <name> --bump
minor --commit` sets the template's version and tags it `template/<line>@<version>`.

**Handing a skill to a station.** A station can name skills, and whoever does the station
gets their text in the work packet, so it also reaches a headless worker or a cloud agent
that never saw the project's skills folder:

```yaml
- id: draft
  role: writer
  skills: [reply-style, pstack/unslop]   # this project's copy, or <catalog>/<skill>
  instructions: Draft the reply.
```

The run keeps the text, version and hash of each skill as it was at the start, so you can
tell afterwards which version a piece of work was done with.

### Improving skills and lines

Two starter lines close the loop. Each one gathers the evidence, has an agent propose one
change, stops for your approval of the proposal, makes the change, checks it, has an
independent reviewer judge it, and then stops again: a person always approves the release,
even in a run started with `--auto`. Only then is it published, committed and tagged.

```bash
asm run starter/improve-skill "Reviewers keep sending replies back for burying the answer" \
    --param skill=reply-style --param catalog=payments --param bump=minor

asm run starter/improve-line "Builds fail at review for missing tests; check earlier" \
    --param line=checkout --param catalog=payments
```

`improve-skill` works from `asm lessons` (what people, reviewers and checks sent back) and
is told to prefer cutting or rewording over adding. `improve-line` works from `asm stats`,
`asm lessons` and the line's own test runs, which must pass before review, and it is told
not to weaken a check or drop a gate to get there.

### Skills that come with asm

Two sets of MIT-licensed skills are included as read-only catalogs, copied unchanged from
[cursor/plugins](https://github.com/cursor/plugins):

| Catalog | What | License |
|---|---|---|
| `pstack` | The 60 skills of Lauren Tan's pstack 0.15.51: restating the goal, reproducing before fixing, proving a change works, turning corrections into checks, cutting filler from writing, and more | MIT, (c) Lauren Tan |
| `cursor-team-kit` | 18 skills from Cursor Team Kit 1.2.0, some of which pstack calls | MIT, (c) Cursor |

```bash
asm skill list --catalog pstack
asm skill add pstack/in-your-own-words pstack/unslop
```

Every copy carries its license file. They were written for the full pstack plugin in
Cursor; copied one at a time they work as instructions, but some expect pieces only the
plugin sets up. See `third_party/pstack/README.md` and `THIRD_PARTY_NOTICES.md`. To change
one for your team, add it, edit it, and publish it to your own catalog under your own
version numbers; the license file goes with it.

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

### Cost and budgets

Where a harness reports what a call cost, `asm` records it on the run, per station and
per call. `asm status` shows the running total and `asm stats` adds cost and token
columns per line and per model. Claude Code reports cost itself. For a harness that
reports only token counts, give prices and the cost is estimated (and marked as such):

```yaml
pricing:                       # US dollars per million tokens, by model name pattern
  "gpt-5*": { input: 1.25, output: 10 }
limits:
  run_budget_usd: 5            # a run stops before starting a call once it has cost this much
  daily_budget_usd: 50         # no new agent work in this project once today's runs cost this much
```

A run that hits a budget stops as failed with the reason; raise the budget and
`asm retry` carries on from the same station. Calls whose harness reports neither cost
nor tokens count as zero, so a budget is a floor on spending, not a guarantee.

### Cloud agents as workers

A station can be done by a hosted agent instead of a CLI on this machine. `cursor-cloud`
is built in: set `CURSOR_API_KEY` and route a role to it.

```yaml
routing:
  roles:
    implementer: { harness: cursor-cloud }
```

`asm` sends the station's instructions with the repository address and a branch name,
waits for the job, takes the agent's reply as the station's output, and for a station
that changes files moves your checkout onto the branch the agent pushed. The project
must have a pushed, clean working tree, because the agent works from the remote. Other
hosted agents are described in config the same way as CLIs (`harnesses.definitions.<name>.cloud`:
where to start a job, where to poll, which status values mean done).

Supported harnesses, and how each adapter was checked:

| Harness | Launched by `asm` | Driven from inside | Flags checked against |
|---|---|---|---|
| Claude Code | yes | skill in `.claude/skills`, MCP | `claude` 2.1.346, and real runs in read and write mode |
| Gemini CLI | yes | skill in `.agents/skills` | `gemini` 0.73.0 `--help` |
| pi | yes | skill in `.agents/skills` | `pi` 0.73.1 `--help` |
| OpenCode | yes | skill in `.agents/skills` | `opencode` 1.19.6 `run --help` |
| Codex CLI | yes | skill in `.agents/skills` + `AGENTS.md` | `codex` 0.177.3 `exec --help`; **not run** (no account in the test environment) |
| Cursor CLI | yes | skill in `.cursor/skills`, MCP | **not checked against a real binary** |
| Cursor Cloud | yes, over its API | n/a | written from the published v0 API reference and tested against a local stand-in; **not run against the live service** |
| Antigravity | no | skill in `.agents/skills` | n/a |

**Agents often may not run commands.** A harness launched without a person watching
refuses what its own permission settings do not allow: Claude Code, for example, lets a
station edit files but turns down `npm test` unless the project's `.claude/settings.json`
allows it. So do not rely on an agent to run your checks. Put each check in a shell
station (`run: npm test`); the line runs it itself, and every later station's work packet
lists the checks that have passed, with the command and where its output is, so a
reviewer does not have to take anyone's word or run it again.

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

## Shared server

One person's terminal is enough to use `asm`. A team gets more from a server: everyone
sees the same runs, sign-offs are tied to who people are, and what someone may do is
decided on the server rather than on their own machine.

```bash
asm server init shop=/srv/checkouts/shop      # writes ~/.assembly-line/server.yaml
asm server token ana@example.com --role admin # prints an API token once; only its hash is stored
asm serve --port 4680                         # http://127.0.0.1:4680
```

The web page has a run board (needs a person, in progress, done, stopped), a page per run
with its stations, artifacts, activity and the Approve and Send back buttons, a form to
start a run from any line, stats, and a [Control page](#control-every-project-at-once)
that covers every project at once. It is plain HTML and JavaScript with no build step.

The server works on runs in the background: one at a time per project while runs share
its folder, several at once when each run has
[a checkout of its own](#a-checkout-per-run). Cancelling a run stops the agent or command in flight. If the
server stops mid-run, the run shows as interrupted and can be resumed.

**Who you are.** `auth.mode` in `server.yaml`:

| Mode | How people sign in |
|---|---|
| `tokens` (default) | an API token per person, pasted into the page or given to `asm login` |
| `header` | your single sign-on proxy sets a header (`x-forwarded-email` by default) and the server trusts it only from `auth.trusted_proxies`; tokens still work for the CLI and chat apps |
| `none` | no sign-in; the server answers only on the machine it runs on |

**What you may do.** Roles are `viewer`, `requester`, `runner`, `approver`, `admin`. A
requester may send requests to [the shared inbox](#a-shared-inbox-for-everyone) and follow
their own, but not pick a line or approve anything. Rules narrow that
by line and group (groups come from `users.<name>.groups` or the proxy's groups header):

```yaml
users:
  ana@example.com: { role: admin }
  ben@example.com: { role: approver, groups: [payments-leads] }
default_role: viewer            # for people the sign-on lets in but this file does not list; "none" turns them away
rules:
  - lines: "payments-*"         # also matches a project line that extends a template named this way
    view: [payments, payments-leads]
    run: [payments]
    approve: [payments-leads]
separate_approver: true         # a required sign-off cannot come from whoever started the run
```

People who may not see a line do not see its runs, artifacts or stats either.

**From your own machine.** `asm login <address> --token <token>`, then the usual commands
with `remote` in front: `asm remote control`, `request`, `run`, `status`, `watch`, `approve`,
`reject`, `artifact`, `log`, `retry`, `cancel`, `priority`, `stats`, `lessons`. By default the server's agents
do the stations. `--by me` leaves them to you (`asm remote station show`, then
`asm remote station done --output name=file`), which works for stations that produce
documents but not for ones that change project files.

**From a chat app on the web.** The server speaks MCP at `/mcp?project=<name>` with the
same tools as `asm mcp`. Give the app that address and a token as an
`Authorization: Bearer` header; it then acts as that person, with their permissions.

**Started by another system.** A trigger starts one fixed line and has its own secret, so
an alerting tool or a nightly job can start that run and do nothing else:

```yaml
triggers:
  - { name: latency-alert, project: shop, line: starter/bug-fix, secret_env: ALERT_SECRET,
      request: "An alert fired. Find out why.", params: { repro_command: "./scripts/latency-check.sh" } }
```

```bash
curl -X POST https://asm.example.com/trigger/latency-alert \
  -H "Authorization: Bearer $ALERT_SECRET" -d '{"request": "p95 checkout latency above 2 s"}'
```

Put the server behind HTTPS before using it beyond one machine; it does not terminate TLS
itself.

### A shared inbox for everyone

Most people in a company should not have to know what a line is. They say what they need,
and the factory sorts it.

```yaml
# server.yaml
default_role: requester         # anyone the sign-on lets in may send requests
inbox:
  line: starter/intake          # the line every request goes to first (this is the default)
  params: { lines: "bug-fix, software-feature, docs-*", guidance: "billing goes to payments-feature" }
```

What a person with the `requester` role gets:

- **A box on the web page**: "What do you need?" and a Send button. No line to pick.
- **From a terminal**: `asm remote request "Export downloads an empty file" [--ticket github:acme/shop#12]`.
- **From a chat app** connected to the server's MCP address: the `send_request` tool.
- **Their own requests**, and where each one went, under "Mine" on the board or
  `asm remote status --mine`. They can withdraw a request of theirs.
- **Questions come back to them.** When the sorter cannot tell where a request belongs it
  asks, and the person who sent it may answer, on the page or in Slack. They cannot
  approve anything else.

The request is sorted by the inbox line, which starts the right line (or several, or
points to a run that already covers it, see [Intake](#intake-one-front-door)). The run it
starts belongs to the person who asked, so they can follow it, while approvals stay with
the people whose role allows them. The inbox may start lines the requester could not
start by hand; limit where requests can go with the `lines` parameter.

**From Slack.** Add a slash command to your Slack app (for example `/factory`) with the
request URL `<server>/connect/slack/command`. `/factory the export is empty since Tuesday`
sends a request as the person who typed it, mapped through `slack.users` as for the
buttons. With more than one project, start with its name: `/factory shop: ...`. To let
people who are not listed send requests too, set `slack: { requests_from: anyone }`; they
come in as `slack:<their id>` with the requester role and nothing more. Questions and the
final result are posted with a mention of the person who asked.

**From GitHub issues.** Point a repository webhook (content type JSON, "Issues" events) at
`<server>/connect/github/webhook` and name its secret:

```yaml
# server.yaml
github:
  webhook_secret_env: GITHUB_WEBHOOK_SECRET
  label: factory                # optional: only issues given this label; without it, every new issue
  project: shop                 # which project they belong to (needed with more than one)
  repos: { acme/docs: handbook }  # optional: issues of these repositories go to another project
```

A new issue (or one given the label) becomes a request with the issue as its ticket, so
the run comments on the issue when it waits for someone and when it ends. An issue that
already has an open run is not started twice.

**From anything else.** A [trigger](#shared-server) pointed at `starter/intake` takes a
`request`, and optionally a `ticket` and a `priority`, in its body.

### Who goes first

Runs wait in one queue per project. The order is priority first (`high`, `normal`,
`low`), then arrival.

- A line can carry its own priority: `priority: high` at the top of a hotfix line.
- An approver or admin can set it when starting a run (`asm remote run ... --priority high`,
  or `asm run ... --priority high` locally) and change it while the run waits
  (`asm remote priority <run> high`, or the selector on the run's page). Runs started by
  intake keep the priority of the request.
- The board and `asm remote status` show each waiting run's place in the queue.

Limits keep one line or one person from taking every slot:

```yaml
# .assembly-line/config.yaml
limits:
  concurrent_runs: 3                     # runs with their own checkout worked on at once
  per_line: { "docs-*": 1, "*": 2 }      # at most this many of a line at once (first match wins)
  per_person: 2                          # at most this many started by one person at once
```

A run over a limit waits; it is not refused. Lines with `checkout: none`, such as intake,
do not count against `concurrent_runs`, so sorting never waits behind building.

### Control: every project at once

The **Control** tab of the web page (and `asm remote control` in a terminal) is the one
place to see how the whole factory is doing:

- **Needs attention.** Runs that have stopped come first: failed in the last few days,
  interrupted because the server went down, or an action that did not go through. Then
  runs that are merely slow or costly: waiting long for a person, standing long in the
  queue, quiet for a long time while being worked on, sent back again and again,
  finished but not merged, or close to a budget.
- **Places in use**, per project: how many runs of each kind are being worked on against
  the limit, and the same for each line limit and each person.
- **Being worked on**: the run, its line and station, which step of the plan it is on,
  which harness and model has it, for how long, and the last thing recorded.
- **Queue**, in the order runs will be taken, each with the reason it is waiting ("the
  limit of 1 at once for docs-* lines is reached"). An approver can change a run's
  priority right there.
- **Waiting for a person**: sign-offs, questions and runs waiting for their agent
  session, with how long they have waited and whether you are someone who can decide.
- **Budget**: today's reported spending against `limits.daily_budget_usd`, and a chart of
  the last 14 days with a table behind it.
- **Latest activity** across all projects, in plain words.

It updates by itself every few seconds. Everyone sees it through their own permissions:
runs on lines you may not see are counted in "places in use" (so the numbers add up) but
are not listed, and their cost is left out. Nothing on the page can be done that the
person could not already do on a run's own page.

When a run counts as needing attention is adjustable:

```yaml
# server.yaml (all optional; these are the defaults)
attention:
  waiting_minutes: 120    # waiting for a person this long
  queued_minutes: 30      # standing in the queue this long
  quiet_minutes: 20       # being worked on with nothing recorded this long
  sent_back: 3            # a station on this attempt or a later one
  budget_percent: 80      # a run or a day that has used this much of its budget
  failed_days: 3          # how long a failed or unmerged run stays listed
```

What it does not show: the text an agent is writing while it works (harnesses hand back
their result at the end), and it has no page for editing people, roles or limits.

## Chat and tickets

Secrets are named by environment variable in the config, never written into it.

```yaml
# .assembly-line/config.yaml
connectors:
  slack: { token_env: SLACK_BOT_TOKEN, channel: C0123456 }   # or just { webhook_env: SLACK_WEBHOOK }
  github: { token_env: GITHUB_TOKEN }
  jira: { base_url: https://acme.atlassian.net, email_env: JIRA_EMAIL, token_env: JIRA_TOKEN }
  linear: { key_env: LINEAR_API_KEY }
```

- **Slack.** When a run reaches a gate or ends, a message goes to the channel. With a bot
  token and a shared server the gate message has **Approve** and **Send back** buttons
  (**Answer** when the run is waiting with a question).
  Point the Slack app's interactivity URL at `<server>/connect/slack/actions`, and in
  `server.yaml` set `slack: { signing_secret_env: SLACK_SIGNING_SECRET, users: { U012AB: ben@example.com } }`.
  A click is checked against Slack's signature, mapped to that person, and held to the
  same permissions as the web page.
- **Tickets.** `asm run <line> --ticket github:owner/repo#12` (or `jira:KEY-1`,
  `linear:ENG-1`) takes the ticket's title and text as the request. The run comments on
  the ticket when it waits for sign-off and when it ends (`comment_on_ticket: false`
  turns that off).

A chat or ticket system being down never stops a run; the failure is recorded in the
run's log.

These connectors, the Slack command and the GitHub issues webhook were written from each
service's API reference and tested against local stand-ins and signed test requests. They
have not been run against the live services.

## Learning from what gets sent back

Every time a person, a reviewer or a check sends work back, the reason is kept in the
run's log. `asm lessons` lists them by line and station, with whose work it was:

```
software-feature: work at "build" sent back 4 time(s)
  2026-12-10  ben@example.com, on work by claude-code (sonnet)
      Handlers must not import from the database layer directly.
```

Something said more than once is better as a check that fails by itself than as another
sentence in an instructions file. `asm run starter/lesson-to-check "<the correction>"`
has an agent propose the lint rule, test or script, add it after you approve the
proposal, and prove it flags a bad example and passes a good one.

When the lesson belongs in a shared skill or in the line itself, `starter/improve-skill`
and `starter/improve-line` make the change and publish it as a new version for the team.
See [Improving skills and lines](#improving-skills-and-lines).

## What is on disk

```
.assembly-line/
  config.yaml          project settings and pinned catalogs (commit this)
  skills.yaml          the shared skills this project uses, with versions (commit this)
  lines/               this project's lines (commit these)
  runs/<id>/           one folder per run (ignored by git)
    run.json           state, including a copy of the line as it was when the run started
    events.jsonl       audit trail: who or what did each thing, and when
    artifacts/         what stations produced
    packets/           the exact instructions each station was given

~/.assembly-line/checkouts/<project>/<run id>/    a run's own checkout, when you use them
```

Inside a run's own checkout, `.asm-run/` holds a working copy of the run's artifacts,
because harnesses only let an agent write inside its working folder. It is kept out of
git and copied back to `runs/<id>/artifacts` after each station.

## Not built yet

- Measuring whether a changed skill or line is better. The improve lines rest on the
  evidence, a reviewer and a person; nothing yet runs the same task with the old and the
  new version and compares the results.
- Sharing anything but skills and lines through a catalog. Subagent definitions, hooks
  and tool scripts that are not inside a skill folder are not installed by `asm skill add`.
  (The two subagent files pstack ships are in `third_party/pstack/agents` for you to copy.)
- Proposing improvements unprompted. Someone starts an improve run; nothing watches
  `asm lessons` and starts one.
- Following a remote. Updating and merging work on the local branch a run started from;
  nothing fetches from or pushes to a remote first, and a merge is only ever a
  fast-forward of that local branch.
- Parallel work has limits: in a `parallel` group only one station may change files, and
  plan steps that change files go at once only when the run has its own checkout.
- Spotting a duplicate is the sorter's judgement over the list of open runs. It does not
  compare against runs that are already finished, and it can miss or wrongly match.
- A sign-up page for the inbox. People get in through your single sign-on proxy or a
  token an admin makes; there is no self-service account creation.
- Requests by email, Microsoft Teams, Jira or Linear webhooks. Slack, GitHub issues, the
  web page, the command line, MCP and triggers are the ways in.
- Cloud agents (Cursor Cloud) together with a checkout per run: not tried.
- Scheduled runs. A trigger can be called by any scheduler (cron and `curl`), but the
  server has no clock of its own.
- Watching a pull request after it is opened (review comments, failing CI), and merging.
- An admin page. People, roles and rules are edited in `server.yaml`, and the server
  reads it at start. The Control page shows limits and budgets but does not change them.
- Live agent output. The Control page shows which station, step and model a run is on
  and the last thing recorded, not the text the agent is producing as it goes.
- OAuth sign-in for chat apps. A chat app connects to the server's MCP address with a
  token in a header; apps that only offer OAuth for connectors cannot connect yet. There
  is also no built-in OIDC or SAML: single sign-on means a proxy in front that sets a header.
- Cost for harnesses other than Claude Code works only where the harness reports token
  counts and you supply prices; the adapters for Codex, Gemini, pi and OpenCode do not
  read usage yet.
- Not yet tried against the real thing: the Cursor CLI adapter, Cursor Cloud, Slack
  (messages, buttons and the slash command), GitHub Issues (comments and the webhook),
  Jira, Linear, single sign-on behind a real proxy, and opening a pull request on GitHub.
  Each is tested against a local stand-in.

## Development

```bash
npm test        # compiles and runs the test suite
```
