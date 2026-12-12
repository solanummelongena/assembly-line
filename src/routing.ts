import type { Config, HarnessSpec, Route, Station, Target } from './types.js';
import { familyOf, isAllowed, modelForTier } from './harness.js';
import { UserError } from './util.js';

export interface RouteContext {
  cfg: Config;
  specs: Record<string, HarnessSpec>;
  installed: (harness: string) => boolean;
  /** True when an agent session is driving the run and can do stations itself. */
  host: boolean;
  /** Which harness that session is, when known (used to tell its model family). */
  hostHarness?: string;
  /** How many times this station has already been started in this run. */
  priorAttempts: number;
  /** Who did the work an independent station is about to judge. */
  builder?: Target;
}

/**
 * Decide who may do an agent station, best choice first. The rest of the list is what
 * the engine fails over to when a harness errors or hits a rate limit.
 * Stations name a role; config maps roles to harnesses, so a line never names a model.
 */
export function resolveTargets(station: Station, ctx: RouteContext): Target[] {
  const { cfg, specs } = ctx;
  const role = station.role ?? 'implementer';
  const notes: string[] = [];
  let route: Route = { ...cfg.routing.default, ...(cfg.routing.roles[role] ?? {}) };
  if (route.escalate && ctx.priorAttempts >= (route.escalate_after ?? 1)) {
    notes.push(`escalated after ${ctx.priorAttempts} attempt(s)`);
    route = { ...route, ...route.escalate, escalate: undefined };
  }

  const hostTarget = (): Target => ({
    harness: 'host',
    family: ctx.hostHarness ? specs[ctx.hostHarness]?.family : undefined,
    notes: [],
  });
  const available = (id: string) => !!specs[id] && isAllowed(cfg, id) && ctx.installed(id);
  const make = (id: string, r: Route): Target => {
    const model = r.model ?? modelForTier(specs[id], r.tier ?? route.tier);
    return { harness: id, model, family: familyOf(specs[id], model), notes: [], ...(specs[id]?.cloud ? { cloud: true } : {}) };
  };

  const list: Target[] = [];
  const add = (t: Target) => {
    if (!list.some((x) => x.harness === t.harness && x.model === t.model)) list.push(t);
  };
  for (const candidate of [route, ...(route.fallback ?? [])]) {
    const h = candidate.harness ?? 'auto';
    if (h === 'host') add(hostTarget());
    else if (h === 'mock') add({ harness: 'mock', model: candidate.model, family: familyOf(undefined, candidate.model), notes: [] });
    else if (h === 'auto') {
      if (ctx.host) add(hostTarget());
      else for (const id of cfg.harnesses.prefer) if (available(id)) add(make(id, candidate));
    } else {
      if (!specs[h]) throw new UserError(`Routing for role "${role}" names an unknown harness "${h}"`);
      if (!isAllowed(cfg, h)) notes.push(`${h} is not on the allowed list`);
      else if (!ctx.installed(h)) notes.push(`${h} is not installed`);
      else add(make(h, candidate));
    }
  }
  if (list.length === 0) {
    notes.push('no usable harness found, so the station waits for whoever is driving the run');
    list.push(hostTarget());
  }

  const ordered = station.independent && ctx.builder ? withIndependence(station, ctx, route, list, notes, make, available) : list;
  ordered[0]!.notes.unshift(...notes);
  return ordered;
}

/** The first choice only. */
export function resolveTarget(station: Station, ctx: RouteContext): Target {
  return resolveTargets(station, ctx)[0]!;
}

/** Order, extend or filter the candidates so the judge is independent of the builder. */
function withIndependence(
  station: Station,
  ctx: RouteContext,
  route: Route,
  list: Target[],
  notes: string[],
  make: (id: string, r: Route) => Target,
  available: (id: string) => boolean,
): Target[] {
  const builder = ctx.builder!;
  const differs = (t: Target) => !!t.family && !!builder.family && t.family !== builder.family;
  for (const t of list) {
    t.independence = differs(t) ? 'cross-family' : t.harness === 'host' && builder.harness === 'host' ? 'same-session' : 'fresh-context';
  }
  const policy = ctx.cfg.routing.independence;
  if (policy === 'fresh-context') return list;

  const cross = list.filter(differs);
  const hadCross = differs(list[0]!);
  for (const id of ctx.cfg.harnesses.prefer) {
    if (!available(id)) continue;
    const alt = make(id, { tier: route.tier });
    if (differs(alt) && !cross.some((x) => x.harness === alt.harness && x.model === alt.model)) {
      alt.independence = 'cross-family';
      cross.push(alt);
    }
  }
  if (cross.length === 0) {
    if (policy === 'require-cross-family') {
      throw new UserError(
        `Station "${station.id}" must be judged by a different model family than the builder` +
          ` (${builder.family ?? 'unknown'}), but no allowed, installed harness provides one.`,
      );
    }
    notes.push('no harness from a different model family is available; using a fresh context instead');
    return list;
  }
  if (!hadCross) {
    notes.push(`sent to ${cross[0]!.harness} so the reviewer is from a different model family than the builder (${builder.family})`);
  }
  return policy === 'require-cross-family' ? cross : [...cross, ...list.filter((t) => !differs(t))];
}
