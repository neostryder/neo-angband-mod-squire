/**
 * How a character bends the odds of its options.
 *
 * Every slider acts in proportion to its distance from the middle, with no
 * threshold, so a small change in a trait is a small change in the odds. Each
 * influence has one owner. When the model was told about the persona, the shifts
 * here are only reported; when it was not, or when no model answered, code
 * applies them. A trait never counts twice.
 */

import type { SliderId } from "../persona/catalog.js";
import type { Persona } from "../persona/persona.js";
import type { Feeling } from "../learning/grudges.js";
import { isAttack, isFlight, isHeal, type Candidate } from "./candidates.js";
import type { Influence, Owner } from "./select.js";

export interface InfluenceFacts {
  readonly hpShare: number;
  /** Awake creatures that were not in sight at the last decision. */
  readonly newCreatures: number;
}

type Lean = (candidate: Candidate, facts: InfluenceFacts) => number;

const per = (table: Readonly<Record<string, number>>): Lean => (candidate) => table[candidate.goal] ?? 0;
const guard = (candidate: Candidate): number => Math.max(0, -candidate.press);
const costOf = (candidate: Candidate, kind: string): number => candidate.costs.find((cost) => cost.kind === kind)?.amount ?? 0;

/** The most a slider at either end moves an option it leans on fully, in log odds before the temperature. */
const TRAITS: readonly { readonly id: SliderId; readonly weight: number; readonly lean: Lean }[] = [
  { id: "boldness", weight: 0.5, lean: (c) => c.press },
  { id: "selfpreservation", weight: 0.6, lean: (c) => guard(c) - 2 * c.loss },
  { id: "paranoia", weight: 0.4, lean: (c) => 0.5 * guard(c) - (c.uncertain ? 0.6 : 0) - (c.goal === "explore" || c.goal === "descend" ? 0.4 : 0) },
  { id: "optimism", weight: 0.6, lean: (c) => c.loss },
  { id: "patience", weight: 0.4, lean: per({ rest: 1, wait: 1, take_position: 0.5, explore: 0.3, descend: -0.6 }) },
  { id: "impulsiveness", weight: 0.3, lean: (c) => isAttack(c.goal) ? 0.6 : per({ descend: 0.5, rest: -0.7, wait: -1 })(c, { hpShare: 1, newCreatures: 0 }) },
  { id: "composure", weight: 0.5, lean: (c, facts) => (1 - facts.hpShare) * c.press },
  { id: "stubbornness", weight: 0.3, lean: (c) => isAttack(c.goal) ? 0.5 : isFlight(c.goal) ? -0.6 : 0 },
  { id: "ambition", weight: 0.5, lean: per({ descend: 1, deep_descent: 1, explore: 0.1, shop: -0.2, leave_level: -0.3, recall_town: -0.4 }) },
  { id: "pride", weight: 0.3, lean: per({ descend: 0.5, fight: 0.4 }) },
  { id: "curiosity", weight: 0.4, lean: per({ explore: 0.7, read_unknown: 1, quaff_unknown: 1, fetch: 0.5, identify: 0.6 }) },
  { id: "greed", weight: 0.5, lean: per({ fetch: 1, pick_up: 1, explore: 0.2 }) },
  { id: "levelfeel", weight: 0.4, lean: per({ explore: 0.8, descend: -0.8 }) },
  { id: "towntrips", weight: 0.4, lean: per({ shop: 1, recall_town: 1, leave_level: 0.2 }) },
  { id: "range", weight: 0.4, lean: (c) => c.goal === "fight" ? -1 : isAttack(c.goal) ? 1 : 0 },
  { id: "corridors", weight: 0.4, lean: per({ take_position: 1 }) },
  { id: "healat", weight: 0.5, lean: (c) => isHeal(c.goal) ? 1 : c.goal === "rest" ? 0.4 : 0 },
  { id: "retreatat", weight: 0.5, lean: (c) => isFlight(c.goal) ? guard(c) : 0 },
  { id: "escapes", weight: 0.5, lean: (c) => -costOf(c, "escapes") * 2 },
  { id: "consumables", weight: 0.4, lean: (c) => Math.min(1, c.spends) },
  { id: "detection", weight: 0.4, lean: per({ detect: 1 }) },
];

function shifts(candidates: readonly Candidate[], at: (candidate: Candidate) => number): Record<string, number> {
  return Object.fromEntries(candidates.map((candidate) => [candidate.goal, at(candidate)] as const).filter(([, value]) => value !== 0));
}

/** Persona strength says how far the character plays in character. The middle of that slider is full effect as written above. */
function gain(persona: Persona): number { return persona.sliders.strength / 50; }

export function traitInfluences(persona: Persona | null, candidates: readonly Candidate[], facts: InfluenceFacts, owner: Owner): Influence[] {
  if (persona === null) return [];
  const out: Influence[] = [];
  const add = (name: string, at: (candidate: Candidate) => number): void => {
    const moved = shifts(candidates, (candidate) => gain(persona) * at(candidate));
    if (Object.keys(moved).length > 0) out.push({ name, kind: "trait", owner, shifts: moved });
  };
  for (const { id, weight, lean } of TRAITS) {
    const from = (persona.sliders[id] - 50) / 50;
    if (from !== 0) add(id, (candidate) => weight * from * lean(candidate, facts));
  }
  const strengthOf = (quirk: "cowardice" | "compulsive" | "deathwish"): number => persona.quirks[quirk].on ? persona.quirks[quirk].strength / 100 : 0;
  if (strengthOf("cowardice") > 0) add("craven", (c) => strengthOf("cowardice") * (facts.newCreatures > 0 ? 1.2 : 0.3) * -c.press);
  if (strengthOf("compulsive") > 0) add("compulsive collector", (c) => strengthOf("compulsive") * (c.goal === "pick_up" ? 1.4 : c.goal === "fetch" ? 0.7 : 0));
  if (strengthOf("deathwish") > 0) add("death wish", (c) => strengthOf("deathwish") * 0.8 * c.press);
  return out;
}

/** Hatred draws the character toward a creature it holds a grudge against, and fear away from one. */
export function feelingInfluences(feelings: readonly Feeling[], inSight: readonly string[], candidates: readonly Candidate[], owner: Owner): Influence[] {
  const seen = new Set(inSight.map((race) => race.toLowerCase()));
  return feelings.filter((feeling) => seen.has(feeling.name.toLowerCase())).slice(0, 2).map((feeling) => ({
    name: `${feeling.kind === "fear" ? "fear" : "hatred"} of ${feeling.name}`, kind: "feeling" as const, owner,
    shifts: shifts(candidates, (c) => (feeling.kind === "fear" ? -0.8 : 0.6) * (isAttack(c.goal) || isFlight(c.goal) ? c.press : 0)),
  }));
}

/** The step the character's own plan calls for is a little likelier. The plan never removes another option. */
export function goalInfluence(near: string | null, candidates: readonly Candidate[], owner: Owner): Influence[] {
  const serves: Readonly<Record<string, readonly string[]>> = { explore: ["explore"], rest: ["rest"], down: ["descend"], leave: ["leave_level"], recall: ["recall_town"], shop: ["shop"], try: ["read_unknown", "quaff_unknown"], position: ["take_position"] };
  const goals = near === null ? [] : serves[near] ?? [];
  const moved = shifts(candidates, (candidate) => goals.includes(candidate.goal) ? 0.4 : 0);
  return Object.keys(moved).length === 0 ? [] : [{ name: "the near-term goal", kind: "goal", owner, shifts: moved }];
}

/** What weighing by an order did to the odds, as shifts, so the review can take the order out again. */
export function orderInfluence(before: Readonly<Record<string, number>>, after: Readonly<Record<string, number>>): Influence[] {
  const moved: Record<string, number> = {};
  for (const [goal, was] of Object.entries(before)) {
    const now = after[goal] ?? 0;
    const change = Math.log(Math.max(1e-6, now)) - Math.log(Math.max(1e-6, was));
    if (Math.abs(change) > 1e-9) moved[goal] = change;
  }
  return Object.keys(moved).length === 0 ? [] : [{ name: "the player's orders", kind: "order", owner: "code", shifts: moved }];
}
