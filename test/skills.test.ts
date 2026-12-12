import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openProject, publishTemplate } from '../src/app.js';
import { initCatalog, listTemplates } from '../src/catalog.js';
import { advance, startRun } from '../src/engine.js';
import { resolveLine } from '../src/line.js';
import {
  addSkills, bumpVersion, checkSkill, commitCatalog, findSkill, listSkills, nextVersion, publishSkill, readPins, removeSkill,
  runSkills, skillStatus, syncSkills, updateSkills,
} from '../src/skills.js';
import { packetPath, readEvents } from '../src/store.js';
import { fakeDeps, git, localLine, open, sandbox, write, type Sandbox } from './helpers.js';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });

const SKILL = (name: string, body: string) => `---\nname: ${name}\ndescription: How this team writes replies. Use when drafting anything a customer reads.\n---\n\n# House style\n\n${body}\n`;

/** A team catalog in its own git repository, registered for everyone who shares this home. */
function teamCatalog(sb: Sandbox): string {
  const dir = path.join(sb.root, 'team-catalog');
  initCatalog(dir, 'team', 'Platform');
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'start');
  write(path.join(sb.home, 'config.yaml'), `catalogs:\n  - { name: team, source: ${JSON.stringify(dir)} }\n`);
  return dir;
}

function teammate(sb: Sandbox, name: string): string {
  const dir = path.join(sb.root, name);
  fs.mkdirSync(path.join(dir, '.assembly-line'), { recursive: true });
  return dir;
}

const team = (dir: string) => openProject(dir).loaded.catalogs.find((c) => c.name === 'team')!;

test('skills: a skill is published with a version, a teammate adds it, an improved version follows, and either version can be used', () => {
  const sb = sandbox();
  const cat = teamCatalog(sb);
  const mine = path.join(sb.project, '.claude', 'skills', 'house-style');
  write(path.join(mine, 'SKILL.md'), SKILL('house-style', 'Answer first.'));
  write(path.join(mine, 'examples', 'good.md'), 'Yes. It ships Tuesday.\n');

  const first = publishSkill(open(sb), 'house-style', team(sb.project), { note: 'First version.', commit: true });
  assert.equal(first.version, '1.0.0');
  assert.equal(first.committed?.tag, 'skill/house-style@1.0.0');
  assert.match(fs.readFileSync(path.join(cat, 'skills/house-style/SKILL.md'), 'utf8'), /metadata:\n  version: 1\.0\.0/);
  assert.match(fs.readFileSync(path.join(cat, 'skills/house-style/CHANGELOG.md'), 'utf8'), /## 1\.0\.0 \(\d{4}-\d\d-\d\d\)\n\nFirst version\./);
  assert.equal(git(cat, 'status', '--porcelain', 'skills').trim(), '', 'the published skill is committed');
  assert.equal(readPins(sb.project).skills!['house-style']!.version, '1.0.0');
  assert.deepEqual(skillStatus(open(sb)).map((s) => [s.name, s.state, s.latest]), [['house-style', 'ok', undefined]]);

  // A teammate, in another project, gets the same version in the harness they use.
  const theirs = teammate(sb, 'their-project');
  const added = addSkills(openProject(theirs), ['team/house-style'], { harnesses: ['cursor', 'codex'] });
  assert.deepEqual(added.map((a) => [a.name, a.version, a.dirs]), [['house-style', '1.0.0', ['.cursor/skills/house-style', '.agents/skills/house-style']]]);
  assert.equal(fs.readFileSync(path.join(theirs, '.cursor/skills/house-style/examples/good.md'), 'utf8'), 'Yes. It ships Tuesday.\n');
  assert.deepEqual(readPins(theirs).install_to, ['cursor', 'codex']);

  // The skill is improved here and published as the next version.
  fs.appendFileSync(path.join(mine, 'SKILL.md'), '\nNever open by repeating the question.\n');
  assert.deepEqual(skillStatus(open(sb)).map((s) => [s.state, s.where]), [['changed here', ['.claude/skills/house-style']]]);
  const second = publishSkill(open(sb), 'house-style', team(sb.project), { bump: 'minor', note: 'Stop repeating the question.\nSeen three times at review.', commit: true });
  assert.deepEqual([second.previous, second.version, second.committed?.tag], ['1.0.0', '1.1.0', 'skill/house-style@1.1.0']);
  assert.match(git(cat, 'log', '-1', '--format=%s'), /^skill house-style 1\.1\.0: Stop repeating the question\.$/m);
  const log = fs.readFileSync(path.join(cat, 'skills/house-style/CHANGELOG.md'), 'utf8');
  assert.ok(log.indexOf('## 1.1.0') < log.indexOf('## 1.0.0') && log.indexOf('## 1.0.0') > 0, 'newest entry first, older ones kept');
  assert.throws(() => publishSkill(open(sb), 'house-style', team(sb.project), { version: '1.0.5' }), /1\.0\.5 is not newer than the published 1\.1\.0/);

  // The teammate sees there is a newer version, and moves to it when they choose.
  assert.deepEqual(skillStatus(openProject(theirs)).map((s) => [s.version, s.state, s.latest?.version]), [['1.0.0', 'ok', '1.1.0']]);
  assert.deepEqual(updateSkills(openProject(theirs), []).map((a) => [a.previous, a.version, a.changed]), [['1.0.0', '1.1.0', true]]);
  assert.match(fs.readFileSync(path.join(theirs, '.agents/skills/house-style/SKILL.md'), 'utf8'), /Never open by repeating/);

  // Or stays on the older one, which is fetched from the catalog's history by its tag.
  const back = addSkills(openProject(theirs), ['team/house-style@1.0.0']);
  assert.deepEqual([back[0]!.version, back[0]!.at], ['1.0.0', 'skill/house-style@1.0.0']);
  assert.doesNotMatch(fs.readFileSync(path.join(theirs, '.cursor/skills/house-style/SKILL.md'), 'utf8'), /Never open by repeating/);
  assert.deepEqual(skillStatus(openProject(theirs)).map((s) => [s.state, s.at, s.latest?.version]), [['ok', 'skill/house-style@1.0.0', '1.1.0']]);

  // Someone who pulls the project gets exactly the recorded version, even though the catalog moved on.
  fs.rmSync(path.join(theirs, '.cursor'), { recursive: true });
  fs.rmSync(path.join(theirs, '.agents'), { recursive: true });
  assert.deepEqual(skillStatus(openProject(theirs)).map((s) => s.state), ['missing']);
  const synced = syncSkills(openProject(theirs));
  assert.deepEqual([synced.installed, synced.problems], [['.cursor/skills/house-style', '.agents/skills/house-style'], []]);
  assert.deepEqual(skillStatus(openProject(theirs)).map((s) => s.state), ['ok']);
  assert.throws(() => addSkills(openProject(theirs), ['team/house-style@9.9.9']), /no tag, branch or commit named "skill\/house-style@9\.9\.9"/);

  assert.deepEqual(removeSkill(openProject(theirs), 'house-style'), ['.cursor/skills/house-style', '.agents/skills/house-style']);
  assert.deepEqual(readPins(theirs).skills, {});
});

test('skills: local edits are never overwritten silently, and a malformed skill is not published', () => {
  const sb = sandbox();
  teamCatalog(sb);
  const mine = path.join(sb.project, '.agents', 'skills', 'house-style');
  write(path.join(mine, 'SKILL.md'), SKILL('house-style', 'Answer first.'));
  publishSkill(open(sb), 'house-style', team(sb.project), { from: '.agents/skills/house-style' });

  fs.appendFileSync(path.join(mine, 'SKILL.md'), '\nMy local note.\n');
  assert.throws(() => updateSkills(open(sb), ['house-style']), /has changes that are not in any catalog[\s\S]*asm skill publish house-style/);
  assert.deepEqual(syncSkills(open(sb)).kept, ['.agents/skills/house-style']);
  assert.match(fs.readFileSync(path.join(mine, 'SKILL.md'), 'utf8'), /My local note/);
  assert.deepEqual(syncSkills(open(sb), { force: true }).installed, ['.agents/skills/house-style']);
  assert.doesNotMatch(fs.readFileSync(path.join(mine, 'SKILL.md'), 'utf8'), /My local note/);

  const bad = path.join(sb.project, '.agents', 'skills', 'Loud_Name');
  write(path.join(bad, 'SKILL.md'), '---\nname: other\n---\n\nSee [the guide](guide.md).\n');
  const res = checkSkill(bad);
  assert.deepEqual(res.problems.map((p) => p.split(/[:;]| is | must /)[0]).sort(), ['SKILL.md links to "guide.md", which', 'description', 'name']);
  write(path.join(sb.project, '.agents', 'skills', 'empty', 'SKILL.md'), '---\nname: empty\ndescription: Nothing.\n---\n');
  assert.throws(() => publishSkill(open(sb), 'empty', team(sb.project)), /Not published: "empty" has problems[\s\S]*no instructions/);
  assert.deepEqual(checkSkill(mine), { problems: [], warnings: [] });

  assert.equal(bumpVersion(undefined, 'patch'), '1.0.0');
  assert.deepEqual(['patch', 'minor', 'major'].map((k) => bumpVersion('1.2.3', k)), ['1.2.4', '1.3.0', '2.0.0']);
  assert.throws(() => nextVersion('1.0.0', { version: '2.0.0', bump: 'minor' }), /not both/);
  assert.throws(() => bumpVersion('2024-spring', 'patch'), /Give --release/);
});

test('skills: a station can be handed a skill, and the run records which version it was given', async () => {
  const sb = sandbox();
  teamCatalog(sb);
  write(path.join(sb.project, '.claude', 'skills', 'house-style', 'SKILL.md'), SKILL('house-style', 'Answer first. No greeting.'));
  publishSkill(open(sb), 'house-style', team(sb.project), { version: '2.3.0' });
  localLine(sb, 'reply', `
name: reply
stations:
  - { id: draft, kind: agent, instructions: Draft the reply., outputs: [reply.md], skills: [house-style, pstack/unslop] }
`);
  const p = open(sb);
  const line = resolveLine('reply', p.ctx);
  const skills = runSkills(p, line)!;
  assert.deepEqual(Object.entries(skills).map(([k, s]) => [k, s.ref, s.version]), [['house-style', 'team/house-style', '2.3.0'], ['pstack/unslop', 'pstack/unslop', '0.15.51']]);

  const deps = fakeDeps({ script: { draft: 'Yes. Tuesday.' } });
  const run = await advance(startRun({ line, skills, request: 'Reply to the delivery question', projectDir: sb.project, actor: 't' }), deps);
  assert.equal(run.status, 'done');
  const packet = fs.readFileSync(packetPath(run, 'draft'), 'utf8');
  assert.match(packet, /## Skills to follow\n[\s\S]*### house-style \(version 2\.3\.0\)\n\n# House style\n\nAnswer first\. No greeting\./);
  assert.match(packet, /### pstack\/unslop \(version 0\.15\.51\)\n\n# Unslop/);
  assert.doesNotMatch(packet, /description: How this team/, 'the header block is not part of the instructions');
  const started = readEvents(run.projectDir, run.id).find((e) => e.type === 'run.started')!;
  assert.match(String((started.data!.skills as Record<string, string>)['house-style']), /^team\/house-style@2\.3\.0 \([0-9a-f]{12}\)$/);

  localLine(sb, 'broken', 'name: broken\nstations:\n  - { id: a, kind: agent, instructions: x, skills: [no-such-skill] }\n');
  assert.throws(() => runSkills(open(sb), resolveLine('broken', open(sb).ctx)), /uses the skill "no-such-skill", which this project does not have/);
  localLine(sb, 'wrong', 'name: wrong\nstations:\n  - { id: a, run: "true", skills: [house-style] }\n');
  assert.throws(() => resolveLine('wrong', open(sb).ctx), /only agent stations can use skills/);
});

test('skills: the bundled pstack and team kit skills are listed with their MIT license, can be added, and cannot be published over', () => {
  const sb = sandbox();
  const p = open(sb);
  const pstack = p.loaded.catalogs.find((c) => c.name === 'pstack')!;
  const kit = p.loaded.catalogs.find((c) => c.name === 'cursor-team-kit')!;
  assert.equal(pstack.scope, 'builtin');
  const skills = listSkills(pstack);
  assert.equal(skills.length, 60);
  assert.ok(skills.every((s) => s.license === 'MIT' && s.version === '0.15.51'));
  assert.match(fs.readFileSync(path.join(pstack.dir, 'LICENSE'), 'utf8'), /^MIT License\n\nCopyright \(c\) 2026 Lauren Tan/);
  assert.match(fs.readFileSync(path.join(kit.dir, 'LICENSE'), 'utf8'), /^MIT License\n\nCopyright \(c\) 2026 Cursor/);
  assert.ok(listSkills(kit).some((s) => s.name === 'deslop'));
  assert.equal(findSkill(p.loaded.catalogs, 'pstack/in-your-own-words').description?.startsWith('Restate in your own words'), true);

  const added = addSkills(p, ['pstack/in-your-own-words', 'cursor-team-kit/deslop'], { harnesses: ['claude-code'] });
  assert.deepEqual(added.map((a) => a.dirs), [['.claude/skills/in-your-own-words'], ['.claude/skills/deslop']]);
  assert.match(fs.readFileSync(path.join(sb.project, '.claude/skills/in-your-own-words/LICENSE'), 'utf8'), /Copyright \(c\) 2026 Lauren Tan/, 'a copied skill carries its license');
  assert.match(fs.readFileSync(path.join(sb.project, '.claude/skills/deslop/LICENSE'), 'utf8'), /Copyright \(c\) 2026 Cursor/);
  assert.deepEqual(skillStatus(open(sb)).map((x) => [x.state, x.latest]), [['ok', undefined], ['ok', undefined]]);
  assert.equal(addSkills(open(sb), ['pstack/*']).length, 60);
  assert.throws(() => publishSkill(open(sb), 'deslop', kit), /ships with assembly-line and is read-only/);
  assert.throws(() => addSkills(open(sb), ['pstack/nope']), /has no skill named "nope"/);
});

test('templates: publishing with a commit bumps the version and tags it in the catalog repository', () => {
  const sb = sandbox();
  const cat = teamCatalog(sb);
  localLine(sb, 'reply', 'name: reply\nversion: "0.1.0"\nstations:\n  - { id: draft, kind: agent, instructions: Draft it., outputs: [reply.md] }\n');
  const publish = (bump?: string) => {
    const p = open(sb);
    const c = team(sb.project);
    const version = nextVersion(listTemplates(c).find((t) => t.name === 'reply')?.version, { bump });
    publishTemplate(p, 'reply', c, { version });
    return commitCatalog(c, [path.join('templates', 'reply')], `template reply ${version}`, `template/reply@${version}`);
  };
  assert.equal(publish().tag, 'template/reply@1.0.0');
  fs.appendFileSync(path.join(sb.project, '.assembly-line/lines/reply.yaml'), '  - { id: check, run: "true" }\n');
  assert.equal(publish('minor').tag, 'template/reply@1.1.0');
  assert.equal(listTemplates(team(sb.project)).find((t) => t.name === 'reply')!.version, '1.1.0');
  assert.deepEqual(git(cat, 'tag', '--list', 'template/*').trim().split('\n'), ['template/reply@1.0.0', 'template/reply@1.1.0']);
  assert.throws(() => commitCatalog(team(sb.project), [path.join('templates', 'reply')], 'again', 'template/reply@1.1.1'), /Nothing changed in the catalog/);
});
