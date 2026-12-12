# pstack skills

These are the skills and subagent definitions from **pstack** by Lauren Tan, copied from
<https://github.com/cursor/plugins/tree/main/pstack> at commit `c6a1d76` (plugin version
0.15.51). They are under the MIT license in [LICENSE](LICENSE), copyright Lauren Tan.

The files are unchanged. Left out, to keep the copy small: the plugin's `docs/`, `assets/`
and `automations/` folders, and the test fixtures in `skills/statechart/scripts/test`.
`catalog.yaml` and this file were added so assembly-line can list the skills.

"pstack" and "Cursor" are their owners' names. This copy is not affiliated with or
endorsed by them.

## Using them

```bash
asm skill list --catalog pstack
asm skill add pstack/unslop pstack/in-your-own-words
asm skill add 'pstack/*'            # all of them
```

A line can also hand a skill to a station: `skills: [pstack/unslop]`.

The skills were written for the pstack plugin running in Cursor. Copied one at a time they
work as plain instructions, but several expect things only the full plugin sets up: the
two subagents in `agents/`, a model rule file written by `/setup-pstack`, and skills from
`cursor-team-kit`. For the whole experience in Cursor or Claude Code, install the plugin
the way its own README says.

## Updating this copy

Copy `skills/`, `agents/` and `LICENSE` again from a newer commit, remove
`skills/statechart/scripts/test`, and update `version` and `commit` in `catalog.yaml`.
