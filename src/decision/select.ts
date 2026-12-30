/**
 * The one place a decision is drawn.
 *
 * A base distribution comes from a model or from Squire's own estimates. Each
 * influence that code owns shifts an option's log odds once, the shifts are
 * capped, and Law to Chaos sets the temperature of the final draw. Every number
 * that went in is kept on the record, so the same draw can be repeated later
 * with one influence taken out.
 */

import { chaosTemperature, LAWFUL_TEMPERATURE } from "../brain/chaos.js";

/** Who applied an influence. The other side only reports it, so nothing is counted twice. */
export type Owner = "code" | "model";

export type InfluenceKind = "trait" | "memory" | "feeling" | "order" | "goal";

export interface Influence {
  readonly name: string;
  readonly kind: InfluenceKind;
  readonly owner: Owner;
  /** The change in log odds per candidate id, before the temperature. */
  readonly shifts: Readonly<Record<string, number>>;
}

export type SelectionSource = "model" | "rules";

export interface Selection {
  readonly source: SelectionSource;
  readonly base: Readonly<Record<string, number>>;
  readonly influences: readonly Influence[];
  readonly temperature: number;
  readonly probabilities: Readonly<Record<string, number>>;
  /** The number drawn from 0 to 1, or null when nothing was drawn. */
  readonly roll: number | null;
  readonly top: string;
  readonly pick: string;
  /** Why no draw was made, when none was. */
  readonly settled?: string;
}

/** The most one influence may move an option, in log odds. */
export const INFLUENCE_CAP = 1.5;
/** The limit every influence together approaches. Two options can be pulled about twenty to one apart, which is a strong character and still a choice. */
export const TOTAL_CAP = 1.5;

const FLOOR = 1e-6;

function clamp(value: number, cap: number): number {
  return Number.isFinite(value) ? Math.max(-cap, Math.min(cap, value)) : 0;
}

/** The plain sum up to half the limit, and then ever closer to the limit without reaching it, so one more point of a trait always counts for something. */
function eased(sum: number): number {
  const half = TOTAL_CAP / 2;
  const past = Math.abs(sum) - half;
  return past <= 0 ? sum : Math.sign(sum) * (half + half * Math.tanh(past / half));
}

/** Rescale to a sum of one. Options without weight keep a trace, so an influence can still lift them. */
export function normalized(dist: Readonly<Record<string, number>>, ids: readonly string[] = Object.keys(dist)): Record<string, number> {
  const weights = ids.map((id) => [id, Math.max(FLOOR, Number.isFinite(dist[id]) ? dist[id]! : 0)] as const);
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  return Object.fromEntries(weights.map(([id, weight]) => [id, weight / total]));
}

/** The distribution the draw uses: base odds, each code-owned influence once, then temperature. */
export function influenced(base: Readonly<Record<string, number>>, influences: readonly Influence[], temperature: number): Record<string, number> {
  const start = normalized(base);
  const ids = Object.keys(start);
  if (ids.length === 0) return {};
  const scores = ids.map((id) => {
    const applied = influences.filter((influence) => influence.owner === "code");
    const shift = applied.reduce((sum, influence) => influence.kind === "order" ? sum : sum + clamp(influence.shifts[id] ?? 0, INFLUENCE_CAP), 0);
    /* How far an order carries was settled by the character's own devotion, so it is not capped a second time. */
    const ordered = applied.reduce((sum, influence) => influence.kind === "order" ? sum + clamp(influence.shifts[id] ?? 0, 20) : sum, 0);
    return Math.log(start[id]!) + eased(shift) + ordered;
  });
  const best = Math.max(...scores);
  if (temperature < LAWFUL_TEMPERATURE) {
    const top = ids[scores.indexOf(best)]!;
    return Object.fromEntries(ids.map((id) => [id, id === top ? 1 : 0]));
  }
  const weights = scores.map((score) => Math.exp((score - best) / temperature));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return Object.fromEntries(ids.map((id, index) => [id, weights[index]! / total]));
}

/** Options are walked in name order, so a small change in the odds cannot reshuffle what a roll lands on. */
function drawn(probabilities: Readonly<Record<string, number>>, roll: number): string | undefined {
  const ids = Object.keys(probabilities).sort();
  let left = roll;
  let last: string | undefined;
  for (const id of ids) {
    const p = probabilities[id]!;
    if (p <= 0) continue;
    last = id;
    left -= p;
    if (left < 0) return id;
  }
  return last;
}

export interface SelectInput {
  readonly source: SelectionSource;
  readonly base: Readonly<Record<string, number>>;
  readonly influences: readonly Influence[];
  /** The persona's Law to Chaos slider. */
  readonly lawchaos: number;
  readonly rng: () => number;
  /** Take the likeliest option without drawing. */
  readonly deterministic?: boolean;
}

export function select(input: SelectInput): Selection | null {
  const ids = Object.keys(input.base);
  if (ids.length === 0) return null;
  const temperature = input.deterministic === true ? 0 : chaosTemperature(input.lawchaos);
  const base = normalized(input.base);
  const probabilities = influenced(base, input.influences, temperature);
  const top = ids.reduce((best, id) => probabilities[id]! > probabilities[best]! ? id : best);
  const common = { source: input.source, base, influences: input.influences, temperature, probabilities, top };
  if (ids.length === 1) return { ...common, roll: null, pick: top, settled: "only one candidate can be carried out" };
  if (temperature < LAWFUL_TEMPERATURE) return { ...common, roll: null, pick: top, settled: "a lawful character takes the likeliest option" };
  const value = input.rng();
  const roll = Number.isFinite(value) ? Math.max(0, Math.min(1 - Number.EPSILON, value)) : 0.5;
  return { ...common, roll, pick: drawn(probabilities, roll) ?? top };
}

/** A choice that needed no draw, in the same shape as one that did. */
export function settled(pick: string, why: string, source: SelectionSource = "rules"): Selection {
  return { source, base: { [pick]: 1 }, influences: [], temperature: 0, probabilities: { [pick]: 1 }, roll: null, top: pick, pick, settled: why };
}

/**
 * The same recorded draw with some influences left out: same base, same roll.
 * This is the only ground on which a report may say a trait changed a choice.
 * An influence the model owned cannot be taken out this way.
 */
export function without(selection: Selection, names: readonly string[]): { readonly probabilities: Readonly<Record<string, number>>; readonly pick: string } {
  const kept = selection.influences.filter((influence) => !names.includes(influence.name));
  const probabilities = influenced(selection.base, kept, selection.temperature);
  const top = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]?.[0] ?? selection.pick;
  return { probabilities, pick: selection.roll === null ? top : drawn(probabilities, selection.roll) ?? top };
}

/** A repeatable random stream named by its parts. Two names never share draws by accident. */
export function stream(...parts: readonly (string | number)[]): () => number {
  let state = 2166136261;
  for (const char of parts.join("\u0000")) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
