import path from 'node:path';
import type { CatalogEntry, Config } from './types.js';
import { type Catalog, type Scope, builtinCatalogs, checkName, openCatalog } from './catalog.js';
import { UserError, deepMerge, exists, getPath, homeDir, isObject, leafPaths, readYaml, writeYaml } from './util.js';

export const DEFAULT_CONFIG: Config = {
  autonomy: 'gated',
  routing: {
    default: { harness: 'auto' },
    roles: {
      planner: { tier: 'strong' },
      implementer: { tier: 'standard' },
      reviewer: { tier: 'strong' },
      researcher: { tier: 'standard' },
      writer: { tier: 'standard' },
      mechanical: { tier: 'fast' },
    },
    independence: 'fresh-context',
  },
  harnesses: {
    prefer: ['claude-code', 'codex', 'cursor', 'gemini', 'pi', 'opencode'],
    definitions: {},
  },
  limits: {
    max_attempts: 3,
    station_timeout_minutes: 30,
    rate_limit_retries: 0,
    rate_limit_wait_minutes: 5,
  },
  pricing: {},
  hooks: {},
  catalogs: [],
};

export interface Layer {
  name: string;
  file?: string;
}

export interface Override {
  path: string;
  /** The catalog whose policy enforces the value. */
  lockedBy: string;
  /** The layer that tried to set something else. */
  attemptedBy: string;
}

export interface LoadedConfig {
  config: Config;
  catalogs: Catalog[];
  /** Lowest priority first. */
  layers: Layer[];
  /** Setting path -> catalog that enforces it. */
  locked: Record<string, string>;
  overridden: Override[];
  projectDir: string;
}

export function userConfigFile(): string {
  return path.join(homeDir(), 'config.yaml');
}

export function repoConfigFile(projectDir: string): string {
  return path.join(projectDir, '.assembly-line', 'config.yaml');
}

function readConfigFile(file: string): Partial<Config> {
  if (!exists(file)) return {};
  const data = readYaml<unknown>(file);
  if (data == null) return {};
  if (!isObject(data)) throw new UserError(`${file} must hold a mapping of settings`);
  return data as Partial<Config>;
}

function entriesOf(raw: Partial<Config>, file: string): CatalogEntry[] {
  const list = raw.catalogs ?? [];
  if (!Array.isArray(list)) throw new UserError(`${file}: "catalogs" must be a list`);
  for (const e of list) {
    if (!isObject(e) || typeof e.name !== 'string' || typeof e.source !== 'string') {
      throw new UserError(`${file}: each catalog needs a name and a source`);
    }
    checkName('Catalog', e.name);
  }
  return list;
}

/**
 * Settings are layered, lowest priority first:
 *   built-in defaults < each catalog's policy `defaults` < repo config < user config
 * and then each catalog's policy `enforce` is applied on top of everything.
 */
export function loadConfig(projectDir: string): LoadedConfig {
  const userFile = userConfigFile();
  const repoFile = repoConfigFile(projectDir);
  const userRaw = readConfigFile(userFile);
  const repoRaw = readConfigFile(repoFile);

  // Catalogs pinned by the repo win over a same-named one registered by the user.
  const catalogs: Catalog[] = builtinCatalogs();
  const seen = new Set<string>(catalogs.map((c) => c.name));
  const add = (entries: CatalogEntry[], scope: Scope) => {
    for (const entry of entries) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      catalogs.push(openCatalog(entry, scope, projectDir));
    }
  };
  add(entriesOf(repoRaw, repoFile), 'repo');
  add(entriesOf(userRaw, userFile), 'user');

  const policies = catalogs
    .filter((c) => c.available && exists(path.join(c.dir, 'policy.yaml')))
    .map((c) => {
      const p = readYaml<{ defaults?: unknown; enforce?: unknown }>(path.join(c.dir, 'policy.yaml')) ?? {};
      return { catalog: c, defaults: stripCatalogs(p.defaults), enforce: stripCatalogs(p.enforce) };
    });

  const layers: Layer[] = [{ name: 'built-in defaults' }];
  let config: Config = structuredClone(DEFAULT_CONFIG);
  for (const p of policies) {
    if (Object.keys(p.defaults).length === 0) continue;
    config = deepMerge(config, p.defaults);
    layers.push({ name: `catalog ${p.catalog.name} (defaults)`, file: path.join(p.catalog.dir, 'policy.yaml') });
  }
  const { catalogs: _r, ...repoSettings } = repoRaw;
  const { catalogs: _u, ...userSettings } = userRaw;
  if (exists(repoFile)) {
    config = deepMerge(config, repoSettings);
    layers.push({ name: 'repo config', file: repoFile });
  }
  if (exists(userFile)) {
    config = deepMerge(config, userSettings);
    layers.push({ name: 'user config', file: userFile });
  }

  const locked: Record<string, string> = {};
  const overridden: Override[] = [];
  for (const p of policies) {
    const leaves = leafPaths(p.enforce);
    if (Object.keys(leaves).length === 0) continue;
    for (const [leaf, enforced] of Object.entries(leaves)) {
      locked[leaf] = p.catalog.name;
      for (const [who, raw] of [
        ['repo config', repoSettings],
        ['user config', userSettings],
      ] as const) {
        const attempted = getPath(raw, leaf);
        if (attempted !== undefined && JSON.stringify(attempted) !== JSON.stringify(enforced)) {
          overridden.push({ path: leaf, lockedBy: p.catalog.name, attemptedBy: who });
        }
      }
    }
    config = deepMerge(config, p.enforce);
    layers.push({ name: `catalog ${p.catalog.name} (enforced)`, file: path.join(p.catalog.dir, 'policy.yaml') });
  }

  config.catalogs = catalogs.filter((c) => c.scope !== 'builtin').map((c) => ({ name: c.name, source: c.source, ref: c.ref }));
  return { config, catalogs, layers, locked, overridden, projectDir };
}

function stripCatalogs(v: unknown): Record<string, unknown> {
  if (!isObject(v)) return {};
  const { catalogs: _drop, ...rest } = v;
  return rest;
}

/** Add, replace or remove a catalog entry in the user or repo config file. */
export function editCatalogEntries(
  scope: 'user' | 'repo',
  projectDir: string,
  edit: (entries: CatalogEntry[]) => CatalogEntry[],
): string {
  const file = scope === 'repo' ? repoConfigFile(projectDir) : userConfigFile();
  const raw = readConfigFile(file) as Record<string, unknown>;
  raw.catalogs = edit(entriesOf(raw as Partial<Config>, file));
  writeYaml(file, raw);
  return file;
}
