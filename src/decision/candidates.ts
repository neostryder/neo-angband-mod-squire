/**
 * What one decision was made from: the options that could be carried out, what
 * each would cost, and how one was picked.
 *
 * An option is listed because it is legal and executable. Whether it is wise is
 * a price, never a reason to hide it, with one exception: an option that is
 * expected to kill the character on its next action gives way when another
 * option is not. Prices come from the same facts for every persona, so two
 * characters disagree about the odds and never about the world.
 */

import type { CandidateEvidence } from "./evidence.js";
import type { Selection } from "./select.js";

export interface Cost {
  readonly kind: string;
  /** Log odds the option gives up. */
  readonly amount: number;
  readonly note: string;
}

export interface Candidate extends CandidateEvidence {
  /** The share of current hit points a bad exchange costs, 0 to 1. */
  readonly loss: number;
  /** What the option is worth before its costs, in log odds. */
  readonly value: number;
  readonly costs: readonly Cost[];
  /** 1 presses on into danger, -1 backs away from it. */
  readonly press: number;
  readonly uncertain: boolean;
  /** Items used up: about 1 for one consumable. */
  readonly spends: number;
}

export interface DecisionSheet {
  /** The world, floor, control and order state the options were read from. */
  readonly frame: string;
  /** How the pick was made when no model answered. */
  readonly kind: "rules" | "reflex";
  readonly candidates: readonly CandidateEvidence[];
  /** Options left out, each with the rule that left it out. */
  readonly excluded: readonly { readonly goal: string; readonly why: string }[];
  /** The goal of the picked candidate. */
  readonly goal: string;
  readonly selection: Selection;
}

/** The parts of a planner's offer that pricing reads. */
export interface OfferFacts {
  readonly goal: string;
  readonly risk: number;
  readonly survival?: number;
  readonly uncertain?: true;
  readonly progress?: number;
  readonly cost?: number;
  readonly costNote?: string;
  readonly action?: { readonly target: number | null; readonly source: { readonly handle: number } | { readonly sidx: number } | null };
  readonly forecast?: { readonly meanLoss: number; readonly scenarioLoss: number; readonly after?: number; readonly viable: boolean; readonly unknown: readonly string[]; readonly escaped?: boolean; readonly complete?: boolean };
}

/** What the character knows about its own state, the same for every persona. */
export interface PriceFacts {
  readonly hp: number;
  readonly maxHp: number;
  /** Share of restorable mana missing, or 0 for a character that rests for none. */
  readonly manaMissing: number;
  /** Damage expected over the next four actions if the character does nothing about what is in sight. A shorter look would call a creature four steps away no threat. */
  readonly incoming: number;
  /** Whether a creature that could hurt the character is awake and near, or was a moment ago. */
  readonly threatened: boolean;
  /** Whether one of those creatures is as fast as the character, so that walking away does not leave it behind. */
  readonly pursued: boolean;
  /** How far the character is from the experience its depth asks for, 0 to 1. */
  readonly trainingNeed: number;
  /** Share of the supplies a trip needs that the pack lacks, 0 to 1. */
  readonly supplyNeed: number;
  readonly wayDownKnown: boolean;
  /** Where the checked route ends, for the option's identity. */
  readonly descentTo?: string;
  readonly descentCosts: readonly Cost[];
  readonly leavingCosts?: readonly Cost[];
}

const ATTACKS: ReadonlySet<string> = new Set(["fight", "shoot", "throw_oil", "aim_wand", "cast_attack"]);
const HEALS: ReadonlySet<string> = new Set(["heal", "cast_heal", "device"]);
const FLIGHTS: ReadonlySet<string> = new Set(["phase", "teleport", "teleport_level", "teleport_other", "cast_escape", "break_sight", "retreat", "leave_level", "recall_town", "deep_descent"]);

export const isAttack = (goal: string): boolean => ATTACKS.has(goal);
export const isHeal = (goal: string): boolean => HEALS.has(goal);
export const isFlight = (goal: string): boolean => FLIGHTS.has(goal);

/** The worth of an errand that no fact above changes. */
const WORTH: Readonly<Record<string, number>> = {
  eat: 2.5, study: 2, wear: 1.2, pick_up: 1.1, fetch: 0.9, detect: 0.8, identify: 0.8, buff: 0.7, resist: 0.7, take_position: 0.7, activate: 0.6,
  close_door: 0.6, tunnel: 0.5, disarm: 0.4, drop_junk: 0.4, read_unknown: 0.4, quaff_unknown: 0.4, step_aside: 0.2, recall_dungeon: 1, wait: -0.5, endure: -0.5,
};

/** Errands that a creature close by keeps from getting anywhere. */
const ERRANDS: ReadonlySet<string> = new Set(["explore", "fetch", "pick_up", "tunnel", "disarm", "shop", "drop_junk", "identify", "wear", "study"]);

/** Everything else that spends a turn where the character stands and has no forecast of its own. */
const STANDING: ReadonlySet<string> = new Set(["swing_unseen", "read_unknown", "quaff_unknown", "eat", "wait", "rest", "endure", "buff", "activate", "resist", "detect"]);

/** Health a careful character would want before it goes looking for trouble. Below it the price rises steadily. */
export const RESERVE = 0.8;

const STEPS_BACK: ReadonlySet<string> = new Set(["retreat", "break_sight", "phase"]);

const PRESS: Readonly<Record<string, number>> = {
  fight: 1, swing_unseen: 1, descend: 1, deep_descent: 1, recall_dungeon: 1, shoot: 0.8, throw_oil: 0.8, aim_wand: 0.8, cast_attack: 0.8, explore: 0.4, read_unknown: 0.4, quaff_unknown: 0.4, fetch: 0.2,
  heal: -0.5, cast_heal: -0.5, device: -0.5, rest: -0.5, wait: -0.4, endure: -0.4, take_position: -0.4, shop: -0.3, step_aside: -0.5,
  recall_town: -0.6, break_sight: -0.8, teleport_other: -0.6, leave_level: -0.8, retreat: -1, phase: -1, teleport: -1, teleport_level: -1, cast_escape: -1,
};

function unit(value: number): number { return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0; }

/** Whether an escape ends out of reach rather than only a few steps away. */
function getsAway(offer: OfferFacts): boolean { return offer.forecast?.escaped === true && offer.forecast.complete === true; }

function worth(offer: OfferFacts, facts: PriceFacts): number {
  const missing = unit(1 - facts.hp / Math.max(1, facts.maxHp));
  const danger = unit(facts.incoming / Math.max(1, facts.hp));
  /* A forecast missing a number cannot call a fight lost, or an untried weapon would never be tried. */
  if (ATTACKS.has(offer.goal)) {
    /* Killing the creature ends the danger as surely as leaving does, as far as the character can expect to outlast it. */
    const outlasts = 1 / (1 + Math.max(0, offer.forecast?.meanLoss ?? facts.incoming) / Math.max(1, facts.hp));
    return (offer.forecast?.viable !== false ? 0.9 : offer.forecast.unknown.length > 0 ? 0.7 : 0.1) + 0.5 * facts.trainingNeed + 0.3 * unit(offer.progress ?? 0) + 2.5 * danger * outlasts;
  }
  if (HEALS.has(offer.goal)) return 2 * missing + 1.5 * danger;
  if (offer.goal === "rest") return 2.4 * missing + 0.8 * facts.manaMissing;
  if (offer.goal === "descend") return 1.3;
  if (offer.goal === "explore") return (facts.wayDownKnown ? 0.8 : 1.1) * (1 - danger);
  /* What the pack lacks is for sale here and nowhere below, so an empty pack makes the shops well worth the walk. */
  if (offer.goal === "shop") return 0.5 + 2 * facts.supplyNeed;
  if (offer.goal === "recall_town") return 0.1 + facts.supplyNeed + danger;
  if (FLIGHTS.has(offer.goal)) {
    /* Steps away from a creature that keeps pace buy little, because the same fight is still to come. */
    const relief = !STEPS_BACK.has(offer.goal) || getsAway(offer) ? 1 : offer.goal !== "phase" && facts.pursued ? 0.4 : 0.7;
    return 0.1 + 2.5 * danger * relief + 0.8 * missing * (danger > 0 ? 1 : 0.2);
  }
  return (WORTH[offer.goal] ?? 0.3) * (ERRANDS.has(offer.goal) ? 1 - danger : 1);
}

function identity(offer: OfferFacts, facts: PriceFacts): string {
  const source = offer.action?.source ?? null;
  return [offer.goal, ...(offer.action?.target == null ? [] : [`m${String(offer.action.target)}`]), ...(source === null ? [] : ["sidx" in source ? `s${String(source.sidx)}` : `i${String(source.handle)}`]),
    ...(offer.goal === "descend" && facts.descentTo !== undefined ? [`@${facts.descentTo}`] : [])].join(":");
}

export function priced(offer: OfferFacts, facts: PriceFacts): Candidate {
  const hp = Math.max(1, facts.hp);
  /* An errand that turns its back on a creature is hit by it all the same, so it is charged the danger of standing here. */
  const ignored = ERRANDS.has(offer.goal) || STANDING.has(offer.goal) ? facts.incoming / hp : 0;
  /* Stepping back only puts the blows off, so an unfinished escape keeps half the danger, or all of it when the creature keeps pace. */
  const followed = STEPS_BACK.has(offer.goal) && !getsAway(offer) ? (offer.goal !== "phase" && facts.pursued ? 1 : 0.5) * facts.incoming / hp : 0;
  const share = Math.max(ignored, followed, offer.forecast === undefined ? offer.risk : (offer.forecast.meanLoss + offer.forecast.scenarioLoss) / 2 / hp);
  const loss = share === Infinity ? 1 : unit(share);
  /* Past the point of dying the price still climbs slowly, so that among bad options the less hopeless one stays cheaper. */
  const beyond = share > 1 ? Math.min(2, 0.5 * Math.log(share)) : 0;
  const spends = Math.max(0, offer.cost ?? 0);
  const wounds = offer.goal === "explore" ? Math.min(1.2, 3 * Math.max(0, RESERVE - facts.hp / Math.max(1, facts.maxHp))) : 0;
  /* Leaving is backing away only when there is something to back away from. */
  const press = (PRESS[offer.goal] ?? 0) * (FLIGHTS.has(offer.goal) && !facts.threatened ? 0.3 : 1);
  return {
    id: identity(offer, facts), goal: offer.goal, risk: offer.risk, loss, value: worth(offer, facts), press, uncertain: offer.uncertain === true, spends,
    ...(offer.forecast === undefined ? {} : { forecastLoss: offer.forecast.scenarioLoss }),
    costs: [
      ...(loss > 0 ? [{ kind: "danger", amount: 2.5 * loss + beyond, note: `about ${String(Math.round(loss * 100))}% of current hit points in a bad exchange` }] : []),
      ...(spends > 0 ? [{ kind: "supplies", amount: 0.25 * spends, note: offer.costNote ?? "uses up supplies" }] : []),
      ...(wounds > 0.005 ? [{ kind: "wounds", amount: wounds, note: `${String(facts.hp)} of ${String(facts.maxHp)} hit points` }] : []),
      ...(offer.goal === "descend" ? facts.descentCosts : offer.goal === "leave_level" ? facts.leavingCosts ?? [] : []),
    ],
  };
}

export function utility(candidate: Candidate): number {
  return candidate.value - candidate.costs.reduce((sum, cost) => sum + cost.amount, 0);
}

/** Squire's own odds over the candidates, before anything about the persona. */
export function baseline(candidates: readonly Candidate[]): Record<string, number> {
  const scores = candidates.map(utility);
  const best = Math.max(...scores);
  const weights = scores.map((score) => Math.exp(score - best));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return Object.fromEntries(candidates.map((candidate, index) => [candidate.goal, weights[index]! / total]));
}

/**
 * The one guard on danger. An option expected to end the character's life on its
 * next action is left out while another option is not. When every option is that
 * bad, the ones with the least expected loss stay. Death wish lifts the guard and
 * nothing else: the options were legal and known before it was asked.
 */
export function withoutCatastrophe<T extends OfferFacts>(offers: readonly T[], deathwish: boolean): { readonly kept: T[]; readonly removed: { readonly goal: string; readonly why: string }[] } {
  /* An escape's uncertainty is a chance to live. An attack's is only a chance to miss, so a losing one earns no benefit of the doubt. */
  const fatal = (offer: T): boolean => offer.survival !== undefined && offer.survival <= 0 && (offer.uncertain !== true || ATTACKS.has(offer.goal) && offer.forecast?.viable === false);
  if (deathwish || !offers.some(fatal)) return { kept: [...offers], removed: [] };
  const alive = offers.filter((offer) => !fatal(offer));
  /* A step or a cure that still ends in death while the creature stays close is no better a chance than an attack. A jump away is, wherever it lands. */
  const jumps = (offer: T): boolean => ["phase", "teleport", "teleport_level", "cast_escape"].includes(offer.goal);
  const lives = (offer: T): boolean => jumps(offer) || (offer.survival ?? 1) > 0 && !(offer.forecast?.viable === false && (offer.forecast.after ?? 1) <= 0);
  if (alive.length > 0 && !alive.some(lives)) return { kept: offers.filter((offer) => !fatal(offer) || ATTACKS.has(offer.goal)), removed: offers.filter((offer) => fatal(offer) && !ATTACKS.has(offer.goal)).map((offer) => ({ goal: offer.goal, why: "it is expected to kill the character on its next action, and another option may not" })) };
  if (alive.length > 0) return { kept: alive, removed: offers.filter(fatal).map((offer) => ({ goal: offer.goal, why: "it is expected to kill the character on its next action, and another option is not" })) };
  const best = Math.max(...offers.map((offer) => offer.survival ?? 0));
  return { kept: offers.filter((offer) => (offer.survival ?? 0) === best), removed: offers.filter((offer) => (offer.survival ?? 0) < best).map((offer) => ({ goal: offer.goal, why: "every option may be fatal, and this one is expected to lose more" })) };
}
