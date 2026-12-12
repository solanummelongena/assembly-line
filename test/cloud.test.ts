import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fill, repoUrl } from '../src/cloud.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { advance, startRun } from '../src/engine.js';
import { harnessSpecs, invokeHarness, isReady } from '../src/harness.js';
import { resolveLine } from '../src/line.js';
import { artifactPath, readEvents } from '../src/store.js';
import type { Config } from '../src/types.js';
import { fakeDeps, git, localLine, open, sandbox } from './helpers.js';

interface Job {
  id: string;
  polls: number;
  body: { prompt: { text: string }; source: { repository: string; ref: string }; target: { branchName: string }; model?: string };
}

/**
 * A stand-in for a hosted agent service. A job that may write clones the repository,
 * commits a file on the branch it was told to use and pushes it, as a real agent would.
 */
async function fakeCloud(opts: { reply?: (job: Job) => string; fail?: boolean } = {}) {
  const jobs: Job[] = [];
  const seen: { method: string; url: string; auth?: string }[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization });
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== 'Bearer test-key') return send(401, { error: 'bad key' });
      if (req.method === 'POST' && req.url === '/v0/agents') {
        const job: Job = { id: `bc_${jobs.length + 1}`, polls: 0, body: JSON.parse(raw) };
        jobs.push(job);
        if (/Commit your work/i.test(job.body.prompt.text)) {
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asm-agent-'));
          git(tmp, 'clone', '--quiet', '--branch', job.body.source.ref, job.body.source.repository, 'w');
          const w = path.join(tmp, 'w');
          git(w, 'checkout', '--quiet', '-b', job.body.target.branchName);
          fs.appendFileSync(path.join(w, 'agent.txt'), `work for ${job.id}\n`);
          git(w, 'add', '-A');
          git(w, 'commit', '--quiet', '-m', `agent ${job.id}`);
          git(w, 'push', '--quiet', 'origin', job.body.target.branchName);
        }
        return send(200, { id: job.id, status: 'CREATING', target: { branchName: job.body.target.branchName } });
      }
      const m = /^\/v0\/agents\/(bc_\d+)(\/conversation)?$/.exec(req.url ?? '');
      const job = m && jobs.find((j) => j.id === m[1]);
      if (!job) return send(404, { error: 'no such job' });
      if (m![2]) {
        return send(200, { messages: [{ type: 'user_message', text: 'the prompt' }, { type: 'assistant_message', text: opts.reply?.(job) ?? `notes from ${job.id}` }] });
      }
      job.polls += 1;
      const status = job.polls < 2 ? 'RUNNING' : opts.fail ? 'ERROR' : 'FINISHED';
      return send(200, { id: job.id, status, summary: 'could not start the machine', target: { branchName: job.body.target.branchName, url: `https://example.test/${job.id}` } });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, jobs, seen, close: () => server.close() };
}

function setup(cloudUrl: string) {
  const sb = sandbox();
  const remote = path.join(sb.root, 'remote.git');
  git(sb.root, 'init', '--quiet', '--bare', remote);
  git(sb.project, 'init', '--quiet');
  fs.writeFileSync(path.join(sb.project, '.gitignore'), '.assembly-line/runs/\n');
  localLine(sb, 'feature', `
stations:
  - { id: spec, role: planner, instructions: "Write the spec.", outputs: [spec.md] }
  - { id: build, workspace: write, instructions: "Build it.", inputs: [spec.md], outputs: [notes.md] }
  - { id: verify, run: "test -f agent.txt" }
  - { id: review, role: reviewer, verdict: true, instructions: "Judge it.", inputs: [spec.md, notes.md], outputs: [review.md], on_fail: { goto: build } }
`);
  git(sb.project, 'add', '-A');
  git(sb.project, 'commit', '--quiet', '-m', 'init');
  git(sb.project, 'remote', 'add', 'origin', remote);
  git(sb.project, 'push', '--quiet', '-u', 'origin', 'main');
  const cfg: Config = structuredClone(DEFAULT_CONFIG);
  cfg.harnesses.definitions = { 'cursor-cloud': { cloud: { base_url: cloudUrl, poll: { path: '/v0/agents/{id}', interval_seconds: 0.01 } } } as never };
  cfg.routing.roles.implementer = { harness: 'cursor-cloud', model: 'some-model' };
  cfg.routing.roles.reviewer = { harness: 'cursor-cloud' };
  process.env.CURSOR_API_KEY = 'test-key';
  // The planner is a local harness (scripted); the cloud stations use the real adapter.
  const fake = fakeDeps({ cfg, installed: ['claude-code', 'cursor-cloud'], script: { spec: 'The spec:\n```js\nok()\n```' } });
  const deps = { ...fake, invoke: (req: Parameters<typeof invokeHarness>[0]) => (req.spec.cloud ? invokeHarness(req) : fake.invoke(req)) };
  return { sb, remote, deps };
}

test('a cloud agent does a station: it gets the inputs in full, pushes a branch, and this checkout moves onto it', async () => {
  const cloud = await fakeCloud({ reply: (job) => (/judging work/.test(job.body.prompt.text) ? 'Looks right.\n\nVERDICT: APPROVE' : `built by ${job.id}`) });
  try {
    const { sb, deps } = setup(cloud.url);
    const run = startRun({ line: resolveLine('feature', open(sb).ctx), request: 'Add a thing', projectDir: sb.project, actor: 'tester' });
    await advance(run, deps);
    assert.equal(run.status, 'done', run.failure);

    const [build, review] = cloud.jobs;
    assert.equal(build!.body.source.ref, 'main');
    assert.match(build!.body.source.repository, /remote\.git$/);
    assert.equal(build!.body.model, 'some-model');
    assert.match(build!.body.target.branchName, new RegExp(`^asm/${run.id}-build-1$`));
    assert.match(build!.body.prompt.text, /### `spec\.md`\n\n````\nThe spec:\n```js\nok\(\)\n```\n````/, 'inputs are inlined, inside a fence longer than any they contain');
    assert.match(build!.body.prompt.text, /your own clone of the repository[\s\S]*Do not open a pull request/);
    assert.doesNotMatch(build!.body.prompt.text, new RegExp(sb.project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'no paths from this machine are handed to the agent');
    assert.equal(fs.readFileSync(artifactPath(run, 'notes.md'), 'utf8'), 'built by bc_1\n', 'the reply becomes the output even for a station that writes');

    assert.equal(git(sb.project, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), `asm/${run.id}-build-1`);
    assert.equal(fs.readFileSync(path.join(sb.project, 'agent.txt'), 'utf8'), 'work for bc_1\n', 'the shell check that followed saw the agent\'s work');
    assert.equal(review!.body.source.ref, `asm/${run.id}-build-1`, 'the next cloud station starts from the branch the first one pushed');
    assert.equal(review!.body.model, undefined, 'a field with nothing to fill it is left out of the request');
    assert.ok(cloud.seen.every((s) => s.auth === 'Bearer test-key'));
    assert.equal(run.stations.build!.target!.cloud, true);
    assert.ok(readEvents(sb.project, run.id).some((e) => e.type === 'harness.finished' && e.data!.harness === 'cursor-cloud' && e.data!.ok));
  } finally {
    cloud.close();
  }
});

test('a cloud agent is refused work it could not see, and its failures are reported in its own words', async () => {
  const cloud = await fakeCloud({ fail: true });
  try {
    const { sb, deps } = setup(cloud.url);
    const start = () => startRun({ line: resolveLine('feature', open(sb).ctx), request: 'Add a thing', projectDir: sb.project, actor: 'tester' });

    fs.writeFileSync(path.join(sb.project, 'local-only.txt'), 'not committed');
    const dirty = start();
    await advance(dirty, deps);
    assert.equal(dirty.status, 'failed');
    assert.match(dirty.failure!, /would not see the uncommitted changes in this project\. Commit and push them first/);
    assert.equal(cloud.jobs.length, 0);

    git(sb.project, 'add', '-A');
    git(sb.project, 'commit', '--quiet', '-m', 'local');
    const ahead = start();
    await advance(ahead, deps);
    assert.match(ahead.failure!, /has commits that are not pushed/);

    git(sb.project, 'push', '--quiet');
    const failing = start();
    await advance(failing, deps);
    assert.match(failing.failure!, /Cursor cloud agent job bc_1 ended as ERROR: could not start the machine/);

    delete process.env.CURSOR_API_KEY;
    assert.equal(isReady(harnessSpecs(deps.cfg)['cursor-cloud']), false, 'without its key a cloud harness counts as not installed');
  } finally {
    cloud.close();
  }
});

test('cloud adapters are data: placeholders are filled, and repository addresses are normalised', () => {
  assert.deepEqual(fill({ a: '{prompt}', b: { c: 'x-{ref}', d: '{model}' }, e: [1, '{model}'] }, { prompt: 'P', ref: 'main', model: undefined }), {
    a: 'P', b: { c: 'x-main' }, e: [1],
  });
  assert.deepEqual(repoUrl('git@github.com:acme/app.git'), { url: 'https://github.com/acme/app', slug: 'acme/app' });
  assert.deepEqual(repoUrl('https://token@github.com/acme/app.git'), { url: 'https://github.com/acme/app', slug: 'acme/app' });
  const cfg: Config = structuredClone(DEFAULT_CONFIG);
  cfg.harnesses.definitions = { mine: { cloud: { base_url: 'https://x.test' } } as never };
  assert.throws(() => harnessSpecs(cfg), /Cloud harness "mine" needs "cloud\.key_env"/);
});
