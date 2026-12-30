/**
 * What a character learned from its own bad moments.
 *
 * Only what the character could see goes in: the kind of creature, what it chose
 * to do and what that cost. A loss nobody could pin on one creature teaches
 * nothing, and one bad fight counts for less than the same fight going badly
 * again. A forgetful character loses these memories sooner and holds fewer of
 * them. It still sees everything in front of it, and still knows whatever the
 * game itself writes down.
 */

import type { DecisionEvidence } from "../decision/evidence.js";
import { isAttack, type Candidate } from "../decision/candidates.js";
import type { Influence, Owner } from "../decision/select.js";
import type { Persona } from "../persona/persona.js";
import { familyOf } from "./signature.js";

export interface Experience {
  /** A family of creature, or one kind when it belongs to none. */
  readonly family: string;
  readonly goal: string;
  readonly bad: number;
  readonly good: number;
  readonly lastTurn: number;
  /** Told by an ancestor, not lived through. */
  readonly inherited?: true;
}

/** Records one character keeps. */
const KEPT = 24;
/** Game turns until an unrefreshed memory weighs half as much, at a middling learning rate. */
const HALF_LIFE = 50_000;
/** A loss this large a share of full health is a mistake worth remembering. */
const BAD_LOSS = 0.25;
const GOOD_LOSS = 0.1;
/** The most one memory moves an option, in log odds. */
const WEIGHT = 1.4;

const TAUGHT: ReadonlySet<string> = new Set(["fight", "shoot", "throw_oil", "aim_wand", "cast_attack", "rest", "explore", "retreat", "phase", "leave_level"]);

function kindOf(race: string): string {
  const family = familyOf(race);
  return family === "other" ? race.toLowerCase() : family;
}

function forgetfulness(persona: Persona | null): number {
  const quirk = persona?.quirks.forgetful;
  return quirk?.on === true ? Math.max(0, Math.min(1, quirk.strength / 100)) : 0;
}

function capacity(persona: Persona | null): number { return Math.max(3, Math.round(KEPT * (1 - 0.8 * forgetfulness(persona)))); }

/** How much of a memory is left, 0 to 1. */
export function retention(record: Experience, persona: Persona | null, turn: number): number {
  const age = Math.max(0, turn - record.lastTurn);
  const life = HALF_LIFE * (0.5 + (persona?.sliders.learning ?? 50) / 100) * (1 - 0.95 * forgetfulness(persona));
  return 0.5 ** (age / Math.max(1, life));
}

/** How firmly the record says the choice goes badly: 0 for no evidence, nearing 1 only with repetition. */
export function conviction(record: Experience): number {
  return Math.max(0, (record.bad - record.good) / (record.bad + record.good + 2));
}

/** Add one finished decision. The records come back unchanged when it teaches nothing. */
export function learned(records: readonly Experience[], row: DecisionEvidence, persona: Persona | null): readonly Experience[] {
  const out = row.outcome;
  if (out === null || row.pick === null || !TAUGHT.has(row.pick) || row.commandCount === 0) return records;
  const share = -out.hp / Math.max(1, row.maxHp);
  const bad = out.died || share >= BAD_LOSS;
  const families = [...new Set(row.creatures.map(kindOf))];
  const family = bad ? out.cause === null ? null : kindOf(out.cause) : share <= GOOD_LOSS && families.length === 1 && isAttack(row.pick) ? families[0]! : null;
  if (family === null) return records;
  const turn = row.turn + Math.max(0, out.turns);
  const old = records.find((record) => record.family === family && record.goal === row.pick);
  if (old === undefined && !bad) return records;
  const kept = old === undefined ? 0 : retention(old, persona, turn);
  const next: Experience = { family, goal: row.pick, bad: (old?.bad ?? 0) * kept + (bad ? out.died ? 2 : 1 : 0), good: (old?.good ?? 0) * kept + (bad ? 0 : 1), lastTurn: turn };
  return [...records.filter((record) => record !== old), next].sort((a, b) => b.lastTurn - a.lastTurn).slice(0, capacity(persona));
}

function relevant(records: readonly Experience[], persona: Persona | null, turn: number, inSight: readonly string[]): { readonly record: Experience; readonly weight: number }[] {
  const kinds = new Set(inSight.map(kindOf));
  return records.filter((record) => kinds.has(record.family)).map((record) => ({ record, weight: conviction(record) * retention(record, persona, turn) }))
    .filter((entry) => entry.weight >= 0.05).sort((a, b) => b.weight - a.weight).slice(0, 3);
}

/** A remembered bad choice against a creature in sight makes that choice less likely, and the other ways to attack it a little less. */
export function experienceInfluences(records: readonly Experience[], persona: Persona | null, turn: number, inSight: readonly string[], candidates: readonly Candidate[], owner: Owner): Influence[] {
  return relevant(records, persona, turn, inSight).map(({ record, weight }) => ({
    name: `${record.inherited === true ? "a family memory" : "a memory"} of ${record.goal} against ${record.family}`, kind: "memory" as const, owner,
    shifts: Object.fromEntries(candidates.filter((c) => c.goal === record.goal || isAttack(c.goal) && isAttack(record.goal)).map((c) => [c.goal, -WEIGHT * weight * (c.goal === record.goal ? 1 : 0.4)])),
  }));
}

/** The same memories in words, for a model that weighs them itself. */
export function experienceLines(records: readonly Experience[], persona: Persona | null, turn: number, inSight: readonly string[]): string[] {
  return relevant(records, persona, turn, inSight).map(({ record, weight }) =>
    `${record.inherited === true ? "The family remembers that" : "The character remembers that"} ${record.goal.replaceAll("_", " ")} against ${record.family} went badly${weight >= 0.4 ? " more than once" : ""}.`);
}

/** What an heir is told. Inheritance sets how many memories pass on, and hearsay weighs half as much as living through it. */
export function inheritExperience(records: readonly Experience[], parent: Persona): Experience[] {
  const count = Math.round(KEPT / 2 * parent.sliders.inheritance / 100);
  return records.filter((record) => conviction(record) > 0).sort((a, b) => conviction(b) - conviction(a)).slice(0, count)
    .map((record) => ({ family: record.family, goal: record.goal, bad: record.bad / 2, good: record.good / 2, lastTurn: 0, inherited: true as const }));
}

/** The character's own memories, with the family's behind them. A lived memory replaces the family's version of it. */
export function mergeExperience(own: readonly Experience[], family: readonly Experience[]): Experience[] {
  return [...own, ...family.filter((told) => !own.some((record) => record.family === told.family && record.goal === told.goal))];
}

export function readExperience(value: unknown): Experience[] {
  if (!Array.isArray(value)) return [];
  const amount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return value.flatMap((entry: unknown): Experience[] => {
    if (entry === null || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    if (typeof row["family"] !== "string" || typeof row["goal"] !== "string" || !amount(row["bad"]) || !amount(row["good"]) || !amount(row["lastTurn"])) return [];
    return [{ family: row["family"].slice(0, 60), goal: row["goal"].slice(0, 40), bad: row["bad"], good: row["good"], lastTurn: row["lastTurn"], ...(row["inherited"] === true ? { inherited: true as const } : {}) }];
  }).slice(0, KEPT);
}
