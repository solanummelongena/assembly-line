import path from 'node:path';
import fs from 'node:fs';
import type { HarnessSpec } from './types.js';
import { FRONT_DOOR_ONLY } from './harness.js';
import { UserError, exists, writeFile } from './util.js';

// The front door: teach an agent harness to drive assembly-line from inside a
// session. Everything it needs is the `asm` command plus one Agent Skill, the
// open SKILL.md format that most harnesses read.

export function skillText(harness: string): string {
  return `---
name: assembly-line
description: Run a piece of work end to end through a gated line (spec, build, verify, review, deliver) using the asm command. Use when the user asks to run a line, start a work order, use a team template, or continue, approve or check a run.
---

# Assembly line

\`asm\` moves a request through a *line*: an ordered list of *stations*. Some stations are yours
to do, some are shell checks, some go to other agents, and some wait for a person. You drive
the run from this session; the state lives in files, so it survives across sessions.

## Start

1. See what is available: \`asm line list\` (add \`--json\` for details). Use \`asm line show <name>\` to see a line's stations and parameters.
2. Pick the line that fits the request. If the user named no line, \`starter/intake\` can pick for you: it sorts the request, starts a run on the right line, and that run becomes the most recent one. If nothing fits, ask the user which to use.
3. Start it: \`asm run <line> "<the request, in the user's words>" --host ${harness} [--param name=value ...]\`

## Loop

After every \`asm\` command, read the last lines of output: they say what the run needs next.

- **A station is waiting for you.** Run \`asm station show\` to read the work packet. Do exactly
  what it says, write the outputs to the paths it lists, then run \`asm station done\`.
  Do one station at a time. Do not skip ahead or merge stations.
- **A gate is waiting for a person.** Show the user what to review (the paths are printed) and
  ask them. Only after they answer, run \`asm approve\` or \`asm reject --feedback "<what they said>"\`.
  Never approve on the user's behalf.
- **A station judges work you did** (the packet says it must be independent). If you can start
  a sub-agent with a fresh context, give it the packet and let it do the station.
- **A station asks a question** (the output says it needs an answer). Put the question to the
  user, then run \`asm reject --feedback "<their answer>"\`. Do not answer it yourself.
- **The work packet names a working folder.** The run has a checkout of its own: do the
  station's work in that folder, not in the folder you started in, and stay on its branch.
- **The run handed the work to another run.** Carry on with the run it names.
- **The run failed.** Report the reason shown. After the cause is fixed, \`asm retry\`.
- **The run is done.** Tell the user where the artifacts are and summarise the result.

## Useful commands

- \`asm status\` shows the current run; \`asm status --all\` lists runs; \`asm log\` shows its history.
- \`asm template list\` shows templates shared by the user's team; \`asm template use <ref>\` adds one to this project so it can be customised.
- \`asm skill status\` shows the shared skills this project uses and whether newer versions exist; \`asm skill sync\` installs the versions recorded in \`.assembly-line/skills.yaml\`.
- \`asm line test <line>\` checks a line against its fixtures without using any model; \`asm stats\` reports how past runs went.
- All commands act on the most recent run unless you pass a run id.
`;
}

const AGENTS_MD_BLOCK = `<!-- assembly-line:start -->
## Assembly line

This project uses \`asm\` to run work through gated lines. To run a line, read
\`.agents/skills/assembly-line/SKILL.md\` and follow it. Quick start: \`asm line list\`,
then \`asm run <line> "<request>" --host agents\`.
<!-- assembly-line:end -->
`;

export interface InstallResult {
  harness: string;
  written: string[];
  notes: string[];
}

export function installTargets(specs: Record<string, HarnessSpec>): Record<string, { label: string; skills_dir: string }> {
  const out: Record<string, { label: string; skills_dir: string }> = {};
  for (const [id, spec] of Object.entries(specs)) {
    if (spec.skills_dir) out[id] = { label: spec.label ?? id, skills_dir: spec.skills_dir };
  }
  return { ...out, ...FRONT_DOOR_ONLY };
}

/** Write the skill (and, where useful, an AGENTS.md pointer and MCP config) for one harness. */
export function installFrontDoor(
  projectDir: string,
  harness: string,
  specs: Record<string, HarnessSpec>,
  opts: { mcp?: boolean } = {},
): InstallResult {
  const targets = installTargets(specs);
  const target = targets[harness];
  if (!target) throw new UserError(`Unknown harness "${harness}". Choose one of: ${Object.keys(targets).join(', ')}`);
  const written: string[] = [];
  const notes: string[] = [];

  const skillFile = path.join(projectDir, target.skills_dir, 'assembly-line', 'SKILL.md');
  writeFile(skillFile, skillText(harness));
  written.push(skillFile);

  if (target.skills_dir === '.agents/skills') {
    const agentsMd = path.join(projectDir, 'AGENTS.md');
    const existing = exists(agentsMd) ? fs.readFileSync(agentsMd, 'utf8') : '';
    const re = /<!-- assembly-line:start -->[\s\S]*?<!-- assembly-line:end -->\n?/;
    const updated = re.test(existing)
      ? existing.replace(re, AGENTS_MD_BLOCK)
      : `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${existing ? '\n' : ''}${AGENTS_MD_BLOCK}`;
    writeFile(agentsMd, updated);
    written.push(agentsMd);
  }
  if (harness === 'antigravity') {
    notes.push('Antigravity has used both .agents/skills and .agent/skills; if the skill is not picked up, copy it to the other folder.');
  }

  if (opts.mcp) {
    const entry = { command: 'asm', args: ['mcp', '--project', projectDir] };
    const file =
      harness === 'claude-code' ? path.join(projectDir, '.mcp.json')
      : harness === 'cursor' ? path.join(projectDir, '.cursor', 'mcp.json')
      : undefined;
    if (file) {
      const doc = exists(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> }) : {};
      doc.mcpServers = { ...(doc.mcpServers ?? {}), 'assembly-line': entry };
      writeFile(file, JSON.stringify(doc, null, 2) + '\n');
      written.push(file);
    } else {
      notes.push(`Add this MCP server to ${target.label} by hand: ${JSON.stringify({ 'assembly-line': entry })}`);
    }
  }
  return { harness, written, notes };
}
