import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { publishTemplate, useTemplate, listRunnable } from '../src/app.js';
import { initCatalog, listTemplates, updateCatalog } from '../src/catalog.js';
import { editCatalogEntries, loadConfig } from '../src/config.js';
import { instantiate, resolveLine } from '../src/line.js';
import { git, localLine, open, sandbox, write, type Sandbox } from './helpers.js';

/** An org catalog in a folder, registered for the sandbox user. */
function orgCatalog(sb: Sandbox, name: string): string {
  const dir = path.join(sb.root, `catalog-${name}`);
  initCatalog(dir, name, `${name} org`);
  editCatalogEntries('user', sb.project, (l) => [...l, { name, source: dir }]);
  return dir;
}

test('an org shares a customised template, and a teammate customises it further', () => {
  // The payments org starts from the built-in template and adds a mandatory security check.
  const author = sandbox();
  const catalogDir = orgCatalog(author, 'payments');
  const file = useTemplate(open(author), 'starter/software-feature', { as: 'pay-feature', values: { test_command: 'make test' } });
  assert.match(fs.readFileSync(file, 'utf8'), /extends: starter\/software-feature[\s\S]*test_command: "make test"/);
  localLine(author, 'pay-feature', `
description: Payments feature line with a mandatory security check.
audience: [engineering, payments]
extends: starter/software-feature
with: { test_command: "make test" }
patch:
  - insert:
      after: verify
      station:
        id: security
        role: reviewer
        verdict: true
        independent: true
        locked: true
        inputs: [spec.md, build-notes.md]
        outputs: [security.md]
        on_fail: { goto: build }
        instructions: Check the change for card data and secrets handling.
`);
  const published = publishTemplate(open(author), 'pay-feature', open(author).loaded.catalogs.find((c) => c.name === 'payments')!, { version: '1.0.0' });
  assert.equal(published.ref, 'payments/pay-feature');
  assert.equal(published.dir, path.join(catalogDir, 'templates', 'pay-feature'));

  // A teammate in another project adds the same catalog and sees the template.
  const mate = sandbox();
  editCatalogEntries('user', mate.project, (l) => [...l, { name: 'payments', source: catalogDir }]);
  const p = open(mate);
  const info = listTemplates(p.loaded.catalogs.find((c) => c.name === 'payments')!);
  assert.deepEqual(info.map((t) => [t.ref, t.version, t.extends, t.owner]), [['payments/pay-feature', '1.0.0', 'starter/software-feature', 'payments org']]);
  const line = resolveLine('payments/pay-feature', p.ctx);
  assert.deepEqual(line.lineage, ['starter/software-feature']);
  assert.equal(instantiate(line).stations.find((s) => s.id === 'verify')!.run, 'make test');

  // They link it, change what they may, and are stopped from removing the locked check.
  useTemplate(p, 'payments/pay-feature', { as: 'checkout' });
  localLine(mate, 'checkout', 'extends: payments/pay-feature\nwith: { test_command: "make test-checkout" }\npatch:\n  - remove: deliver\n');
  const mine = resolveLine('checkout', p.ctx);
  assert.deepEqual(mine.stations.map((s) => s.id), ['spec', 'plan', 'build', 'verify', 'security', 'review.check']);
  assert.deepEqual(mine.lineage, ['payments/pay-feature', 'starter/software-feature']);
  assert.equal(instantiate(mine).stations[3]!.run, 'make test-checkout');
  localLine(mate, 'checkout', 'extends: payments/pay-feature\npatch:\n  - remove: security\n');
  assert.throws(() => resolveLine('checkout', p.ctx), /Station "security" is locked by payments\/pay-feature and cannot be removed/);

  // When the org updates the template, linked lines pick the change up; forks do not.
  localLine(mate, 'checkout', 'extends: payments/pay-feature\n');
  useTemplate(p, 'payments/pay-feature', { as: 'frozen', fork: true });
  const tpl = path.join(catalogDir, 'templates', 'pay-feature', 'line.yaml');
  fs.writeFileSync(tpl, fs.readFileSync(tpl, 'utf8').replace('make test', 'make test-all'));
  assert.equal(instantiate(resolveLine('checkout', p.ctx)).stations[3]!.run, 'make test-all');
  const frozen = resolveLine('frozen', p.ctx);
  assert.equal(instantiate(frozen).stations[3]!.run, 'make test');
  assert.deepEqual(frozen.lineage, []);
  assert.match(fs.readFileSync(path.join(mate.project, '.assembly-line/lines/frozen.yaml'), 'utf8'), /forked_from: payments\/pay-feature@1\.0\.0/);
  assert.match(frozen.stations[0]!.instructions!, /Acceptance criteria/, 'a fork carries the prompts inline');

  const runnable = listRunnable(p).map((l) => l.ref);
  assert.ok(runnable.includes('checkout') && runnable.includes('frozen') && runnable.includes('payments/pay-feature') && runnable.includes('starter/product-brief'));
});

test('publishing refuses a template that would not load for others, and keeps the old one', () => {
  const sb = sandbox();
  orgCatalog(sb, 'ops');
  const cat = () => open(sb).loaded.catalogs.find((c) => c.name === 'ops')!;
  localLine(sb, 'base', 'stations:\n  - { id: a, instructions: "v1", outputs: [a.md] }\n');
  publishTemplate(open(sb), 'base', cat(), {});
  localLine(sb, 'child', 'extends: local:base\n');
  assert.throws(() => publishTemplate(open(sb), 'child', cat(), { as: 'base' }), /Not published[\s\S]*--flatten/);
  assert.equal(resolveLine('ops/base', open(sb).ctx).stations[0]!.instructions, 'v1');
  // --flatten publishes a self-contained copy instead.
  const res = publishTemplate(open(sb), 'child', cat(), { flatten: true, version: '2.0.0' });
  const flat = resolveLine(res.ref, open(sb).ctx);
  assert.deepEqual([flat.version, flat.lineage.length, flat.stations[0]!.instructions], ['2.0.0', 0, 'v1']);
  assert.throws(() => publishTemplate(open(sb), 'base', open(sb).loaded.catalogs[0]!, {}), /read-only/);
  assert.throws(() => useTemplate(open(sb), 'starter/product-brief', { as: 'base' }), /already has a line named "base"/);
});

test('a catalog can live in a git repo: it is cloned on first use and updated on request', () => {
  const sb = sandbox();
  const origin = path.join(sb.root, 'origin');
  initCatalog(origin, 'platform', 'Platform');
  write(path.join(origin, 'templates/hello/line.yaml'), 'version: "1"\nstations:\n  - { id: a, instructions: "hello v1", outputs: [a.md] }\n');
  git(origin, 'init', '-q');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'v1');

  write(path.join(sb.project, '.assembly-line/config.yaml'), `catalogs:\n  - name: platform\n    source: file://${origin}\n`);
  const p = open(sb);
  const cat = p.loaded.catalogs.find((c) => c.name === 'platform')!;
  assert.deepEqual([cat.available, cat.git, cat.scope], [true, true, 'repo']);
  assert.equal(cat.dir, path.join(sb.home, 'catalogs', 'platform'));
  assert.equal(resolveLine('platform/hello', p.ctx).stations[0]!.instructions, 'hello v1');

  write(path.join(origin, 'templates/hello/line.yaml'), 'version: "2"\nstations:\n  - { id: a, instructions: "hello v2", outputs: [a.md] }\n');
  git(origin, 'commit', '-q', '-am', 'v2');
  assert.equal(resolveLine('platform/hello', p.ctx).version, '1', 'nothing changes until the catalog is updated');
  updateCatalog(cat);
  assert.equal(resolveLine('platform/hello', p.ctx).version, '2');
});

test('a catalog that cannot be opened is reported, not fatal', () => {
  const sb = sandbox();
  write(path.join(sb.project, '.assembly-line/config.yaml'), 'catalogs:\n  - { name: gone, source: ./no-such-folder }\n');
  const p = open(sb);
  const gone = p.loaded.catalogs.find((c) => c.name === 'gone')!;
  assert.equal(gone.available, false);
  assert.match(gone.problem!, /folder not found/);
  assert.equal(resolveLine('starter/support-reply', p.ctx).name, 'support-reply');
  assert.throws(() => resolveLine('gone/x', p.ctx), /Catalog "gone" is not available/);
});

test('settings layer: defaults, catalog policy, repo, user; enforced policy wins over all', () => {
  const sb = sandbox();
  const dir = orgCatalog(sb, 'company');
  write(path.join(dir, 'policy.yaml'), `
defaults:
  autonomy: auto
  limits: { max_attempts: 5, station_timeout_minutes: 10 }
  routing: { roles: { reviewer: { harness: codex } } }
enforce:
  routing: { independence: require-cross-family }
  harnesses: { allow: [claude-code, codex] }
`);
  write(path.join(sb.project, '.assembly-line/config.yaml'), 'limits: { max_attempts: 4 }\nrouting: { independence: fresh-context }\n');
  fs.appendFileSync(path.join(sb.home, 'config.yaml'), 'autonomy: gated\nharnesses: { allow: [pi] }\n');

  const { config, layers, locked, overridden } = loadConfig(sb.project);
  assert.equal(config.autonomy, 'gated', 'user beats catalog default');
  assert.equal(config.limits.max_attempts, 4, 'repo beats catalog default');
  assert.equal(config.limits.station_timeout_minutes, 10, 'catalog default beats built-in');
  assert.deepEqual(config.routing.roles.reviewer, { tier: 'strong', harness: 'codex' }, 'layers merge key by key');
  assert.equal(config.routing.independence, 'require-cross-family', 'enforced value beats repo');
  assert.deepEqual(config.harnesses.allow, ['claude-code', 'codex'], 'enforced value beats user');
  assert.deepEqual(locked, { 'routing.independence': 'company', 'harnesses.allow': 'company' });
  assert.deepEqual(overridden.map((o) => `${o.attemptedBy}: ${o.path}`).sort(), ['repo config: routing.independence', 'user config: harnesses.allow']);
  assert.deepEqual(layers.map((l) => l.name), ['built-in defaults', 'catalog company (defaults)', 'repo config', 'user config', 'catalog company (enforced)']);
});
