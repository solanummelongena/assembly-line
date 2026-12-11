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
 * Decide who does an agent station: which harness and model, or the host session.
 * Stations name a role; config maps roles to harnesses, so a line never names a model.
 */
export function resolveTarget(station: Station, ctx: RouteContext): Target {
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
    notes,
  });
  const usable = (id: string): boolean => {
    if (!specs[id]) throw new UserError(`Routing for role "${role}" names an unknown harness "${id}"`);
    if (!isAllowed(cfg, id)) {
      notes.push(`${id} is not on the allowed list`);
      return false;
    }
    if (!ctx.installed(id)) {
      notes.push(`${id} is not installed`);
      return false;
    }
    return true;
  };
  const make = (id: string, r: Route): Target => {
    const model = r.model ?? modelForTier(specs[id], r.tier ?? route.tier);
    return { harness: id, model, family: familyOf(specs[id], model), notes };
  };

  let target: Target | undefined;
  for (const candidate of [route, ...(route.fallback ?? [])]) {
    const h = candidate.harness ?? 'auto';
    if (h === 'host') target = hostTarget();
    else if (h === 'mock') target = { harness: 'mock', model: candidate.model, family: familyOf(undefined, candidate.model), notes };
    else if (h === 'auto') {
      if (ctx.host) target = hostTarget();
      else {
        const first = cfg.harnesses.prefer.find((id) => specs[id] && isAllowed(cfg, id) && ctx.installed(id));
        if (first) target = make(first, candidate);
      }
    } else if (usable(h)) target = make(h, candidate);
    if (target) break;
  }
  if (!target) {
    notes.push('no usable harness found, so the station waits for whoever is driving the run');
    target = hostTarget();
  }

  if (station.independent && ctx.builder) applyIndependence(station, ctx, route, target, make);
  return target;
}

function applyIndependence(
  station: Station,
  ctx: RouteContext,
  route: Route,
  target: Target,
  make: (id: string, r: Route) => Target,
): void {
  const { cfg, specs } = ctx;
  const builder = ctx.builder!;
  const sameSession = target.harness === 'host' && builder.harness === 'host';
  const differs = (family: string | undefined) => !!family && !!builder.family && family !== builder.family;

  if (differs(target.family)) {
    target.independence = 'cross-family';
    return;
  }
  const policy = cfg.routing.independence;
  if (policy !== 'fresh-context') {
    for (const id of cfg.harnesses.prefer) {
      if (!specs[id] || !isAllowed(cfg, id) || !ctx.installed(id)) continue;
      const alt = make(id, { tier: route.tier });
      if (differs(alt.family)) {
        target.harness = alt.harness;
        target.model = alt.model;
        target.family = alt.family;
        target.independence = 'cross-family';
        target.notes.push(`sent to ${id} so the reviewer is from a different model family than the builder (${builder.family})`);
        return;
      }
    }
    if (policy === 'require-cross-family') {
      throw new UserError(
        `Station "${station.id}" must be judged by a different model family than the builder` +
          ` (${builder.family ?? 'unknown'}), but no allowed, installed harness provides one.`,
      );
    }
    target.notes.push('no harness from a different model family is available; using a fresh context instead');
  }
  target.independence = sameSession ? 'same-session' : 'fresh-context';
}
