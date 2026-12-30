/**
 * The tactical planner: code lists what the character can sensibly do right
 * now, the model picks one, and Squire's errand code and item commands carry it
 * out.
 *
 * Code works out the facts (how hurt the character is, what is awake in sight
 * and how dangerous it is, what the pack holds, which spells can be cast) and
 * offers only the options that apply. Each option carries a plain description
 * for the model, a rough death risk for the safety floor, and a builder for its
 * plan.
 *
 * Every plan runs under a watcher. A creature coming into view, hit points
 * crossing the retreat line, a status effect or a new level drops the plan, and
 * the model is asked again about the new situation.
 */

import { baseline, priced, withoutCatastrophe, type Candidate, type DecisionSheet, type PriceFacts } from "../decision/candidates.js";
import { createCommitment, type Circumstance } from "../decision/commitment.js";
import { decisionQuestion, readJudgment } from "../decision/contract.js";
import { feelingInfluences, goalInfluence, orderInfluence, traitInfluences } from "../decision/influence.js";
import { select, settled, stream, type Influence, type Owner } from "../decision/select.js";
import { experienceInfluences, experienceLines, type Experience } from "../learning/experience.js";
import type { AgentActions, AgentCommand, AgentView, ItemView, MonsterView, PlayerView } from "../host-adapter.js";
import type { SquireContext } from "../context.js";
import type { Mission } from "../mission.js";
import { isStop } from "../mission.js";
import type { SquireCfg } from "../settings.js";
import type { Terrain } from "../terrain.js";
import { createTravelWatch, createWatcher, type TravelMode, type TravelWatch, type Watcher } from "../disturb.js";
import { DIRECTIONS, directionToward, key, neighbours, steps, type Loc } from "../grid.js";
import { shareSnapshot, besideStationaryThreat, neverMoves, besideParalysingGazer, paralysingGazer, frontiers, hasFloorObject, isClosedDoor, isRoutable, isWalkable, knownCount, knownDownStairs, knownStairs, standingOnHarm } from "../map.js";
import { flowFrom, stepAway } from "../flow.js";
import { newProgress, type Progress } from "../progress.js";
import { awakeInSight, inSight, pickTarget } from "../threat.js";
import { travelTo } from "../travel.js";
import { engineTravel } from "../travel-engine.js";
import { forecastContext, assessEncounter, bindAttack, escapeAlternative, fightAlternative, forecastFight, forecastHeal, forecastPhase, forecastRecall, forecastRetreat, forecastWalk, tacticalFrame, tacticalKey, trainingEncounter, type ActionBinding, type TacticalAlternative, type TacticalFrame } from "./forecast.js";
import { volleyAvailable, volleySteps, type RangedGoal } from "./volley.js";
import { AUTOFIGHT_REACH, autofight } from "../missions/autofight.js";
import { autoexplore } from "../missions/autoexplore.js";
import { estimateTokens } from "./systemone.js";
import type { Answer, ChoiceQuestion, NoulQuestion } from "./systemone.js";
import type { Choice, Plan, Planner, Question, Reflex } from "./brain.js";
import { proceduralPick } from "../knight.js";
import { attackSpellsOutOfMana, canRead, deviceFail, unseenAttacks, detectionSource, hungry, readPack, starvationDamage, studyable, unknownFlavours, unseenSources, type Pack } from "./pack.js";
import { gearCandidates } from "../gear/compare.js";
import type { Persona } from "../persona/persona.js";
import { canMakeContact, damageField, forecastExposure, riskQuantile, threatMemoryTurns } from "./threat-model.js";
import { applySafetyFloor, blend, jitteredStrength, pick as pickTop, riskCeiling } from "../persona/blend.js";
import { fleesFromNew, forget, mustPickUp, nudgePosition, nudgeUnseen, shiftThreat } from "../persona/quirks.js";
import { inCharacterInstructions, personaState } from "../persona/state.js";
import { STATE_TOKEN_CAP, contextOf, entriesOf, fitToBudget, stateHash, stateOf, type DecisionContext } from "./context.js";
import { lowOnSupplies, recallItem, RECALL_FROM_DEPTH, shownName, supplyNeeds } from "../town/needs.js";
import { neededEntrances, recallPlan, townTripPlan } from "../town/plan.js";
import type { HomeStock } from "../town/home.js";
import { assessThreat, bestBallAim, breederBlow, knownSpellFlags, rememberedCleared, clearShot, harmlessKind, incomingDamage, threatIndex, turnsPerAction, unseenDamageAt, THREAT_BANDS, BAND_RISK, type SpeedEnergy, type ThreatBand, type UnseenHit } from "./threat-model.js";
export { threatIndex, roundEstimate, THREAT_BANDS } from "./threat-model.js";
export type { ThreatBand } from "./threat-model.js";
import type { Orders } from "../orders/book.js";
import { nudgeAims, steerOffers, type AimTag, type Steering } from "../strategy/steer.js";
import { descentEscapes, holdDescent } from "../strategy/hold.js";
import { drive, nudgePursuits, pursuitFacts } from "../strategy/pursuits.js";
import type { PurchaseKind, RestockPlan } from "../strategy/judgment.js";
import { breedersOverwhelm, createJourney, fastPackOverwhelms, OPEN_DEPTH, SEARCH_HP_FRACTION, type DecisionPolicy } from "../strategy/journey.js";
import { deepDescentDepth, deepDescentReady, unknownScrollReady, gapFacts, essentialNeeds, identifyPreparation, inventoryFacts, missingPreparation, offensiveShortfall, poisonRecovery, readinessThreshold, descentPolicy, restRestoresMana, supplyMargin, supplies, shallowDiveReady, shallowDiveChecks } from "../strategy/readiness.js";
import { birthConstraints, createManual, type BirthOption, type BirthRule } from "./manual.js";
import type { Aim } from "../strategy/aims.js";
import type { StoreMemory } from "../town/memory.js";
import { activationUse, attackDescription, attackOptions, breatherInSight, buffUse, targetHp, deviceHealUse, healingAmount, healingStatus, healingPotion, healingSpell, resistUse, type AttackContext, type AttackOutcome, type CombatUse } from "./combat-kit.js";
import { rubbleDirection, trapDirection } from "./hazards.js";
import { floorAmmunitionIndex, floorTarget, junkInPack, launcherResupply, packFull, stillWorthIt } from "./items.js";
import { arrivalFeeling, badLevelFeeling, lootOnlyFeeling } from "./level-feel.js";
import { fearedBand, feelingBelief, feelingLog, feelingToward, nudgeGrudges, type Feeling } from "../learning/grudges.js";
import { priceGoal, type GoalGateMode, type RegretRecord } from "./regret.js";
import { compareForecasts, allowedGoals, bandOf, classOf, CONFIDENCE_FLOOR, escapeQuestion, escapeThresholds, lowConfidencePick, pruneDominated, purposeClauses, type PackRecord } from "./tactics.js";
import { createDiagnosticLog, writeRecord } from "../memory/log.js";
import { createLoopGuard, type LoopFinding } from "./loops.js";
import { createDecisionMemory, stuckThresholds, type DecisionMemory } from "./decision-memory.js";
import { chokeLine, compass, hazardLine, hazardsNear, neighbourLine, seenBy, sightBreakLine, sightBreaks, stairLine, type SightBreak } from "./geometry.js";
import { countBand, depthBand, failText, healthBand, levelBand, shareBand, statusDangerBand, stepsBand, stepsText, targetShare, turnsBand } from "./bands.js";
import { chaosNote, chaosPick, chaosTold, type ChaosMethod, type ChaosRecord } from "./chaos.js";
import { distrusted, distrustedUse, emptyFamilyFlourishes, emptyFlourishes, flourishLines, nudgeCursedGround, nudgeGrounds, nudgeWariness, type Flourishes, type FamilyFlourishes } from "../learning/family-ways.js";

/** Every option this planner can offer. */
export type Goal =
  | "swing_unseen"
  | "cast_area"
  | "unseen_staff"
  | "unseen_wand"
  | "unseen_rod"
  | "step_aside"
  | "endure"
  | "fight"
  | "shoot"
  | "throw_oil"
  | "aim_wand"
  | "cast_attack"
  | "heal"
  | "cast_heal"
  | "quaff_unknown"
  | "read_unknown"
  | "phase"
  | "cast_escape"
  | "teleport"
  | "teleport_level"
  | "teleport_other"
  | "break_sight"
  | "deep_descent"
  | "retreat"
  | "rest"
  | "eat"
  | "pick_up"
  | "fetch"
  | "drop_junk"
  | "buff"
  | "resist"
  | "device"
  | "activate"
  | "disarm"
  | "tunnel"
  | "explore"
  | "descend"
  | "leave_level"
  | "close_door"
  | "study"
  | "wear"
  | "identify"
  | "detect"
  | "see_invisible"
  | "light_room"
  | "recall_town"
  | "shop"
  | "recall_dungeon"
  | "wait"
  | "take_position";

const NONE_OF_THESE = "None of the listed options suits this moment.";

/** How many steps a retreat plan takes before the model is asked again. */
const RETREAT_STEPS = 3;

/** The most commands a plan that moves the character tactically issues before the model is asked again. */
const TACTIC_ACTIONS = 3;

/** Farthest a creature may be for Squire to throw, fire or aim at it. */
const MISSILE_RANGE = 10;

/** A word for the character's mana, beside the number. */
function manaBand(sp: number, maxSp: number): string {
  if (maxSp <= 0) return "none";
  const share = sp / maxSp;
  if (share >= 0.9) return "full";
  if (share >= 0.5) return "over half";
  if (share > 0) return "low";
  return "empty";
}

/** A damage figure as a share of the character's current hit points. */
function hpShare(damage: number, hp: number): string {
  if (damage <= 0) return "none";
  if (damage >= hp) return "enough to kill";
  if (damage >= hp / 2) return "over half of current HP";
  if (damage >= hp / 4) return "a quarter to half of current HP";
  return "under a quarter of current HP";
}

export { healthBand } from "./bands.js";

export function threatBand(monsterLevel: number, characterLevel: number): ThreatBand {
  return THREAT_BANDS[threatIndex({ level: monsterLevel, raceFlags: [] }, characterLevel)] ?? "deadly";
}

/** Gold below which a trip to town cannot buy enough healing to be worth a recall scroll. */
const RECALL_MIN_GOLD = 50;

/** Health share under which escapes are offered even against easy creatures, for a character with no persona. */
const ESCAPE_BELOW_HP = 0.7;

/**
 * The health share under which escapes are offered even against easy
 * creatures. A persona that leaves early and values its life raises it; a bold
 * one lowers it, so a driven character keeps fighting at three quarters health
 * where a timid one has already left. The first four levels add a little, since
 * a few hit points go in one blow.
 */
/** Explore loops on one level after which the ground still unexplored is treated as out of reach. */
const EXPLORE_LOOPS_GIVEN_UP = 2;

/**
 * Town is an errand for a young character: arrive, shop, take the stairs. Walking up to townspeople or
 * spending oil on them risks a weak character against something like a mercenary for next to no
 * experience. The level below which this holds falls as boldness rises. Erratic wanderers such as
 * Farmer Maggot are harmless and stay worth the walk.
 */
export function townErrand(persona: Persona | null, depth: number, level: number): boolean {
  if (depth !== 0) return false;
  const cap = persona === null ? 5 : Math.ceil(7.5 - persona.sliders.boldness / 20);
  return level < cap;
}

export function escapeShare(persona: Persona | null, level: number): number {
  if (persona === null) return ESCAPE_BELOW_HP;
  const { retreatat, selfpreservation, boldness } = persona.sliders;
  const share = 0.3 + 0.004 * retreatat + 0.002 * (selfpreservation - 50) - 0.002 * (boldness - 50) + (level < 5 ? 0.08 : 0);
  return Math.max(0.2, Math.min(0.9, share));
}

function fleeUnique(monster: MonsterView, player: PlayerView, persona: Persona | null, view: AgentView): boolean {
  const scale = 1 + 0.3 * (drive(null) - drive(persona));
  const unique = monster.raceFlags.includes("UNIQUE");
  if (player.depth === 0 || monster.speed <= player.speed || harmlessKind(monster, view) ||
    !(player.level <= 4 || unique && player.level < Math.ceil(6 * scale) && player.maxHp < Math.ceil(40 * scale))) return false;
  const danger = forecastExposure(view, player.grid, unique || monster.level > 0 ? 4 : 2, undefined, { monsters: [monster], creaturesOnly: true, quantile: riskQuantile(persona) });
  return danger.status > 0 || danger.upper >= player.hp * (0.55 + 0.3 * drive(persona));
}

/** One blow of this share of maximum hit points, or twice it in all since the plan began, sends the decision back to the model. */
const DAMAGE_SHARE_REDECIDE = 0.1;
/** How much heavier melee sits for a caster with no mana for its attack spells, against a creature that hurts on touch or that it cannot kill quickly. */
const MANA_STRANDED_MELEE = 3;
/** Cut timers above these are a bad cut and a nasty cut; a bad cut or worse does not close by itself. */
const BAD_CUT = 25;
const NASTY_CUT = 50;
/** Decisions an awake creature must stay on one grid to count as one that does not move. */
const STATIONARY_DECISIONS = 3;
/** Breeders of one kind in sight that make leaving the level worth offering. */
export const SWARM_LEAVE = 4;
/** The same, for a kind of breeder that has already killed or nearly killed one of the line. */
export const SWARM_LEAVE_DREADED = 3;
/** The version of the questions and their wording. Raise it when a question, an option's text or the state's shape changes, so no stored answer to the old questions is reused. */
export const QUESTION_PACK_VERSION = 2;

/** The version of the rules that turn an answer into a plan. Raise it when the offers, the gates or the builds change what an answer means. */
export const GOAL_POLICY_VERSION = 5;

/** The key a model's answer is stored and reused under: the model, the question pack, the state as sent and the goal policy. */
export function answerKeyOf(model: string | null, hash: string): string {
  return `${model ?? "unknown model"}|questions ${String(QUESTION_PACK_VERSION)}|${hash}|policy ${String(GOAL_POLICY_VERSION)}`;
}

/** Commands in a row that pass no game time before an errand is given up as refused. */
const REFUSED_COMMANDS = 3;
/** Game turns (five player turns at normal speed) for which Squire repeats the model's last answer if nothing has changed. */
const SAME_SITUATION_TURNS = 50;
/** The most risk a lone option can carry for Squire to take it without asking, when there is no persona to set a ceiling. */
const FORCED_RISK = 0.3;
/** Upkeep Squire does on its own when nothing awake is in sight, first to last. */
const ROUTINE: readonly Goal[] = ["eat", "wear", "detect", "study", "rest", "wait"];

/** Whether a routine wait has other options beside it that are not upkeep. */
function waitCompetes(offers: readonly Offer[]): boolean {
  return offers.some((o) => o.goal === "wait" && o.routine === true) && offers.some((o) => o.goal !== "wait" && o.routine !== true);
}
const SURVIVAL_GOALS: ReadonlySet<Goal> = new Set(["swing_unseen", "cast_area", "unseen_staff", "unseen_wand", "unseen_rod", "step_aside", "descend", "fight", "shoot", "throw_oil", "aim_wand", "cast_attack", "heal", "cast_heal", "device", "phase", "cast_escape", "teleport", "teleport_level", "teleport_other", "break_sight", "retreat", "leave_level", "take_position", "quaff_unknown", "read_unknown"]);

/**
 * What Squire may do to look after itself while it runs an errand from the
 * errand menu: every survival option, plus eating, resting, waiting out a
 * condition and the defensive upkeep. Nothing here goes off on business of its
 * own, so the errand is still the errand when the danger has passed.
 */
export const SAFETY_GOALS: ReadonlySet<Goal> = new Set<Goal>([...SURVIVAL_GOALS, "endure", "eat", "rest", "wait", "buff", "resist", "see_invisible", "close_door"]);
/** How far Squire will walk to take a defensible square. Beyond it, the route check and the persona's patience would not pay back. */
const TAKE_POSITION_REACH = 3;
/** The most actions a walk out of a creature's sight may take. */
const SIGHT_BREAK_REACH = 2;
/** The minimum number of impassable cardinal neighbours a square must have to count as a choke point. */
const TAKE_POSITION_MIN_WALLS = 2;
/** Awake creatures in sight that count as a group. */
const TAKE_POSITION_GROUP_SIZE = 2;
/** Goals that read a scroll or book or cast a spell. The game refuses these while the character is blind, confused or in the dark. */
const READS: ReadonlySet<Goal> = new Set<Goal>(["cast_attack", "cast_heal", "cast_escape", "study", "detect", "recall_town", "recall_dungeon", "deep_descent", "teleport_level", "read_unknown", "identify"]);
/** How long a refused goal stays out if nothing else changes, in game turns. After that it gets another try, in case the cause has passed. */
function refusalHold(view: AgentView, persona: Persona | null): number {
  return turnsPerAction(view.player().speed) * stuckThresholds(persona).repeat;
}
/** Plans for one goal that may start on the same game turn before the goal is left out until time passes. */
export const SAME_TURN_PLANS = 3;

/**
 * Rules of the game the model needs for this decision, in a few plain lines.
 * Only lasting strategy belongs here: recall, gear, study and detection are
 * offered by code that already knows when they apply.
 */
const HANDBOOK: readonly string[] = Object.freeze([
  "Killing creatures earns experience, and experience makes the character stronger.",
  "Going deeper too early is a common way to die, but waking a sleeping creature just to clear a level is not worth the risk; once a level has nothing safe left to do, the stairs are the way on.",
  "Resting with an awake creature in sight gets interrupted. When the character could die before its next useful action, getting away matters more than dealing damage.",
  "Healing potions are worth drinking before hit points get too low to survive one more round. Phase Door jumps a short random distance, Teleportation moves far across the same level, Teleport Level leaves the level, and Teleport Other sends one creature far away instead. A creature that cannot see the character cannot cast at it or shoot it, so a corner between them buys time.",
  "Missiles, thrown oil, wands and attack spells hurt a creature before it can reach the character.",
  "A mage under level 10 dies fast in melee; Magic Missile or a flask of oil thrown from a few steps away kills most early creatures before they arrive.",
  "Worm masses, lice and giant white mice split in two every few turns, so a room of them grows faster than a level 5 character can kill it; taking the nearest stairs leaves every one of them behind.",
  "While the character is afraid, the game refuses every melee blow without using a turn, but arrows, spells and wands still hit.",
]);

/** One option offered to the model. */
export interface Offer {
  readonly goal: Goal;
  readonly action?: ActionBinding;
  readonly forecast?: TacticalAlternative;
  /** What the option does, as the model reads it. */
  readonly criteria: string;
  /** Relative risk score from 0 to 1; this is not a calibrated death probability. */
  readonly risk: number;
  /** Upkeep that is safe to do without asking the model. */
  readonly routine?: true;
  /** The ranked aim this offer serves, if any. */
  readonly aim?: AimTag;
  /** HP left under the conservative next-action bound, when this action has one. */
  readonly survival?: number;
  readonly uncertain?: true;
  /** Preparation the next level asks for that the character lacks, on a descent the model may still take. */
  readonly gaps?: readonly string[];
  /** How far the option gets toward what it is for, 0 to 1: a kill, a heal to full, a clean break from the fight. */
  readonly progress?: number;
  /** What it uses up: 0 for nothing, about 1 for one consumable, more for a scarce or last one. */
  readonly cost?: number;
  /** The cost in a few words, for the option's purpose clause. */
  readonly costNote?: string;
}

/** How the persona bent one decision, kept for the decision log. */
export interface PersonaTrace {
  readonly best: Readonly<Record<string, number>>;
  readonly inCharacter: Readonly<Record<string, number>> | null;
  readonly blended: Readonly<Record<string, number>>;
  readonly strength: number;
  /** Options the safety floor took away. */
  readonly removed: readonly string[];
  /** What the best-move answer alone would have picked. */
  readonly advice: string;
  readonly pick: string;
  /** Set when a quirk decided instead of the model. */
  readonly quirk?: string;
}

/** The facts one decision is made from. */
export interface GoalDigest {
  readonly depth: number;
  readonly offers: readonly Offer[];
  readonly audit?: string;
  /** Awake creatures that were not in sight at the previous decision. */
  readonly newCreatures: number;
  /** A short form of the situation, to recognise it at the next decision. */
  readonly situation?: string;
  /** Why Squire decided without the model, when it did. */
  readonly reflex?: string;
  /** The facts the request state was compiled from, by layer, when the model was asked. */
  readonly layers?: DecisionContext;
  /** Hash of the request state, to match a log record to the exact state. */
  readonly stateHash?: string;
  readonly requestTokens?: number;
  /** The answer's cache key (`answerKeyOf`), once a model has answered this question. */
  answerKey?: string;
  /** Filled in by `choose`. */
  trace?: PersonaTrace;
  /** The readiness answer and the persona's threshold, when a descent with gaps was offered. */
  readiness?: { readonly p: number | null; readonly threshold: number };
  /**
   * Set by `choose` when the model picked none of the offers in danger: the
   * survival goal Squire ran instead.
   */
  fallback?: Goal;
  /** The escape gate, its band and the options pruned before asking, when the tactical pack was asked. */
  pack?: PackRecord;
  /** A loop found before this decision, and the tactic the re-plan was told had failed. */
  loop?: LoopFinding & { fellBack?: boolean };
  /** The Law to Chaos draw behind the pick, when one was made. Kept for the decision log, never sent. */
  chaos?: ChaosRecord;
  /** The goal gate's price for the pick and whether it would act or did, when the pick cost more than a safer option of its class. Kept for the decision log, never sent. */
  regret?: RegretRecord;
  /** The candidates, their costs and the one draw behind the pick, when the shared decision policy made it. Kept locally, never sent. */
  decision?: DecisionSheet;
  /** The same candidates before one is picked, waiting for an answer or for Squire's own odds. */
  readonly open?: OpenDecision;
}

/** Everything one decision under the open policy is made from, fixed when the question is asked. */
export interface OpenDecision {
  readonly frame: string;
  readonly number: number;
  readonly turn: number;
  readonly candidates: readonly Candidate[];
  readonly excluded: DecisionSheet["excluded"];
  readonly circumstance: Circumstance;
  readonly inSight: readonly string[];
  readonly hpShare: number;
  readonly newCreatures: number;
  readonly pressure: number;
}

function withoutDescent<T extends Readonly<Record<string, number>>>(dist: T): Record<string, number> {
  return Object.fromEntries(Object.entries(dist).filter(([goal]) => goal !== "descend"));
}

function withoutHeld(dist: Record<string, number>, held: boolean): Record<string, number> {
  return held ? withoutDescent(dist) : dist;
}

/** The yes-or-no question asked when the way down is open but the character is not fully prepared. */
/* The birth rules each goal can run into, named in that option's purpose when the character was made with them. */
const GOAL_BIRTH: Readonly<Partial<Record<Goal, readonly BirthRule[]>>> = {
  descend: ["connect_stairs", "force_descend"],
  leave_level: ["connect_stairs", "force_descend"],
  deep_descent: ["force_descend"],
  recall_town: ["no_recall"],
  recall_dungeon: ["no_recall"],
  shop: ["no_selling"],
};

/** The readiness question, with the level and the missing preparation named in it. */
function readyToDescend(depth: number, gaps: readonly string[]): NoulQuestion {
  const next = depth + 1;
  return {
    type: "noul",
    instructions: `The character is on dungeon level ${String(depth)} (${depthBand(depth)}) and could go down to level ${String(next)} (${depthBand(next)}), but it lacks: ${gaps.join("; ")}. Is it ready to go down anyway?`,
    criteria: READY_CRITERIA,
  };
}

const READY_CRITERIA: NoulQuestion["criteria"] = {
    true: "Its level, health, escapes and supplies cover what the next level is likely to throw at it, so the gaps are an acceptable risk.",
    false: "The gaps could get it killed on the next level; it should gain experience or supplies first.",
};

export interface GoalPlannerOptions {
  /**
   * `open` offers every legal option on the first dungeon levels, prices the
   * rest and draws once. `legacy`, the default, keeps the earlier rules at every
   * depth, so the two can be replayed side by side.
   */
  readonly policy?: DecisionPolicy;
  /** Who weighs the persona when a model answers under the open policy. `model` unless set. The other side never does. */
  readonly personaOwner?: Owner;
  /** Names the character's own random stream, so a decision can be drawn again. Without it draws come from `rng`. */
  readonly seed?: () => string;
  /** What the character and its family remember going badly. */
  readonly experience?: () => readonly Experience[];
  readonly kills?: () => number;
  readonly cfg: SquireCfg;
  readonly now?: () => number;
  /** Shared with goal reviews so every decision reads the same progress record. */
  readonly decisionMemory?: DecisionMemory;
  /** The ranked aims and town-trip gate. Without it no aim steers anything. */
  readonly strategy?: () => Steering;
  /** Why the persona chose to head home before the supply margin forced it, or null. */
  readonly townCall?: () => string | RestockPlan | null;
  /** The buying order the persona chose for this town visit, or null for the fixed order. */
  readonly purchaseOrder?: () => readonly PurchaseKind[] | null;
  /** The player's orders and standing instructions. Without it none weigh on a decision. */
  readonly orders?: Orders;
  /** The game's birth options, for the manual. */
  readonly birthOptions?: () => readonly BirthOption[];
  readonly terrain: Terrain;
  readonly speedEnergy?: SpeedEnergy;
  readonly log: (message: string) => void;
  /**
   * The character's persona, or a getter for it so drift during a run reaches
   * the next decision. Without one, Squire asks only for the best move.
   */
  readonly persona?: Persona | null | (() => Persona | null);
  /** Lesson lines relevant to this moment, from the character and its ancestors. */
  readonly lessons?: (view: AgentView) => readonly string[];
  /** Kinds of creature that killed or nearly killed one of this character's line. */
  readonly dreaded?: () => ReadonlySet<string>;
  /** The heir's hatred and fear toward the creatures that killed its ancestors. */
  readonly grudges?: () => readonly Feeling[];
  readonly flourishes?: () => Flourishes;
  /** The family's cross-generation record. Used for cursed-ground nudges. */
  readonly familyFlourishes?: () => FamilyFlourishes | null;
  /** Rescale the best-move answer from past outcomes. Never applied to the in-character answer. */
  readonly calibrate?: (probs: Readonly<Record<string, number>>) => Record<string, number>;
  /** Random draws for persona volatility and quirks. */
  readonly rng?: () => number;
  /** Most tokens of persona backstory one decision may carry, from the backend's budget. */
  readonly backstoryTokens?: number;
  /** The most tokens the request state may carry before whole layers are left out. */
  readonly stateTokens?: number;
  /** An answer under this confidence is not taken at face value when the escape question went out with it. CONFIDENCE_FLOOR if unset. Pass a function to have it checked at every answer, which matters when the player switches servers mid-run. */
  readonly confidenceFloor?: number | (() => number);
  /** How the goal gate treats a pick that costs more than a safer option of its class: `off`, `shadow` (price and log it, change nothing) or `acting` (take the safer option when the answer is under the price). `shadow` if unset. A function is checked at every answer. */
  readonly goalGate?: GoalGateMode | (() => GoalGateMode);
  /** Whether to skip the model for forced, routine and unchanged moments. On unless set to false. */
  readonly reflex?: boolean;
  /** Whether Law to Chaos may draw the final pick. On unless set to false, which always takes the top option. */
  readonly chaos?: boolean;
  /** How Law to Chaos draws: smooth sampling unless set to the bounded roll. */
  readonly chaosMethod?: ChaosMethod;
  /** The only goals that may be offered, or null for all of them. An errand narrows the choice to looking after the character. */
  readonly focus?: () => ReadonlySet<Goal> | null;
}

/** A plan that owns a watcher, so `trigger` can ask it. */
interface WatchedPlan extends Plan {
  readonly watcher: Watcher;
  readonly checkedExit?: boolean;
}

/** Travel that runs without asking the model: which interrupts apply, and where it is heading. */
interface TravelRoute {
  readonly mode: TravelMode;
  readonly destinations?: readonly Loc[];
  readonly target?: Loc;
}

/** What the last command should have changed, read back before the next step. */
interface Expected {
  readonly code: string;
  readonly turn: number;
  readonly depth: number;
  readonly grid: Loc;
  /** A walk onto open ground with no creature in the way, which must move the character. */
  readonly walks: boolean;
  /** The objects underfoot before a pickup. */
  readonly underfoot: number;
}

/** The danger as it stood when a command that can change it was issued. */
interface DangerMark {
  readonly health: number;
  readonly status: readonly string[];
  readonly awake: ReadonlySet<number>;
  /** The creature the command was aimed at, which the command itself may wake. */
  readonly struck: number | null;
}

interface Situation {
  /** Forecasts and exclusions read the same for every persona. */
  readonly open?: true;
  readonly persona?: Persona | null;
  readonly view: AgentView;
  readonly pack: Pack;
  readonly awake: readonly MonsterView[];
  readonly target: MonsterView | null;
  /** The worst awake threat band in sight, or -1 when nothing awake is in sight. */
  readonly worst: number;
  /** Kinds of creature this character's line has learned to fear. */
  readonly dreaded: ReadonlySet<string>;
  /** Awake creatures that have stayed on one grid across several decisions. */
  readonly stationary: ReadonlySet<number>;
  /** The biggest group of one kind of breeder in sight, or null when there is none. */
  readonly swarm: { readonly race: string; readonly count: number } | null;
  /** Whether that group is big enough to leave the level over. */
  readonly swarming: boolean;
  readonly hpShare: number;
  readonly threats: readonly MonsterView[];
  readonly breederExit?: boolean;
  readonly depthMinutes?: number;
  readonly earlyStair?: boolean;
  readonly observedDamage?: ReadonlyMap<string, number>;
  readonly unseenDamage: number;
  readonly unseenHit?: UnseenHit;
  readonly lastSeen: ReadonlyMap<number, number>;
  readonly terrain?: Terrain;
  readonly speedEnergy?: SpeedEnergy;
  /** Kinds of creature that have cost the character turns it could not act in. */
  readonly disablers: ReadonlySet<string>;
  /** Town grids the character has stood on during this visit, when it is in town. */
  readonly townWalked?: ReadonlySet<string>;
  readonly hunting?: number;
  readonly training?: AttackOutcome;
}

/** The biggest group of one kind of breeding creature in sight. */
export function swarmOf(monsters: readonly MonsterView[]): { race: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const m of monsters) {
    if (m.visible && m.raceFlags.includes("MULTIPLY")) counts.set(m.race, (counts.get(m.race) ?? 0) + 1);
  }
  let best: { race: string; count: number } | null = null;
  for (const [race, count] of counts) if (best === null || count > best.count) best = { race, count };
  return best;
}

/**
 * Whether the awake creatures in sight are worth taking a defensible square over
 * for: a creature that splits, one that breathes or summons, or a group that
 * arrives together. A single easy melee fighter is not, since a stand-and-fight
 * leaves no room for a positional read. A summoner is read from its known
 * spell flags or its recall, and a breather from the recall, matching how the
 * resist offer reads one.
 */
function hardContactGroup(s: Situation): boolean {
  if (s.swarm !== null || s.awake.length >= TAKE_POSITION_GROUP_SIZE) return true;
  const recall = s.view.monsterRecall;
  for (const m of s.awake) {
    if (knownSpellFlags(s.view, m).some((flag) => flag.startsWith("S_"))) return true;
    const lore = recall?.call(s.view, m.raceIndex);
    if (lore !== null && lore !== undefined && (/\bbreathe\b/i.test(lore.text) || /\bsummon/i.test(lore.text))) return true;
  }
  return false;
}

/**
 * The creature the attack options aim at. An awake creature that can hurt the
 * character and will come after it matters most, then any awake one that can
 * hurt it, then any awake one, and a sleeper only when nothing is awake. Within
 * each tier the nearest wins, as an errand's target does.
 */
function targetOf(view: AgentView, stationary: ReadonlySet<number>, harmless?: (monster: MonsterView) => boolean): MonsterView | null {
  const at = view.player().grid;
  const monsters = view.monsters();
  const stays = (m: MonsterView) => neverMoves(view, m) || stationary.has(m.id) && steps(at, m.grid) > 1;
  const tiers: readonly ((m: MonsterView) => boolean)[] = [
    (m) => !m.asleep && harmless?.(m) !== true && !stays(m),
    (m) => !m.asleep && harmless?.(m) !== true,
    (m) => !m.asleep,
    (m) => m.asleep && m.level <= view.player().level && !m.raceFlags.some((flag) => flag === "UNIQUE" || flag === "MULTIPLY"),
    () => true,
  ];
  for (const tier of tiers) {
    const target = pickTarget(monsters.filter(tier), at, { wakeSleepers: true, reach: AUTOFIGHT_REACH });
    if (target !== null) return target;
  }
  return null;
}

/**
 * Whether a blow from this creature can leave the character unable to act: it
 * has already cost the character turns, or its memory or its kind is known to
 * paralyse and nothing worn gives Free Action. A floating eye's gaze is the
 * best known case, and every player learns its name before its memory.
 */
function disables(s: Situation, monster: MonsterView): boolean {
  if (s.view.player().objectFlags.includes("FREE_ACT")) return false;
  if (s.disablers.has(monster.race)) return true;
  return /\bfloating eye\b/i.test(monster.race) || /\bparaly[sz]/i.test(s.view.monsterRecall?.(monster.raceIndex)?.text ?? "");
}

/** Weak characters cannot afford stationary melee, and unknown blows or paralysis remain unsafe at higher levels. */
function meleeBarred(s: Situation, monster: MonsterView): boolean {
  if (disables(s, monster)) return true;
  const confuses = monster.knownCombat?.blows.some((blow) => blow.effect === "CONFUSE") === true || /\b(?:spores?|hit|touch|bite|claw|gaze)[^.()]*\bconfus\w*/i.test(s.view.monsterRecall?.(monster.raceIndex)?.text ?? "");
  if (confuses && !s.view.player().objectFlags.includes("PROT_CONF")) {
    const melee = attackOptions(s.view, monster, "fight", combatContext(s))[0];
    if (melee === undefined || !killsQuickly(monster, melee, 1 + 2 * descentPolicy(s.persona ?? null).appetite)) return true;
  }
  return neverMoves(s.view, monster) && (s.view.player().level <= 5 || !/\(\d+d\d+/.test(s.view.monsterRecall?.(monster.raceIndex)?.text ?? ""));
}

function situationOf(view: AgentView, dreaded: ReadonlySet<string> = new Set(), stationary: ReadonlySet<number> = new Set(), remembered: readonly MonsterView[] = [], unseenDamage = 0, terrain?: Terrain, speedEnergy?: SpeedEnergy, harmless?: (monster: MonsterView) => boolean, disablers: ReadonlySet<string> = new Set()): Situation {
  const player = view.player();
  const monsters = view.monsters();
  /* A creature that cannot hurt the character is still a target, but not a
   * reason to back away or to put off resting. */
  const awake = awakeInSight(monsters).filter((monster) => harmless?.(monster) !== true);
  const townContact = player.depth === 0 ? awake.filter((monster) => steps(monster.grid, player.grid) === 1) : [];
  /* A nearby bystander can share the blame for a hit until lore identifies the attacker. */
  const threat = townContact.length < 2 ? undefined : townContact.map((monster) => {
    const loss = incomingDamage(view, player.grid, 1, terrain, { monsters: [monster], creaturesOnly: true, ...(speedEnergy === undefined ? {} : { energy: speedEnergy }) });
    return { monster, loss };
  }).filter(({ loss }) => loss.uncertainty === 0 && (loss.damage > 0 || loss.status > 0))
    .sort((a, b) => b.loss.status - a.loss.status || b.loss.damage - a.loss.damage)[0]?.monster;
  const target = threat ?? targetOf(view, stationary, harmless);
  const worst = awake.reduce((max, m) => Math.max(max, assessThreat(m, player, awake, view, dreaded, terrain, speedEnergy).band), -1);
  const swarm = swarmOf(monsters);
  return {
    dreaded,
    stationary,
    swarm,
    swarming: player.level <= 5 && awake.filter((monster) => monster.raceFlags.includes("MULTIPLY")).length >= 3 || swarm !== null && swarm.count >= (dreaded.has(swarm.race) ? SWARM_LEAVE_DREADED : SWARM_LEAVE),
    view,
    pack: readPack(view),
    awake,
    target,
    worst,
    hpShare: player.maxHp > 0 ? player.hp / player.maxHp : 1,
    threats: [...monsters.filter((m) => m.visible && harmless?.(m) !== true), ...remembered.filter((m) => harmless?.(m) !== true && !monsters.some((other) => other.visible && other.id === m.id))],
    unseenDamage,
    lastSeen: new Map(),
    disablers,
    ...(terrain === undefined ? {} : { terrain }),
    ...(speedEnergy === undefined ? {} : { speedEnergy }),
  };
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

/** The death risk of standing in a fight at the current health. */
/**
 * More awake creatures close by means more attacks for every action the
 * character takes. Each one within five steps past the first adds a fifth, up
 * to nearly double.
 */
export interface CreatureLine {
  readonly race: string;
  readonly band: string;
  readonly capability?: string;
  readonly away: number;
  readonly tags: string;
}

/**
 * Fold creatures of one kind, threat and state into one entry with a count and
 * the nearest distance, so a room of 27 worm masses reads as one line.
 */
export function groupLines(lines: readonly CreatureLine[]): string {
  const groups = new Map<string, CreatureLine[]>();
  for (const line of lines) {
    const key = `${line.race}|${line.capability ?? ""}|${line.band}|${line.tags}`;
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  return [...groups.values()].map((group) => {
    const first = group[0]!;
    const nearest = Math.min(...group.map((g) => g.away));
    const tags = first.tags === "" ? "" : `, ${first.tags}`;
    const rating = first.capability === undefined ? first.band : `${first.capability}, ${first.band}`;
    return group.length === 1
      ? `${first.race}: ${rating}, ${String(nearest)} steps away (${stepsBand(nearest)})${tags}`
      : `${String(group.length)} ${first.race} (${countBand(group.length)}): ${rating} each, the nearest ${String(nearest)} steps away (${stepsBand(nearest)})${tags}`;
  }).join("; ");
}

/**
 * Poison and bleeding cost hit points every turn with no creature near, so the
 * model is told the damage is not a new attack.
 */
function statusOf(view: AgentView, readable: boolean): string {
  const p = view.player();
  const s = p.status;
  /* Each effect is named with what it stops or costs, since the model knows
   * nothing of the game beyond what it is told. */
  const lines = [
    s.paralyzed > 0 ? "Paralyzed, so it cannot act until this wears off." : "",
    s.afraid > 0 ? "Afraid, so it cannot attack in melee, though it can still shoot, throw and cast." : "",
    s.confused > 0 ? "Confused, so it cannot read scrolls or cast spells, and a step may go in a random direction." : "",
    s.blind > 0 ? "Blind, so it cannot read scrolls, cast spells or see monsters." : "",
    !readable && s.blind === 0 && s.confused === 0 ? "Too dark here to read scrolls or cast spells." : "",
    s.stun > 0 ? "Stunned, so its attacks miss more often and its spells fail more often." : "",
    s.poisoned > 0 ? "Poisoned, losing a few hit points each turn." : "",
    s.cut > 0 ? "Bleeding, losing hit points each turn until the cut heals or is cured." : "",
    p.speed < 110 ? "Slowed, so monsters get more turns than it does." : "",
    p.speed > 110 ? "Hasted, so it gets more turns than monsters of normal speed." : "",
  ].filter((line) => line !== "");
  return lines.length === 0 ? "No status effects." : lines.join(" ");
}

/**
 * Three or more of one kind in sight is how breeders look: worm masses, lice,
 * giant white mice. Killing them one by one can go on forever while more
 * arrive, and leaving the level ends it.
 */
function swarmNote(seen: readonly { readonly race: string }[]): { swarm?: string } {
  const counts = new Map<string, number>();
  for (const m of seen) counts.set(m.race, (counts.get(m.race) ?? 0) + 1);
  const many = [...counts].filter(([, n]) => n >= 3).map(([race, n]) => `${String(n)} ${race} (${countBand(n)})`);
  return many.length === 0 ? {} : { swarm: `${many.join(" and ")} in sight. More of one kind can keep coming, so fighting them all may not end; leaving the level does.` };
}

function exposure(s: Situation): number {
  const incoming = damageFor(s);
  return damageRisk(incoming.damage, s.view.player().hp);
}

function damageRisk(damage: number, hp: number): number {
  return damage === 0 ? 0.01 : damage >= hp ? 1 : clamp01(0.02 + damage / Math.max(1, hp) * 0.6);
}

function damageFor(s: Situation, at: Loc = s.view.player().grid, actions = 1, terrain?: Terrain, openedDoor?: Loc) {
  return incomingDamage(s.view, at, actions, terrain ?? s.terrain, { ...combatContext(s).facts, ...(openedDoor === undefined ? {} : { openedDoor }) });
}

/**
 * Damage from creatures alone, seen or unseen. Poison and cuts are left out:
 * walking away does not change them, so they must not hold back a walk to the
 * stairs or a cure.
 */
function creatureDamageFor(s: Situation, at: Loc, terrain: Terrain): number {
  return incomingDamage(s.view, at, 1, terrain, { ...combatContext(s).facts, creaturesOnly: true }).damage;
}

function travelExclusion(s: Situation, terrain: Terrain, goal: Goal): string | null {
  if (!walksIntoDeath(s, terrain, goal)) return null;
  const player = s.view.player();
  if ((goal === "explore" || goal === "fetch") && player.depth > 0 && player.level <= 10 &&
    (player.hp < player.maxHp && safeRecovery(s, terrain) || player.status.confused > 0 || player.status.blind > 0)) return "recovery or impaired movement preconditions";
  return "forecast requires combat or escape before travel";
}

/** Whose caution sets how bad a forecast looks. Under the open policy it is nobody's: a trait bends the odds and not the facts. */
function forecaster(s: Situation): Persona | null { return s.open === true ? null : s.persona ?? null; }

function combatContext(s: Situation): AttackContext {
  return { ...(s.terrain === undefined ? {} : { terrain: s.terrain }), facts: { quantile: riskQuantile(forecaster(s)), memoryTurns: threatMemoryTurns(forecaster(s), s.view.player().speed, s.speedEnergy), ...(s.observedDamage === undefined ? {} : { observedDamage: s.observedDamage }), monsters: s.threats, unseenDamage: s.unseenDamage, ...(s.unseenHit === undefined ? {} : { unseenHit: s.unseenHit }), lastSeen: s.lastSeen, ...(s.speedEnergy === undefined ? {} : { energy: s.speedEnergy }) } };
}

/**
 * Whether what can keep up with the character would spend the loss budget over
 * the four actions a price looks ahead. Walking leaves a slower creature behind
 * and only turns the character's back on these, so a search earns no head start.
 */
function outpacesSearch(s: Situation, terrain: Terrain): boolean {
  const player = s.view.player();
  const followers = s.threats.filter((monster) => !monster.asleep && monster.speed >= player.speed && !neverMoves(s.view, monster));
  if (followers.length === 0) return false;
  const chase = incomingDamage(s.view, player.grid, 4, terrain, { ...combatContext(s).facts, monsters: followers, creaturesOnly: true });
  return chase.status > 0 || chase.damage > player.hp * descentPolicy(forecaster(s)).risk;
}

/**
 * Text such as " for about 7 damage (under a quarter of its health) when it
 * lands", put after a throw or a cast so the two compare directly.
 */
function hitFor(attack: AttackOutcome, target: MonsterView): string {
  if (attack.damage === null) return "";
  const damage = Math.round(attack.damage * 10) / 10;
  return ` for about ${String(damage)} damage (${targetShare(damage, target.hp)}) when it lands`;
}

function combatOptions(s: Situation, kind: AttackOutcome["kind"], frame?: TacticalFrame): AttackOutcome[] {
  if (s.target === null) return [];
  const options = attackOptions(s.view, s.target, kind, combatContext(s));
  if (frame === undefined || options.length < 2) return options;
  return options.map((attack) => ({ attack, forecast: forecastFight(frame, s.target!, attack) })).sort((a, b) =>
    Number(b.forecast.viable) - Number(a.forecast.viable) || a.forecast.actions - b.forecast.actions || b.forecast.after - a.forecast.after).map((candidate) => candidate.attack);
}

/** The recall says the creature's blow is a touch, which reaches the character as it closes in. */
function hurtsOnTouch(view: AgentView, monster: MonsterView): boolean {
  return /\btouch/i.test(view.monsterRecall?.(monster.raceIndex)?.text ?? "");
}

/** Whether the melee could kill the target within two blows. */
function killsQuickly(target: MonsterView, melee: AttackOutcome, actions = 2): boolean {
  if (melee.kill) return true;
  return melee.damage !== null && melee.damage * (1 - melee.failure) * actions >= targetHp(target).high;
}

function safeRecovery(s: Situation, terrain: Terrain): boolean {
  const player = s.view.player();
  if (player.status.poisoned > 0 || player.status.cut > 0 || hungry(s.view) || standingOnHarm(s.view, terrain, player.grid)) return false;
  const incoming = damageFor(s, player.grid, 2, terrain);
  return incoming.damage === 0 && incoming.status === 0 && s.unseenDamage === 0 && !s.threats.some((m) => {
    if (neverMoves(s.view, m) && !m.raceFlags.includes("MULTIPLY") && steps(player.grid, m.grid) > 1) return false;
    if (canMakeContact(s.view, m, player.grid, 2 + Math.ceil(4 * riskQuantile(forecaster(s))), terrain, combatContext(s).facts)) return true;
    const exposure = incomingDamage(s.view, player.grid, 4, terrain, { ...combatContext(s).facts, monsters: [m], creaturesOnly: true });
    return exposure.damage > 0 || exposure.status > 0;
  });
}

function closeDoorStep(s: Situation, terrain: Terrain): Loc | null {
  const view = s.view;
  const player = view.player();
  const incoming = damageFor(s, player.grid, 1, terrain);
  if (player.status.blind > 0 || player.status.confused > 0 || incoming.damage >= player.hp || incoming.status > 0) return null;
  const before = damageFor(s, player.grid, 2, terrain);
  for (const at of neighbours(player.grid)) {
    const cell = view.cell(at.x, at.y);
    if (cell === null || !cell.known || !cell.passable || !terrain.isOpenDoor?.(cell.feat) || cell.monster > 0 || cell.trap || view.monsters().some((monster) => key(monster.grid) === key(at))) continue;
    /* The synthetic closed cell retains opening costs and wall-passing abilities. */
    const closedView: AgentView = { ...view, cell: (x, y) => x === at.x && y === at.y ? { ...cell, feat: -2, passable: false } : view.cell(x, y) };
    const closedTerrain: Terrain = { ...terrain, isClosedDoor: (feat) => feat === -2 || terrain.isClosedDoor(feat) };
    const after = damageFor({ ...s, view: closedView }, player.grid, 2, closedTerrain);
    const field = flowFrom({ goals: knownStairs(closedView, closedTerrain), canEnter: (grid) => key(grid) !== key(at) && isRoutable(closedView, closedTerrain, grid) });
    if (after.damage < before.damage && after.status <= before.status && Number.isFinite(field.distance(player.grid)) && leaveStep({ ...s, view: closedView }, closedTerrain) !== null) return at;
  }
  return null;
}

interface EscapeStep {
  readonly at: Loc;
  readonly damage: number;
  readonly down: boolean;
  readonly route?: readonly Loc[];
  readonly confused?: TacticalAlternative;
}

/** The route bound permits pursuit before contact and charges opening before moving. */
function escapeRoute(s: Situation, terrain: Terrain, goals: readonly Loc[]): EscapeStep | null {
  const player = s.view.player();
  const trapped = besideStationaryThreat(s.view, player.grid) && !knownStairs(s.view, terrain).some((at) => terrain.isUpStair(s.view.cell(at.x, at.y)?.feat ?? -1));
  goals = goals.filter((at) => !terrain.isDownStair(s.view.cell(at.x, at.y)?.feat ?? -1) || player.depth === 0 ||
    player.depth < 10 || trapped && key(at) === key(player.grid) ||
    !missingPreparation(s.view, player.depth + 1, null, s.depthMinutes, s.earlyStair, stairsUnderfoot(s, terrain)).some((gap) => gap.severe && (gap.kind === "level" || gap.kind === "hp")));
  if (goals.length === 0) return null;
  if (goals.some((at) => key(at) === key(player.grid))) return { at: player.grid, route: [], damage: 0, down: terrain.isDownStair(s.view.cell(player.grid.x, player.grid.y)!.feat) };
  if (player.status.confused > 0) return null;
  /* Poison and bleeding cost the same on every square. Adding them at each step
   * counted them over and over, and no first step ever looked better than
   * standing still, so a poisoned character with nothing in sight never found
   * the stairs. They are counted once, for the whole walk. */
  const ailments = new Map<number, number>();
  const fields = new Map<string, ReturnType<typeof damageField>>();
  const ailment = (actions: number) => {
    let damage = ailments.get(actions);
    if (damage === undefined) {
      damage = incomingDamage(s.view, player.grid, actions, terrain, { monsters: [], ...(s.speedEnergy === undefined ? {} : { energy: s.speedEnergy }) }).damage;
      ailments.set(actions, damage);
    }
    return damage;
  };
  const threat = (at: Loc, actions: number, door?: Loc) => {
    const cacheKey = `${actions}:${door === undefined ? "" : key(door)}`;
    let field = fields.get(cacheKey);
    if (field === undefined) {
      field = damageField(s.view, actions, terrain, { ...combatContext(s).facts, ...(door === undefined ? {} : { openedDoor: door }) });
      fields.set(cacheKey, field);
    }
    return Math.max(0, field.at(at).damage - ailment(actions));
  };
  const queue: { at: Loc; elapsed: number; first: Loc; damage: number; route: readonly Loc[] }[] = [{ at: player.grid, elapsed: 0, first: player.grid, damage: 0, route: [] }];
  const visited = new Map<string, number>([[key(player.grid), 0]]);
  for (let head = 0; head < queue.length && head < 4000; head += 1) {
    const here = queue[head]!;
    for (const at of neighbours(here.at)) {
      if (!isWalkable(s.view, terrain, at)) continue;
      const door = isClosedDoor(s.view, terrain, at);
      const elapsed = here.elapsed + (door ? 2 : 1);
      if (elapsed >= (visited.get(key(at)) ?? Infinity)) continue;
      const damage = here.damage + threat(at, elapsed, door ? at : undefined) + (door ? threat(here.at, here.elapsed + 1, at) : 0);
      if (damage + ailment(elapsed) >= player.hp && damage + ailment(elapsed) > 0) continue;
      const first = here.elapsed === 0 ? at : here.first;
      if (here.elapsed === 0 && !(player.level <= 5 && player.hp < player.maxHp * 0.6) && threat(player.grid, 1) > 0 && damage > threat(player.grid, 1) * (player.level < 35 ? 0.8 : 0.6)) continue;
      const goal = goals.find((grid) => key(grid) === key(at));
      if (goal !== undefined) return { at: first, route: [...here.route, at], damage: damage + ailment(elapsed), down: terrain.isDownStair(s.view.cell(goal.x, goal.y)!.feat) };
      visited.set(key(at), elapsed);
      queue.push({ at, elapsed, first, damage, route: [...here.route, at] });
    }
  }
  return null;
}

function leaveStep(s: Situation, terrain: Terrain): EscapeStep | null {
  if (s.view.player().depth === 0) return null;
  const at = s.view.player().grid;
  if (terrain.isUpStair(s.view.cell(at.x, at.y)?.feat ?? -1) && (s.awake.length > 0 || s.unseenDamage > 0)) return escapeRoute(s, terrain, [at]);
  if (s.view.player().depth >= 10 && missingPreparation(s.view, s.view.player().depth + 1, s.persona ?? null, s.depthMinutes, s.earlyStair, stairsUnderfoot(s, terrain)).length > 0) {
    return escapeRoute(s, terrain, knownStairs(s.view, terrain).filter((at) => terrain.isUpStair(s.view.cell(at.x, at.y)!.feat)));
  }
  return escapeRoute(s, terrain, knownDownStairs(s.view, terrain)) ?? escapeRoute(s, terrain, knownStairs(s.view, terrain));
}

function retreatStep(s: Situation, terrain: Terrain, flight: "any" | "down" | "none"): EscapeStep | null {
  if (s.view.player().status.confused > 0) {
    const player = s.view.player();
    const at = player.grid;
    const current = damageFor(s).damage;
    if (current <= player.hp * descentPolicy(s.persona ?? null).risk && damageFor(s).status === 0) return null;
    /* Confusion redirects three quarters of walks, including bumps that spend a turn. */
    const outcomes = neighbours(at).map((grid) => {
      const moves = isWalkable(s.view, terrain, grid) && !isClosedDoor(s.view, terrain, grid) && !s.view.cell(grid.x, grid.y)?.trap &&
        !s.threats.some((monster) => key(monster.grid) === key(grid));
      return { grid, moves, damage: damageFor(s, moves ? grid : at, 1, terrain).damage };
    });
    const random = outcomes.reduce((sum, outcome) => sum + outcome.damage, 0) / outcomes.length;
    const best = outcomes.filter((outcome) => outcome.moves).sort((a, b) => a.damage - b.damage)[0];
    if (best === undefined) return null;
    const expected = 0.25 * best.damage + 0.75 * random;
    if (expected >= current || expected >= player.hp) return null;
    const worst = Math.max(...outcomes.map((outcome) => outcome.damage));
    return { at: best.grid, damage: expected, down: false, confused: { meanLoss: expected, scenarioLoss: worst, after: player.hp - worst,
      actions: 1, viable: false, unknown: ["confusion", "pursuit"] } };
  }
  if (s.unseenDamage === 0 && s.awake.length > 0 && s.awake.every((monster) => neverMoves(s.view, monster)) &&
    damageFor(s, s.view.player().grid, 2, terrain).damage === 0 && damageFor(s).status === 0) return null;
  if (flight !== "none") {
    const route = escapeRoute(s, terrain, flight === "down" ? knownDownStairs(s.view, terrain) : knownStairs(s.view, terrain));
    if (route !== null) return route;
  }
  if (s.view.player().status.confused > 0 || s.awake.some((monster) => monster.raceFlags.includes("UNIQUE") && steps(s.view.player().grid, monster.grid) <= 1 &&
    monster.speed > s.view.player().speed && !neverMoves(s.view, monster) && !disables(s, monster))) return null;
  const at = s.view.player().grid;
  const threats = s.threats.filter((m) => !m.asleep).map((m) => m.grid);
  if (s.unseenHit !== undefined && s.unseenDamage > 0) threats.push(s.unseenHit.grid);
  const field = flowFrom({ goals: threats, canEnter: (grid) => isRoutable(s.view, terrain, grid) || threats.some((t) => key(t) === key(grid)) });
  const current = damageFor(s).damage;
  const safe = (grid: Loc) => {
    if (!isWalkable(s.view, terrain, grid) || s.view.cell(grid.x, grid.y)?.trap === true) return false;
    const damage = isClosedDoor(s.view, terrain, grid)
      ? Math.max(damageFor(s, at, 1, terrain, grid).damage, damageFor(s, grid, 2, terrain, grid).damage)
      : damageFor(s, grid, 1, terrain).damage;
    return damage < s.view.player().hp && (current === 0 || damage <= current * (s.view.player().level < 35 ? 0.8 : 0.6));
  };
  if (s.unseenDamage > 0) {
    const shelter = (grid: Loc) => (s.view.cell(grid.x, grid.y)?.glow === true ? 1 : 0) +
      1 / (1 + neighbours(grid).filter((next) => isRoutable(s.view, terrain, next)).length);
    const next = neighbours(at).filter((grid) => safe(grid) && !isClosedDoor(s.view, terrain, grid))
      .sort((a, b) => damageFor(s, a).damage - damageFor(s, b).damage || shelter(b) - shelter(a))[0];
    if (next !== undefined) return { at: next, damage: damageFor(s, next).damage, down: false };
  }
  const direction = stepAway(field, at, safe);
  if (direction === null) return null;
  const to = { x: at.x + direction.dx, y: at.y + direction.dy };
  return { at: to, damage: isClosedDoor(s.view, terrain, to) ? Math.max(damageFor(s, at, 1, terrain, to).damage, damageFor(s, to, 2, terrain, to).damage) : damageFor(s, to, 1, terrain).damage, down: false };
}

/**
 * "never" when every awake creature in sight is known never to move, "still"
 * when each has at least stood still for several decisions, otherwise null.
 */
function stayingPut(s: Situation): "never" | "still" | null {
  if (s.awake.length === 0) return null;
  if (s.awake.every((m) => neverMoves(s.view, m))) return "never";
  const at = s.view.player().grid;
  return s.awake.every((m) => neverMoves(s.view, m) || s.stationary.has(m.id) && steps(at, m.grid) > 1) ? "still" : null;
}

/** Goals that walk somewhere: explore, fetch, shop and descend. */
const WALKS: ReadonlySet<Goal> = new Set<Goal>(["explore", "fetch", "shop", "descend"]);

/* Errands that keep going while nothing new turns up. A creature already in
 * view that can now kill the character before its next action ends one. */
const ERRANDS: ReadonlySet<Goal> = new Set<Goal>([...WALKS, "rest", "pick_up", "drop_junk", "study", "wear", "identify", "eat"]);

/* Commands that take one action, so only these show lost turns. Runs, rests
 * and travel take many actions on their own. The game repeats a failed open,
 * tunnel or disarm by itself (a lock not yet picked, a wall still being dug),
 * so those can take many actions too; a close never repeats. A staircase ends
 * the level, and the depth check then reads no lost turns. */
const SINGLE_ACTION = new Set(["walk", "melee", "hold", "quaff", "read", "eat", "wield", "takeoff", "drop", "pickup", "aim-wand", "zap-rod", "use-staff", "activate", "fire", "throw", "cast", "study", "close", "ascend", "descend"]);

/* Commands that use up a carried object, a charge or mana, and commands that
 * change level. Each can change the danger, as can any command with a hostile
 * creature in view, so the plan reads the state again before its next step. */
const DANGER_CODES = new Set(["quaff", "read", "eat", "aim", "aim-wand", "zap-rod", "use", "use-staff", "activate", "fire", "throw", "cast", "descend", "ascend", "navigate-down", "navigate-up"]);

/* Commands that can be aimed at the current target. */
const AIMED_CODES = new Set(["aim", "aim-wand", "zap-rod", "use", "activate", "fire", "throw", "cast"]);

/* Commands that take no game time when they work, so an unchanged turn after one is not a refusal. */
const TIMELESS = new Set(["shop-buy", "shop-sell", "shop-exit", "destroy"]);

/** The gear carried, worn and quivered, by handle: what each handle named when it was read. */
function gearOf(view: AgentView): Map<number, ItemView> {
  const gear = new Map<number, ItemView>();
  const items = [...view.inventory(), ...(view.quiver?.() ?? []), ...view.equipment().filter((item): item is ItemView => item !== null)];
  for (const item of items) if (item.handle !== 0) gear.set(item.handle, { ...item });
  return gear;
}

function itemKind(item: ItemView): string {
  return item.kindKey ?? item.kindId ?? `${String(item.tval)}:${String(item.sval)}`;
}

function flavoured(item: ItemView): boolean {
  return item.aware === false || item.sval < 0 || item.kindKey?.startsWith("flavor:") === true;
}

/**
 * Why a command's target no longer exists, or null when it does. An item
 * command answers the game's item prompt with the handle the option was
 * chosen on, so that handle must still name the same kind of object; a spell
 * must still be known and affordable.
 */
function unboundTarget(command: AgentCommand, view: AgentView, chosenOn: Map<number, ItemView>): string | null {
  const args = command.args as { readonly handle?: unknown; readonly spell?: unknown; readonly tgtitem?: { readonly handle?: unknown } } | undefined;
  for (const handle of [args?.handle, args?.tgtitem?.handle]) {
    if (typeof handle !== "number" || handle === 0) continue;
    const then = chosenOn.get(handle);
    const now = gearOf(view).get(handle);
    /* Older snapshots correlate awareness by handle; API 2.1 also proves object identity. */
    const learned = then !== undefined && now !== undefined && then.tval === now.tval && flavoured(then) && now.aware === true && !flavoured(now);
    const replaced = then !== undefined && now !== undefined && (then.objectId !== undefined || now.objectId !== undefined) && then.objectId !== now.objectId;
    if (now === undefined || replaced || then !== undefined && (then.tval !== now.tval || itemKind(then) !== itemKind(now) && !learned)) return `the item it was chosen for${then === undefined ? "" : ` (${then.name ?? "item"})`} is no longer carried.`;
    chosenOn.set(handle, now);
  }
  if (command.code === "cast" && typeof args?.spell === "number") {
    const sidx = args.spell;
    const spell = view.spellbooks().flatMap((book) => book.spells).find((known) => known.sidx === sidx);
    if (spell === undefined || !spell.learned || spell.forgotten) return "the spell it was chosen for is not known now.";
    if ((view.spellInfo?.(sidx)?.mana ?? spell.mana) > view.player().sp) return `the character no longer has the mana for ${spell.name}.`;
  }
  return null;
}

/* The status effects that make the danger worse when they land. */
const DANGER_STATUS = ["blind", "confused", "afraid", "poisoned", "cut", "stun", "paralyzed"] as const;

/* Health bands from worst to best, so a fall is a lower index. */
const HEALTH_ORDER = ["near death", "badly hurt", "lightly hurt", "full"];

/* More actions than this lost after a one-action command means the character
 * could not act: paralysed, asleep or held. */
const LOST_ACTIONS = 3;

/** Routine travel must yield to contact while a staircase underfoot remains an immediate escape. */
function walksIntoDeath(s: Situation, terrain: Terrain, goal: Goal): boolean {
  if (!WALKS.has(goal)) return false;
  const player = s.view.player();
  if (s.open === true) {
    if (goal !== "shop" && (player.status.confused > 0 || player.status.blind > 0)) return true;
    if (s.threats.length === 0 || goal === "descend" && stairsUnderfoot(s, terrain)) return false;
    const contact = incomingDamage(s.view, player.grid, 2, terrain, { ...combatContext(s).facts, creaturesOnly: true });
    return contact.status > 0 || contact.damage >= player.hp;
  }
  if (player.depth > 0 && player.level <= 10 && (goal === "explore" || goal === "fetch")) {
    if (player.hp < player.maxHp && safeRecovery(s, terrain) || player.status.confused > 0 || player.status.blind > 0 ||
      s.awake.some((monster) => fleeUnique(monster, player, s.persona ?? null, s.view))) return true;
    if (s.threats.length > 0 && s.unseenDamage === 0) {
      const contact = incomingDamage(s.view, player.grid, 2, terrain, { ...combatContext(s).facts, creaturesOnly: true });
      if (player.hp - contact.damage < Math.max(2, player.maxHp * 0.1) || contact.status > 0) return true;
    }
  }
  if (goal === "explore" && s.breederExit === true && s.unseenDamage === 0) return false;
  if (s.threats.length === 0 && s.unseenDamage === 0) return false;
  const incoming = creatureDamageFor(s, s.view.player().grid, terrain);
  if (!(goal === "descend" && stairsUnderfoot(s, terrain)) && s.awake.some((monster) => !neverMoves(s.view, monster) && steps(player.grid, monster.grid) <= 1) && incoming > 0) return true;
  const contact = incomingDamage(s.view, player.grid, 2, terrain, { ...combatContext(s).facts, creaturesOnly: true });
  if (!(goal === "descend" && stairsUnderfoot(s, terrain)) && s.awake.some((monster) => !neverMoves(s.view, monster)) && (contact.damage > player.hp * descentPolicy(s.persona ?? null).risk || contact.status > 0)) return true;
  if (incoming === 0 || incoming < s.view.player().hp) return false;
  return !(goal === "descend" && stairsUnderfoot(s, terrain));
}

/** True while some reachable town square has not been stood on this visit. */
function townUnwalked(s: Situation, terrain: Terrain): boolean {
  const walked = s.townWalked;
  if (walked === undefined) return true;
  const bounds = s.view.mapBounds();
  const field = flowFrom({ goals: [s.view.player().grid], canEnter: (grid) => isRoutable(s.view, terrain, grid) });
  for (let y = 0; y < bounds.height; y += 1) {
    for (let x = 0; x < bounds.width; x += 1) {
      const grid = { x, y };
      if (!walked.has(key(grid)) && isRoutable(s.view, terrain, grid) && Number.isFinite(field.distance(grid))) return true;
    }
  }
  return false;
}

function within(s: Situation, range: number): boolean {
  return s.target !== null && steps(s.view.player().grid, s.target.grid) <= range;
}

/**
 * Whether an adjacent creature as fast as the character would follow a step
 * away. A floating eye never moves, so it does not, and stepping away from a
 * creature that paralyses beats staying beside it.
 */
function pinned(s: Situation): boolean {
  const player = s.view.player();
  return s.awake.some((m) => steps(player.grid, m.grid) <= 1 && m.speed >= player.speed && !neverMoves(s.view, m) && !disables(s, m));
}

function disablingStep(s: Situation, terrain: Terrain): Loc | null {
  const player = s.view.player();
  /* Confusion randomizes movement, so a planned safe square does not bound the step. */
  if (player.status.confused > 0) return null;
  const adjacent = s.view.monsters().filter((monster) => monster.visible && steps(monster.grid, player.grid) <= 1 &&
    (neverMoves(s.view, monster) && damageFor(s).damage > 0 || paralysingGazer(s.view, monster) || disables(s, monster)));
  if (adjacent.length === 0) return null;
  return neighbours(player.grid).filter((grid) => isWalkable(s.view, terrain, grid) && !isClosedDoor(s.view, terrain, grid) && !s.view.cell(grid.x, grid.y)?.trap && adjacent.every((monster) => steps(monster.grid, grid) > 1))
    .sort((a, b) => creatureDamageFor(s, a, terrain) - creatureDamageFor(s, b, terrain))[0] ?? null;
}

function poisonStep(s: Situation, terrain: Terrain): Loc | null {
  const view = s.view;
  const current = creatureDamageFor(s, view.player().grid, terrain);
  return neighbours(view.player().grid).filter((grid) => isWalkable(view, terrain, grid) && !isClosedDoor(view, terrain, grid) && !view.cell(grid.x, grid.y)?.trap && creatureDamageFor(s, grid, terrain) < current)
    .sort((a, b) => creatureDamageFor(s, a, terrain) - creatureDamageFor(s, b, terrain))[0] ?? null;
}

function poisonEmergency(view: AgentView): boolean {
  const player = view.player();
  return player.status.poisoned > 0 && (view.apiVersion.startsWith("2.") || player.hp <= player.status.poisoned + Math.max(3, Math.ceil(player.maxHp * 0.1)));
}

function deepDescentSafe(s: Situation, terrain: Terrain): boolean {
  const waiting = damageFor(s, s.view.player().grid, 7, terrain);
  return deepDescentReady(s.view, s.persona ?? null) && waiting.status === 0 &&
    waiting.damage <= s.view.player().hp * descentPolicy(s.persona ?? null).risk;
}

function immediateDanger(s: Situation): boolean {
  const incoming = damageFor(s);
  return incoming.damage > 0 || incoming.status > 0;
}

/**
 * The ground a tactical question needs, and nothing wider: the eight
 * neighbours, where sight can be broken within two steps, the nearest stairs
 * each way, the choke points within reach, and the hazards on the way.
 */
function geometryText(s: Situation, terrain: Terrain): string {
  const view = s.view;
  const player = view.player();
  const watching = seenBy(view, s.awake);
  const breaks = player.status.confused > 0 ? [] : sightBreaks(view, terrain, s.awake, (grid, actions) => damageFor(s, grid, actions, terrain), player.hp, SIGHT_BREAK_REACH);
  return [
    neighbourLine(view, terrain),
    sightBreakLine(view, breaks, watching),
    stairLine(view, terrain),
    chokeLine(view, chokeSpots(s, terrain), isChokeSquare(s, terrain, player.grid)),
    hazardLine(view, hazardsNear(view, terrain)),
  ].join(" ");
}

function isStairGrid(view: AgentView, terrain: Terrain, at: Loc): boolean {
  const cell = view.cell(at.x, at.y);
  return cell !== null && cell.known && (terrain.isUpStair(cell.feat) || terrain.isDownStair(cell.feat));
}

/** A square out of sight of the awake creatures, the walk to it, and whether it serves a hit-and-run. */
interface SightBreakOffer {
  readonly route: SightBreak;
  readonly hitAndRun: boolean;
  readonly criteria: string;
}

/**
 * The nearest square within SIGHT_BREAK_REACH steps that no awake creature in
 * view can see or fire at, when one of them can see the character now. A
 * character that cannot walk where it means to, or that a creature as fast
 * would follow step for step, gains nothing from it. Against a unique the
 * melee cannot kill quickly the same move is a hit-and-run: out of sight, wait
 * for it to come round the corner, and strike first.
 */
function sightBreakOffer(s: Situation, terrain: Terrain, melee: AttackOutcome | undefined): SightBreakOffer | null {
  const player = s.view.player();
  if (s.awake.length === 0 || player.status.confused > 0 || player.status.blind > 0 || pinned(s)) return null;
  const breaks = sightBreaks(s.view, terrain, s.awake, (grid, actions) => damageFor(s, grid, actions, terrain), player.hp, SIGHT_BREAK_REACH);
  const best = breaks[0];
  if (best === undefined) return null;
  const unique = s.target !== null && !s.target.asleep && s.target.raceFlags.includes("UNIQUE") && (melee === undefined || !killsQuickly(s.target, melee)) ? s.target : null;
  const walk = `${stepsText(best.route.length)} ${compass(player.grid, best.at)}`;
  const criteria = unique !== null
    ? `Hit and run against ${unique.race}: walk ${walk} to a square it cannot see, wait one turn there, and strike as it comes round the corner. Out of its sight it cannot cast at the character or shoot it.`
    : `Walk ${walk} to a square none of the awake creatures in view can see. Out of sight they cannot cast at the character or shoot it; one that walks may still follow.`;
  return { route: best, hitAndRun: unique !== null, criteria };
}

function stairsUnderfoot(s: Situation, terrain: Terrain): boolean {
  const player = s.view.player();
  const cell = s.view.cell(player.grid.x, player.grid.y);
  return player.depth > 0 && cell !== null && (terrain.isUpStair(cell.feat) || terrain.isDownStair(cell.feat));
}

/**
 * Whether any unexplored ground can be walked to over remembered ground, as the
 * exploring errand would. Frontiers behind lava or walls are not worth offering:
 * in town that made Squire pick explore again and again for nothing.
 */
/** Whether a grid can be walked next to over remembered ground. */
function canReach(view: AgentView, terrain: Terrain, grid: { readonly x: number; readonly y: number }): boolean {
  const field = flowFrom({ goals: [grid], canEnter: (g) => (g.x === grid.x && g.y === grid.y) || isRoutable(view, terrain, g) });
  return Number.isFinite(field.distance(view.player().grid));
}

/** Whether a remembered down staircase can be walked to, as the descend plan would. */
function reachableStairs(view: AgentView, terrain: Terrain): boolean {
  const stairs = knownDownStairs(view, terrain);
  if (stairs.length === 0) return false;
  const me = view.player().grid;
  if (stairs.some((g) => g.x === me.x && g.y === me.y)) return true;
  const field = flowFrom({ goals: stairs, canEnter: (grid) => isRoutable(view, terrain, grid) });
  return Number.isFinite(field.distance(me));
}

/** Whether any remembered staircase, up or down, can be walked to. */
function reachableAnyStairs(view: AgentView, terrain: Terrain): boolean {
  const stairs = knownStairs(view, terrain);
  if (stairs.length === 0) return false;
  const me = view.player().grid;
  if (stairs.some((g) => g.x === me.x && g.y === me.y)) return true;
  const field = flowFrom({ goals: stairs, canEnter: (grid) => isRoutable(view, terrain, grid) });
  return Number.isFinite(field.distance(me));
}

/**
 * Which stairs a retreat may take. In town the only staircase leads down into
 * the dungeon, and no town creature follows: a hurt character that a mercenary
 * keeps pace with cannot get clear by stepping away, so when the danger is
 * pressing the retreat takes the stairs, and otherwise it only steps away.
 * Below,
 * any staircase will do when the danger is pressing; otherwise only a down
 * staircase, because backing up the stairs from the first level at good health
 * is a trip to town and back that never gets deeper.
 * Below the first level, down is ruled out too while the next depth's checklist has gaps. With connected stairs, a character who just climbed up is standing on a down staircase, and stepping onto it during a retreat sends it back to the level it was walking away from.
 */
function retreatStairs(s: Situation, terrain: Terrain, widen: boolean, escapeBelow: number): "any" | "down" | "none" {
  const player = s.view.player();
  const pressing = widen || s.worst >= 2 || s.hpShare < escapeBelow || player.status.afraid > 0;
  if (player.depth === 0) return pressing && reachableAnyStairs(s.view, terrain) ? "down" : "none";
  if (pressing) return reachableAnyStairs(s.view, terrain) ? "any" : "none";
  return reachableStairs(s.view, terrain) && (player.depth < 10 || missingPreparation(s.view, player.depth + 1, s.persona ?? null, s.depthMinutes, s.earlyStair, stairsUnderfoot(s, terrain)).length === 0) ? "down" : "none";
}

function reachableFrontier(view: AgentView, terrain: Terrain): boolean {
  if (view.player().depth === 0 && reachableStairs(view, terrain)) return false;
  const goals = frontiers(view, terrain);
  if (goals.length === 0) return false;
  const me = view.player().grid;
  if (goals.some((g) => g.x === me.x && g.y === me.y)) return true;
  const field = flowFrom({ goals, canEnter: (grid) => isRoutable(view, terrain, grid) });
  return Number.isFinite(field.distance(view.player().grid));
}

/** The options that apply right now, each with its description and risk. */
/** Game turns to wait for a recall to fire before trusting it failed: the delay is 15 to 34 player turns of 10 game turns each. */
export const RECALL_WAIT_TURNS = 400;
/** Player turns one wait errand holds for a pending recall: the longest delay and a little more. */
export const RECALL_HOLD_STEPS = 40;
/* A second scroll restarts descent's countdown, so a stack must wait longer than the maximum seven world ticks. */
const DEEP_DESCENT_WAIT_TURNS = 80;

export interface RecallRead {
  readonly turn: number;
  readonly depth: number;
}

/**
 * Whether a Word of Recall is under way. Newer games report the turns left on
 * the player view; on older ones Squire goes by its own last reading, which
 * stops counting once the depth changes or the wait has run out.
 */
export function recallPending(player: object, read: RecallRead | null, turn: number): boolean {
  const reported = (player as { recall?: unknown }).recall;
  if (typeof reported === "number") return reported > 0;
  const depth = (player as { depth?: unknown }).depth;
  return read !== null && read.depth === depth && turn - read.turn >= 0 && turn - read.turn <= RECALL_WAIT_TURNS;
}

type Spend = Pick<Offer, "cost" | "costNote">;

/** Using one of a carried stack. The last of a kind costs more, since nothing is left after it; `scarce` weighs items that are hard to replace. */
function itemSpend(view: AgentView, handle: number | undefined, scarce = 1): Spend {
  const item = handle === undefined ? undefined : view.inventory().find((entry) => entry.handle === handle);
  if (item === undefined) return {};
  return item.number <= 1 ? { cost: scarce + 1, costNote: "the last one carried" } : { cost: scarce, costNote: `1 of ${String(item.number)} carried (${countBand(item.number)})` };
}

function manaSpend(mana: number, sp: number): Spend {
  return { cost: 0.5, costNote: `${String(mana)} of ${String(sp)} mana (${shareBand(mana, sp)})` };
}

const FREE: Spend = { cost: 0, costNote: "nothing" };

const huntCache = new WeakMap<Situation, { persona: Persona | null; useful: boolean }>();

/** An encounter can pay for training before the character has met any preparation target. */
function safeHunt(s: Situation, persona: Persona | null, terrain: Terrain): boolean {
  if (s.training !== undefined) return true;
  const cached = huntCache.get(s);
  if (cached?.persona === persona) return cached.useful;
  const useful = s.target !== null && s.unseenDamage === 0 && canReach(s.view, terrain, s.target.grid) &&
    assessEncounter(tacticalFrame(s.view, combatContext(s)), s.target, persona).useful;
  huntCache.set(s, { persona, useful });
  return useful;
}

export function offersFor(s: Situation, cfg: SquireCfg, terrain: Terrain, persona: Persona | null = null, visited: ReadonlySet<number> = new Set(), triedStudies: ReadonlySet<string> = new Set(), newLevel = false, recallActive = false, widen = false, saving = false, rememberedFeeling: string | null = null, aims: readonly Aim[] = [], feelings: readonly Feeling[] = [], flourishes: Flourishes = emptyFlourishes(), storeMemory?: readonly StoreMemory[], homeStock?: HomeStock, exploreExhausted = false, shopAvailable = true, quietArrival = false, excludedGear: ReadonlySet<number> = new Set(), lootView: AgentView = s.view, audit?: Map<Goal, string>): Offer[] {
  /* What can be tried is the same for every character while the options are weighed. A trait has its say afterwards, in the odds. */
  const judge = s.open === true ? null : persona;
  const view = s.view;
  const player = view.player();
  const at = player.grid;
  const hurt = player.hp < player.maxHp;
  const shallowDive = shallowDiveReady(view, player.depth + 1, judge);
  const out: Offer[] = [];
  const incoming = damageFor(s, at, 1, terrain);
  const frame = tacticalFrame(view, combatContext(s));
  const recovery = safeRecovery(s, terrain);
  const hunt = safeHunt(s, judge, terrain);
  const weakCaster = player.depth > 0 && ["Mage", "Necromancer", "Priest", "Druid"].includes(player.cls) && player.maxHp < Math.ceil(28 * (1 + 0.3 * (drive(null) - drive(judge))));
  const tieBreakKind = persona?.toggles.favouredWeapons === true ? flourishes.favouredKind : null;
  const add = (goal: Goal, criteria: string, risk: number, routine = false, survival = player.hp - incoming.damage, uncertain = false) => out.push({ goal, criteria, risk: clamp01(risk), survival, ...(routine ? { routine: true as const } : {}), ...(uncertain ? { uncertain: true as const } : {}) });
  /* Progress and cost go on the offer once it exists, for pruning and the purpose clause. */
  const tag = (goal: Goal, progress: number | undefined, spend: Spend) => {
    const i = out.findIndex((o) => o.goal === goal);
    const preference = classOf(goal) === "escape" && s.open !== true ? 1.5 - (persona?.sliders.escapes ?? 50) / 100 : 1;
    if (i >= 0) out[i] = { ...out[i]!, ...(progress === undefined ? {} : { progress: clamp01(progress) }), ...spend, ...(spend.cost === undefined ? {} : { cost: spend.cost * preference }) };
  };
  /* A level is left once, however many reasons there are to leave it. */
  const exit = leaveStep(s, terrain);
  const addLeave = (criteria: string, _risk: number) => { if (exit !== null && !out.some((o) => o.goal === "leave_level")) add("leave_level", criteria, damageRisk(exit.damage, player.hp), false, player.hp - exit.damage); };
  if (disablingStep(s, terrain) !== null) add("step_aside", "Step out of reach of the adjacent stationary or paralysing creature before doing anything else.", exposure(s));
  const nearDeath = s.hpShare < 0.35;
  const unseenLethal = s.unseenDamage > 0 && damageFor(s, at, 2, terrain).damage >= player.hp;
  const fastUnique = inSight(view.monsters()).find((m) => fleeUnique(m, player, judge, view));
  /* A caster whose only attack is its spells, with no mana for any of them, facing
   * a creature that hurts on touch or that it cannot kill quickly in melee. */
  const attackFor = (kind: AttackOutcome["kind"]) => s.training?.kind === kind ? s.training : combatOptions(s, kind, frame)[0];
  const melee = attackFor("fight");
  const strandedMelee = s.target !== null && !s.target.asleep && melee !== undefined && attackSpellsOutOfMana(view) && (hurtsOnTouch(view, s.target) || !killsQuickly(s.target, melee));
  /* The escape offers matter once the creature is close enough to strike. */
  const meleeDanger = strandedMelee && s.target !== null && steps(at, s.target.grid) <= 1;
  const contact = incomingDamage(s.view, at, 2, terrain, { ...combatContext(s).facts, creaturesOnly: true });
  const meleeFight = s.target === null || melee === undefined ? null : forecastFight(frame, s.target, melee);
  const losingFight = meleeFight !== null && (!meleeFight.viable || meleeFight.loss.upper > player.hp * descentPolicy(judge).risk);
  const costlyContact = s.threats.length > 0 && !(s.threats.every((monster) => monster.raceFlags.includes("MULTIPLY")) && !s.swarming) && (contact.damage > player.hp * descentPolicy(judge).risk || contact.status > 0) && (s.target === null || melee === undefined || !forecastFight(frame, s.target, melee).viable);
  if (s.breederExit === true || player.level <= 5 && s.swarming) {
    const door = closeDoorStep(s, terrain);
    if (door !== null) add("close_door", "Close the adjacent open door to separate the breeders from the exit route. The closing action is survivable and the door reduces incoming damage over two actions.", damageRisk(incoming.damage, player.hp));
  }
  const addAttack = (goal: AttackOutcome["kind"], criteria: string, attack: AttackOutcome, weight = 1) => {
    if (s.target === null) return;
    const forecast = forecastFight(frame, s.target, attack);
    const certainKill = forecast.hp.exact && attack.minimum !== null && attack.minimum >= forecast.hp.high && attack.failure === 0;
    const remaining = certainKill ? damageFor({ ...s, threats: s.threats.filter((monster) => monster.id !== s.target!.id) }, at, 1, terrain).damage : incoming.damage;
    const contactAt = goal === "fight" ? neighbours(s.target.grid).filter((grid) => isWalkable(view, terrain, grid)).sort((a, b) => steps(at, a) - steps(at, b))[0] ?? at : at;
    const risk = attack.damage === null ? damageRisk(Math.max(incoming.damage, damageFor(s, contactAt, 1, terrain).damage), player.hp) : Math.max(0.01, Math.min(1, forecast.loss.mean / Math.max(1, player.hp) * 0.6 + attack.failure * Math.min(1, forecast.loss.upper / Math.max(1, player.hp)) * 0.4));
    add(goal, criteria + attackDescription(attack, view, s.target), risk * weight, false, player.hp - remaining, attack.failure > 0);
    const index = out.length - 1;
    out[index] = { ...out[index]!, action: bindAttack(frame, s.target, attack), forecast: fightAlternative(forecast) };
    const progress = attack.damage !== null ? attack.damage * (1 - attack.failure) / Math.max(1, forecast.hp.mean) : undefined;
    const source = attack.source;
    const spend: Spend = goal === "fight" ? FREE
      : source !== null && "sidx" in source ? manaSpend(source.mana, player.sp)
      : goal === "aim_wand" ? { cost: 0.5, costNote: "a wand charge" }
      : itemSpend(view, source?.handle, goal === "shoot" ? 0.5 : 1);
    tag(goal, progress, spend);
  };

  const needs = supplyNeeds(view, s.pack, persona, flourishes.darkLesson);
  /* A recall scroll cannot be read while blind or confused. */
  const recall = canRead(view) ? recallItem(view) : null;
  const townRisk = s.awake.some((m) => steps(at, m.grid) <= 3) ? Math.max(0.02, BAND_RISK[s.worst] ?? 0.75) : 0.02;
  /* A trip home pays only when the shops can fix it: near the surface, or with
   * no gold, a recall scroll is spent for nothing and the next trip down finds
   * the same shortage. Starving with no food is the exception, since food is cheap. */
  const starving = needs.some((n) => n.kind === "food" && n.have === 0 && n.hungry === true);
  /* With no healing and no escape left at all, even a shallow trip home pays. */
  const defenceless = s.pack.heal.length === 0 && s.pack.phase.length === 0 && s.pack.teleport.length === 0 && s.pack.escapeSpell.length === 0;
  const tripPays = starving || (player.gold >= RECALL_MIN_GOLD && (player.depth >= RECALL_FROM_DEPTH || defenceless));
  if (recallActive && damageFor(s, at, 2, terrain).damage === 0 && incoming.status === 0 && s.unseenDamage === 0) {
    add("wait", "Wait for the Word of Recall already read to take effect.", exposure(s) * 0.8, s.awake.length === 0);
  }
  /* A second reading cancels a recall already under way, so none is offered while one is pending. */
  const recallForecast = recall === null ? undefined : forecastRecall(frame, judge);
  if (!recallActive && player.depth > 0 && recall !== null && recallForecast?.viable === true && (nearDeath || (fastUnique !== undefined && !immediateDanger(s)))) {
    add("recall_town", `Read Word of Recall to leave the dungeon. It takes 15 to 34 turns (${turnsBand(15)} at best) to work and cannot stop the next blow.`, exposure(s));
  } else if (!recallActive && player.depth > 0 && recall !== null && recallForecast?.viable === true && lowOnSupplies(needs) && tripPays && !immediateDanger(s)) {
    const low = needs.filter((n) => n.kind !== "recall" && n.have < (n.kind === "healing" ? 2 : n.kind === "phase" ? 1 : n.hungry ? 1 : 0));
    add("recall_town", `Read Word of Recall to return to town and restock. The character is low on ${low.map((n) => n.name).join(", ")}.`, townRisk);
  }
  const shops = player.depth === 0 ? neededEntrances(view, terrain, persona, visited, aims, flourishes, storeMemory, homeStock) : [];
  const shopOffered = shopAvailable && shops.length > 0;
  if (player.depth === 0) {
    if (shopOffered) {
      const missing = needs.filter((n) => n.have < n.want).map((n) => n.name);
      add("shop", missing.length > 0 ? `Visit the shops for ${missing.join(", ")}.` : `Visit the ${shops[0]!.name} to inspect its stock.`, townRisk);
    } else if (!recallActive && recall !== null && player.maxDepth > 1) {
      add("recall_dungeon", `Read Word of Recall to return to the deepest level reached, dungeon level ${String(player.maxDepth)} (${depthBand(player.maxDepth)}, ${String(player.maxDepth * 50)} ft).`, townRisk);
    }
  }

  if (s.target !== null && (!s.target.asleep || s.hpShare >= escapeShare(judge, player.level))) {
    /* Walking up to a creature that stays where it is, a mold or a mushroom
     * patch, only trades blows with something that would never have followed. */
    const adjacent = steps(at, s.target.grid) <= 1;
    const errand = townErrand(judge, player.depth, player.level) && !harmlessKind(s.target, view);
    const spaceForMelee = !weakCaster && !(player.level <= 5 && player.maxHp < 40 && clearShot(view, s.target) && within(s, MISSILE_RANGE) && (["shoot", "throw_oil", "aim_wand", "cast_attack"] as const).some((kind) => attackFor(kind) !== undefined));
    const trainingMelee = s.training?.kind === "fight" && meleeFight?.viable === true && meleeFight.loss.upper + meleeFight.recontact <= player.hp * descentPolicy(judge).risk;
    const stockAllowsPursuit = player.depth === 0 || offensiveShortfall(view, judge) === null || damageFor(s, at, 2, terrain).damage > 0 ||
      meleeFight?.viable === true && meleeFight.loss.upper + meleeFight.recontact <= player.hp * descentPolicy(judge).risk;
    const walkUp = !adjacent && stockAllowsPursuit && (trainingMelee || spaceForMelee) && !errand && fastUnique?.id !== s.target.id && (!s.stationary.has(s.target.id) || hunt && !neverMoves(view, s.target)) &&
      (player.depth === 0 ? canReach(view, terrain, s.target.grid) : Number.isFinite(meleeFight?.approach));
    /* The game refuses every blow from an afraid character without spending a turn.
     * A creature that can paralyse is left to ranged attacks or left alone. */
    if ((adjacent || walkUp) && player.status.afraid === 0 && melee !== undefined && !meleeBarred(s, s.target)) {
      const away = steps(at, s.target.grid);
      const touch = hurtsOnTouch(view, s.target);
      const warning = strandedMelee ? ` The character is out of mana for its attack spells and this creature ${touch ? "hurts on touch" : "cannot be killed quickly"}, so resting, retreating or leaving the level is safer.` : "";
      addAttack("fight", (adjacent
        ? `Fight the ${s.target.race} in melee until it dies or something changes.`
        : `Walk ${stepsText(away)} to the ${s.target.race}${s.target.asleep ? ", waking it," : ""} and fight it in melee; it can strike first while the character closes in.`) + warning, melee, strandedMelee ? MANA_STRANDED_MELEE : 1);
    }
    const ranged = within(s, MISSILE_RANGE);
    const clear = clearShot(view, s.target);
    /* A ranged attack keeps the character where it stands, so it is never safer
     * than standing there: rating it lower once had Squire cast at an adjacent
     * deadly creature when the model and the persona both said to retreat. */
    const missile = attackFor("shoot");
    if (ranged && clear && s.pack.launcher && missile !== undefined) {
      addAttack("shoot", `Fire at the ${s.target.race} with the equipped launcher (carrying ${missile.source?.name ?? "ammunition"}).`, missile);
    }
    const oil = attackFor("throw_oil");
    if (ranged && clear && oil !== undefined && !(errand && !adjacent)) {
      addAttack("throw_oil", `Throw ${oil.source?.name ?? "a flask of oil"} at the ${s.target.race}${hitFor(oil, s.target)}.`, oil);
    }
    const wand = attackFor("aim_wand");
    if (ranged && clear && wand !== undefined) {
      addAttack("aim_wand", `Aim ${wand.source?.name ?? "a wand"} at the ${s.target.race}.`, wand);
    }
    const cast = attackFor("cast_attack");
    const spell = cast?.source !== null && cast?.source !== undefined && "sidx" in cast.source ? cast.source : undefined;
    if (ranged && spell !== undefined && (clear || /(?:ball|orb|cloud|storm)/i.test(spell.name) && bestBallAim(view, s.awake, s.target) !== null)) {
      const aim = /(?:ball|orb|cloud|storm)/i.test(spell.name) ? "at the best visible blast position" : `at the ${s.target.race}`;
      addAttack("cast_attack", `Cast ${spell.name} ${aim}${hitFor(cast!, s.target)}: it costs ${String(spell.mana)} of the ${String(player.sp)} mana left (${shareBand(spell.mana, player.sp)} of it), with a ${failText(spell.fail)}.`, cast!);
    }
  }
  /* A bad cut does not close by itself, and a character bleeding out dies of it
   * with no creature near. A healing potion closes it, so drinking one is
   * offered whenever the cut is bad, and a worse one puts everything that
   * spends turns on something else on hold. */
  const cutBad = player.status.cut > BAD_CUT && s.pack.heal[0] !== undefined;
  const bleeding = player.status.cut > NASTY_CUT && s.pack.heal[0] !== undefined;
  const weakBreeders = s.awake.length > 0 && s.unseenDamage === 0 && s.threats.every((monster) => breederBlow(view, monster, s.observedDamage) !== null);
  const saveCures = weakBreeders && player.hp > Math.max(player.maxHp * 0.5, damageFor(s, at, 2, terrain).damage * 3);
  const potion = healingPotion(view, incoming.damage);
  const cureStatus = player.status.poisoned > 0 || player.status.cut > 0 || player.status.blind > 0 || player.status.confused > 0;
  const treatsStatus = potion !== undefined && (["poisoned", "cut", "blind", "confused"] as const).some((status) => healingStatus(view, potion)[status] < player.status[status]);
  if ((hurt || cutBad || treatsStatus) && potion !== undefined && (!recovery || cureStatus) && (!saveCures || cureStatus)) {
    const healed = healingAmount(view, potion);
    const after = Math.min(player.maxHp, player.hp + healed);
    if (after - player.hp > incoming.damage || incoming.damage >= player.hp || treatsStatus) {
      add("heal", `Drink ${potion.name} to ${player.status.poisoned > 0 && healingStatus(view, potion).poisoned === 0 ? "cure poison" : "restore hit points"}.${cutBad ? " It also closes the bleeding wound." : ""} The cure reaches at least ${String(after)} HP (${healthBand(after, player.maxHp)}) before up to ${String(incoming.damage)} incoming damage (${hpShare(incoming.damage, after)}).`, damageRisk(incoming.damage, after), false, after - incoming.damage);
      tag("heal", (after - player.hp) / Math.max(1, player.maxHp - player.hp), itemSpend(view, potion.handle));
    }
  }
  const healSpell = healingSpell(view, incoming.damage);
  if (hurt && healSpell !== undefined) {
    const after = Math.min(player.maxHp, player.hp + healingAmount(view, healSpell));
    const bound = healSpell.fail === 0 ? after : player.hp;
    if (incoming.damage === 0 || after > incoming.damage && (after - player.hp >= incoming.damage || incoming.damage >= player.hp && after - player.hp > incoming.damage / 3)) add("cast_heal", `Cast ${healSpell.name} to restore hit points (${failText(healSpell.fail)}).`, Math.max(healSpell.fail / 100, damageRisk(incoming.damage, bound)), false, bound - incoming.damage, healSpell.fail > 0);
    tag("cast_heal", (after - player.hp) / Math.max(1, player.maxHp - player.hp), manaSpend(healSpell.mana, player.sp));
  }
  /* With poison or a cut and nothing to cure it, or near death with no cure and
   * no escape, the character can still try an unknown potion or scroll, or take
   * the stairs toward the shops that sell Cure Light Wounds. */
  const cureless = (player.status.poisoned > 0 ? potion === undefined || healingStatus(view, potion).poisoned > 0 : s.pack.heal.length === 0) && healSpell === undefined && deviceHealUse(view) === null;
  const ailing = (player.status.poisoned > 0 || player.status.cut > 0) && hurt;
  const trapped = nearDeath && s.pack.phase.length === 0 && s.pack.teleport.length === 0 && s.pack.escapeSpell.length === 0;
  if (cureless && (ailing || trapped)) {
    const draught = unknownFlavours(view, "potion")[0];
    if (draught !== undefined) add("quaff_unknown", `Drink ${draught.name}, a potion not yet identified. It may cure ${ailing ? "the poison or bleeding" : "wounds"}, do nothing, or do harm.`, Math.max(0.05, exposure(s)) + 0.05, false, player.hp - incoming.damage, true);
    if (draught !== undefined) tag("quaff_unknown", undefined, itemSpend(view, draught.handle));
    const scroll = unknownScrollReady(view, persona) && recovery ? unknownFlavours(view, "scroll")[0] : undefined;
    if (scroll !== undefined) add("read_unknown", `Read ${scroll.name}, a scroll not yet identified. It may teleport the character, map the level, do nothing, or summon trouble.`, Math.max(0.05, exposure(s)) + 0.1, false, player.hp - incoming.damage, true);
    if (scroll !== undefined) tag("read_unknown", undefined, itemSpend(view, scroll.handle));
  }
  const experiment = recovery && s.awake.length === 0 && unknownScrollReady(view, persona) ? unknownFlavours(view, "scroll")[0] : undefined;
  if (experiment !== undefined && !out.some((offer) => offer.goal === "read_unknown")) {
    add("read_unknown", `Read ${experiment.name} to identify its flavour; the persona accepts the unknown effects and is prepared for a possible five-level descent.`, 0.1 + (persona?.sliders.paranoia ?? 50) / 500);
    tag("read_unknown", undefined, itemSpend(view, experiment.handle));
  }
  /* Leaving goes down when it can, since going up from the first level is a trip to town and back. */
  const leaveBy = exit?.down === true ? "Walk to a known down staircase and take it" : "Walk to the nearest staircase, up or down, and take it";
  if (s.unseenDamage > 0) {
    addLeave(`${leaveBy}. Recent unexplained damage still makes this region dangerous even with no attacker in sight. The route has been checked against incoming damage.`, exposure(s));
    if (player.status.afraid === 0) add("swing_unseen", "Swing into an adjacent square where the unseen attacker might stand. Use its last known direction when available, otherwise choose a random direction. A miss spends an action exposed to another hit.", exposure(s), false, player.hp - incoming.damage, true);
    for (const goal of ["cast_area", "unseen_staff", "unseen_wand", "unseen_rod"] as const) {
      const source = unseenAttacks(view, goal, player.depth > 0 && player.gold < RECALL_MIN_GOLD && !reachableAnyStairs(view, terrain) && reachableFrontier(view, terrain))[0];
      if (source === undefined) continue;
      const purpose = /Treasure Location/i.test(source.name) ? "look for treasure to fund supplies while searching this unexplored floor for an exit; it cannot reveal the attacker" : /Mapping/i.test(source.name) ? "map ground that might lead to an exit; it cannot reveal the attacker" : goal === "cast_area" ? "cast an area effect where the attacker might stand" : goal === "unseen_staff" ? "affect or reveal creatures without seeing a target" : "aim toward the attacker's likely position";
      add(goal, `Use ${source.name} to ${purpose}. The attacker's position and resistance are uncertain; this costs an action exposed to another hit and can fail or miss.`, exposure(s), false, player.hp - incoming.damage, true);
    }
    for (const goal of ["detect", "see_invisible", "light_room"] as const) {
      const source = unseenSources(view, goal)[0];
      if (source === undefined) continue;
      const purpose = goal === "detect" ? "look for the creature dealing unexplained damage"
        : goal === "see_invisible" ? "see an invisible attacker for a while" : "light the room and reveal creatures beyond the carried light";
      add(goal, `Use ${source.name} to ${purpose}. This spends an action exposed to the unseen threat; success does not prove the region is safe.`, exposure(s));
    }
  }
  if (s.unseenDamage === 0 && player.status.afraid === 0 && creatureDamageFor(s, at, terrain) >= player.hp &&
    s.threats.some((monster) => !monster.visible && !monster.asleep && steps(at, monster.grid) <= 1)) {
    add("swing_unseen", "Strike toward the most recently seen adjacent pursuer. Its current position is uncertain, so a miss spends an action exposed to the remembered threat.", exposure(s), false, player.hp - incoming.damage, true);
  }
  if (ailing && cureless && player.depth > 0 && reachableAnyStairs(view, terrain)) {
    addLeave(`${leaveBy}. ${player.status.poisoned > 0 ? "The poison" : "The bleeding"} keeps costing hit points and nothing carried cures it; the way to the shops that sell cures starts at the stairs.`, exposure(s) * 0.3);
  }
  if (stairsUnderfoot(s, terrain) && (nearDeath || s.worst >= 2)) {
    addLeave("Take the staircase underfoot now to leave the creatures behind.", 0.01);
  }
  if (fastUnique !== undefined && reachableAnyStairs(view, terrain)) {
    addLeave(`${leaveBy}. The ${fastUnique.race} moves faster than this low-level character; leave before it closes in.`, exposure(s) * 0.3);
  }
  /* Breeders are easy one at a time, so the escapes below would not be offered
   * for them; leaving is offered for their numbers instead. */
  if (widen && !(s.swarming && s.swarm !== null) && s.awake.length > 0 && player.depth > 0 && reachableAnyStairs(view, terrain)) {
    addLeave(`${leaveBy} to leave every creature on this level behind.`, exposure(s) * 0.4);
  }
  if (s.swarming && s.swarm !== null && player.depth > 0 && reachableAnyStairs(view, terrain)) {
    addLeave(`${leaveBy}. ${String(s.swarm.count)} ${s.swarm.race} (${countBand(s.swarm.count)}) are in sight and breed faster than they die; a new level leaves them behind.`, exposure(s) * 0.3);
  }
  const feared = feelings.length === 0 ? undefined : inSight(view.monsters()).find((m) => feelingToward(feelings, m.race)?.kind === "fear");
  if (feared !== undefined && player.depth > 0 && reachableAnyStairs(view, terrain)) {
    const who = feared.raceFlags.includes("UNIQUE") ? feared.race : `the ${feared.race}`;
    addLeave(`${leaveBy}. The character fears ${who}, which killed some of its family, and a new level leaves it behind.`, exposure(s) * 0.3);
  }
  /* A caster out of mana cannot kill a breeder at range, and meleeing one only
   * makes more of them. Leaving the level is the way out. */
  const outOfMana = player.maxSp > 0 && player.sp === 0;
  if (outOfMana && s.swarm !== null && player.depth > 0 && reachableAnyStairs(view, terrain)) {
    addLeave(`The character is out of mana and ${s.swarm.race} breeds; walk to the stairs and leave rather than melee it.`, exposure(s) * 0.3);
  }
  /* The game's own level feeling says when a floor is dangerous or picked
   * clean; either way there is nothing worth staying for. */
  const feeling = rememberedFeeling ?? badLevelFeeling(view.messages());
  /* Cobwebs are no reason to go up. From level 1 the up stairs lead to town,
   * and a character too weak for the level below just walks back down again;
   * it needs this level's creatures for experience first. */
  const stayDespiteFeeling = feeling !== null && lootOnlyFeeling(feeling) && missingPreparation(view, player.depth + 1, judge, s.depthMinutes, s.earlyStair, stairsUnderfoot(s, terrain)).length > 0;
  if (feeling !== null && !stayDespiteFeeling && player.depth > 0 && reachableAnyStairs(view, terrain)) {
    addLeave(`Leave the level: the game says "${feeling}"`, exposure(s) * 0.3);
  }
  /* A floor walked out with no way down found has nothing left to stay for, and a new level by any staircase has its own way down. */
  if (player.depth > 0 && s.awake.length === 0 && (exploreExhausted || !reachableFrontier(view, terrain)) && !reachableStairs(view, terrain) && reachableAnyStairs(view, terrain)) {
    addLeave("Take the nearest staircase to a new level: nothing unexplored can be reached here and no way down is known.", exposure(s) + 0.02);
  }
  if (player.depth > 0 && !recallActive && s.target === null && s.awake.length === 0 && s.unseenDamage === 0 && !reachableFrontier(view, terrain) && missingPreparation(view, player.depth + 1, judge, s.depthMinutes, s.earlyStair, stairsUnderfoot(s, terrain)).length > 0 && reachableAnyStairs(view, terrain) && !out.some((offer) => offer.goal === "leave_level")) {
    /* The journey checks quiet stair routes without the tactical escape search's cell budget. */
    add("leave_level", "Take a checked up staircase to refresh the level and find more creatures for experience.", exposure(s) + 0.02);
  }
  /* Backing off from an easy creature at good health only costs turns, and
   * offering it made a timid persona walk away from every mouse. */
  /* An afraid character cannot fight back, so getting away is worth offering even from an easy creature. */
  /* Low health makes escapes worth offering even against easy creatures. */
  /* A caster with no mana for its spells cannot kill at range and should not trade blows with a creature that hurts on touch. */
  if (nearDeath || s.unseenDamage > 0 || meleeDanger || losingFight && incoming.damage > 0 || costlyContact || fastUnique !== undefined || (s.awake.length > 0 && (widen || weakCaster || s.worst >= 1 || s.hpShare < escapeShare(judge, player.level) || incoming.damage >= player.hp * (1 - escapeShare(judge, player.level)) || player.status.afraid > 0))) {
    /* Every way out is its own option with its own cost and risk, and none is
     * ranked ahead of another here: the model weighs them, and pruning drops
     * only one that another escape beats on every count. */
    const scroll = s.pack.phase[0];
    if (scroll !== undefined) {
      add("phase", `Read ${scroll.name}: a short random teleport that breaks contact for a moment.`, Math.max(0.1, exposure(s) * 0.4), false, player.hp, true);
      tag("phase", 0.6, itemSpend(view, scroll.handle));
    }
    const spell = s.pack.escapeSpell[0];
    if (spell !== undefined) {
      /* A spell that fails spends the turn where the character stands, so its fail chance is part of the risk and the hit points it may leave. */
      const info = view.spellInfo?.(spell.sidx);
      const fail = Math.round(info?.failChance ?? spell.fail);
      const mana = info?.mana ?? spell.mana;
      const short = /^(Phase Door|Blink|Shadow Shift)$/i.test(spell.name);
      add("cast_escape", `Cast ${spell.name}: a ${short ? "short" : "long"} random teleport that breaks contact${short ? " for a moment" : ""}. It costs ${String(mana)} of the ${String(player.sp)} mana left (${shareBand(mana, player.sp)} of it)${fail > 0 ? `, with a ${failText(fail)}; a failed cast leaves the character where it stands for another turn` : ", and it never fails"}.`, Math.max(0.1, exposure(s) * 0.4) + fail / 100 * exposure(s), false, fail === 0 ? player.hp : player.hp - incoming.damage, true);
      tag("cast_escape", short ? 0.6 : 0.9, manaSpend(mana, player.sp));
    }
    const teleport = s.pack.teleport.find((item) => !/Teleport Level/i.test(item.name));
    if (teleport !== undefined) {
      const staff = /Staff/i.test(teleport.name);
      const fail = staff ? deviceFail(view, teleport) : 0;
      const chance = fail === null ? "" : fail > 0 ? ` The staff has a ${failText(fail)}; a failed use leaves the character where it stands.` : "";
      add("teleport", `Use ${teleport.name} to escape far from every creature in sight.${staff && fail === null ? " The staff's chance to work is not known yet." : chance}`, Math.max(0.05, exposure(s) * 0.2) + (fail ?? 0) / 100 * exposure(s), false, fail === 0 ? player.hp : player.hp - incoming.damage, true);
      /* A teleport is scarcer and dearer than a Phase Door, so spending one costs more. */
      tag("teleport", 0.9, staff ? { cost: 0.5, costNote: "a staff charge" } : itemSpend(view, teleport.handle, 1.5));
    }
    const level = s.pack.teleport.find((item) => /Teleport Level/i.test(item.name));
    if (level !== undefined && player.depth > 0) {
      /* Teleport Level leaves the floor, up or down at random, so where the
       * character lands is unknown; that keeps it from standing in for a
       * teleport across the level, and the model weighs the two. */
      add("teleport_level", `Read ${level.name} to leave this level at once, going one level up or down; every creature here is left behind.`, Math.max(0.05, exposure(s) * 0.3), false, player.hp, true);
      tag("teleport_level", 0.9, itemSpend(view, level.handle, 1.5));
    }
    const other = s.pack.teleportOther[0];
    const sent = s.target;
    if (other !== undefined && sent !== null && !sent.asleep && sent.visible && player.status.confused === 0 && player.status.blind === 0 && within(s, MISSILE_RANGE) && clearShot(view, sent)) {
      /* Teleport Other moves the creature, not the character: with it gone, only the others in sight still threaten. */
      const fail = deviceFail(view, other);
      const scrollOf = /\bScrolls?\b/i.test(other.name);
      const rest = damageFor({ ...s, threats: s.threats.filter((m) => m.id !== sent.id) }, at, 1, terrain).damage;
      /* A unique goes by its own name, without "the". */
      const named = sent.raceFlags.includes("UNIQUE") ? sent.race : `the ${sent.race}`;
      const chance = fail === null ? " The device's chance to work is not known yet." : fail > 0 ? ` It has a ${failText(fail)}; a failed use leaves ${named} where it is.` : "";
      const only = s.awake.every((m) => m.id === sent.id);
      add("teleport_other", `${scrollOf ? "Read" : /\bRods?\b/i.test(other.name) ? "Zap" : "Aim"} ${other.name} at ${named} to send it far away across the level${only ? "; it is the only awake creature in sight" : `; ${String(s.awake.length - 1)} other awake creature${s.awake.length === 2 ? "" : "s"} stay`}.${chance}`, Math.max(0.05, exposure(s) * (0.2 + (fail ?? 25) / 100)), false, fail === 0 ? player.hp - rest : player.hp - incoming.damage, fail !== 0);
      tag("teleport_other", only ? 0.9 : 0.5, scrollOf ? itemSpend(view, other.handle, 1.5) : /\bRods?\b/i.test(other.name) ? { cost: 0.3, costNote: "a rod charge, which recharges" } : { cost: 0.5, costNote: "a wand charge" });
    }
    const hide = sightBreakOffer(s, terrain, melee);
    if (hide !== null) {
      /* Out of sight lasts only until the creature comes round the corner, so it never prunes an escape that settles the matter. */
      add("break_sight", hide.criteria, damageRisk(hide.route.damage, player.hp), false, player.hp - hide.route.damage, true);
      tag("break_sight", hide.hitAndRun ? 0.7 : 0.5, FREE);
    }
    /* Stairs underfoot or one step away are a way out like any other. When a
     * reason above already offers leaving, the nearer stairs name the walk. */
    if (exit !== null && player.depth > 0 && (key(exit.at) === key(at) || isStairGrid(view, terrain, exit.at))) {
      const criteria = key(exit.at) === key(at) ? "Take the staircase underfoot now to leave the creatures behind." : "Step onto the staircase next to the character and take it, leaving the creatures on this level behind.";
      const i = out.findIndex((o) => o.goal === "leave_level");
      if (i >= 0) out[i] = { ...out[i]!, criteria };
      else addLeave(criteria, 0.01);
    }
    if (!immediateDanger(s) && deepDescentSafe(s, terrain) && s.pack.descent[0] !== undefined) {
      add("deep_descent", `Read ${s.pack.descent[0].name} to leave this level after a delay of 4 to 7 turns (${turnsBand(7)} at most). It takes the character to dungeon level ${String(deepDescentDepth(view))}, whose preparation is met.`, exposure(s) * 0.8 + 0.2);
      tag("deep_descent", 0.5, itemSpend(view, s.pack.descent[0].handle, 1.5));
    }
    const flight = retreatStairs(s, terrain, widen, escapeShare(judge, player.level));
    const retreat = retreatStep(s, terrain, flight);
    if ((s.threats.length > 0 || s.unseenDamage > 0) && retreat !== null) add("retreat", retreat.confused !== undefined
      ? "Try to step away while confused; movement can turn toward a creature or wall."
      : s.unseenDamage > 0
      ? "Step away from the region of unexplained damage toward a checked escape route or safer ground; the unseen attacker could still follow."
      : flight === "any"
      ? "Head for the nearest known staircase and take it, leaving the awake creatures behind."
      : flight === "down"
        ? "Head for a known down staircase and take it, leaving the awake creatures behind."
        : stayingPut(s) === "never"
          ? "Step up to three steps away from the awake creatures in sight. None of them ever moves, so out of their reach the character is safe from them."
          : stayingPut(s) === "still"
            ? "Step up to three steps away from the awake creatures in sight. None of them has moved from its square, so out of their reach the character is likely safe from them."
            : "Step up to three steps away from the awake creatures in sight; one standing next to the character may still strike as it leaves.", damageRisk(retreat.damage, player.hp), false, player.hp - retreat.damage, retreat.confused !== undefined);
    tag("retreat", flight === "none" ? 0.4 : 1, FREE);
  }
  if (!quietArrival && !bleeding && recovery && (hurt || (player.sp < player.maxSp && restRestoresMana(player.cls)))) {
    /* Resting passes the turns a pending recall needs as well as waiting does, and heals besides. */
    add("rest", "Rest until hit points and restorable mana recover.", 0.01, recallActive);
  }
  if (hungry(view) && s.pack.food[0] !== undefined) {
    add("eat", `Eat ${s.pack.food[0].name}; the character is hungry.`, exposure(s), incoming.damage === 0 && incoming.status === 0);
  }
  const identification = !bleeding && s.awake.length === 0 && !immediateDanger(s) ? identifyPreparation(view, persona) : null;
  if (identification !== null) add("identify", `Use ${identification.source.name} to identify a rune on ${shownName(identification.target) ?? "worn gear"}; its unknown runes could explain the missing protection.`, 0.02);
  const gear = gearCandidates(view, tieBreakKind).find((g) => !excludedGear.has(g.handle) && (!g.unknown || s.open === true || (persona?.sliders.curiosity ?? 0) >= 50));
  /* Walking in the dark shows nothing, so while a light sits unused in the pack
   * lighting it comes before exploring or the stairs. */
  const unlit = gear !== undefined && gear.criteria.includes("has no light");
  if (!bleeding && incoming.damage < player.hp && gear !== undefined && (unlit || !s.awake.some((m) => steps(at, m.grid) <= 3))) {
    /* Changing gear spends a turn, which is as risky as any other turn not spent fighting. */
    add("wear", gear.criteria, Math.max(gear.unknown ? 0.05 : 0.02, exposure(s)), !gear.unknown && gear.safeUpgrade !== false && s.awake.length === 0 && !immediateDanger(s));
  }
  if (!bleeding && newLevel && player.depth > 0 && s.awake.length === 0 && s.unseenDamage === 0) {
    const source = detectionSource(view);
    if (source !== null) add("detect", `${source.kind === "cast" ? "Cast" : source.kind === "zap" ? "Zap" : "Read"} ${source.name} to survey this new level.`, 0.02, true);
  }
  const study = studyable(view, triedStudies);
  /* A new spell costs one turn and is always worth having, so with nothing awake
   * in sight it comes before walking on, the way lighting a torch does. */
  const learnFirst = study !== null && !unlit && s.awake.length === 0 && !immediateDanger(s);
  /* A turn of study is safe while the creatures that could reach the character
   * this turn would cost less than the retreat fraction of its hit points, so a
   * breeding swarm that only chips at it does not put a new spell off forever.
   * A creature that can paralyse, confuse or slow is not a small cost at any
   * hit-point share, so its reach rules study out. */
  /* Light the torch first. Learning a spell in the dark doesn't help the character see where it walks. */
  if (!bleeding && !unlit && study !== null && incoming.status === 0 && incoming.damage < player.hp * cfg.retreatFraction) {
    add("study", `Learn the spell ${study.spell} from a carried book. It takes one turn.`, exposure(s), s.awake.length === 0 && !immediateDanger(s));
  }
  /* Terrain that hurts or blocks: a visible trap next to the character is
   * disarmed, and rock on the way to the stairs or an unexplored edge is dug
   * through. */
  if (!bleeding) {
    if (trapDirection(view) !== null) add("disarm", "Disarm the visible trap next to the character before stepping onto it.", exposure(s) * 0.5);
    if (rubbleDirection(view, terrain) !== null) add("tunnel", "Tunnel through the rubble that blocks the way to the rest of the level.", exposure(s) * 0.5);
  }
  /* A hard fight is worth a turn spent preparing for it: a buff or an
   * activation. An easy one is not. A curing device is worth using whenever the
   * character is hurt. */
  const hardFight = s.target !== null && !out.some((offer) => classOf(offer.goal) === "attack" && offer.forecast?.viable === true) && frame.two.mean >= player.hp * 0.3;
  if (!bleeding && hardFight) {
    const buff = buffUse(view);
    if (buff !== null) add("buff", `Use ${buff.name} before the fight: it makes the character stronger for a while.`, exposure(s) * 0.6);
    const activation = activationUse(view);
    if (activation !== null) add("activate", `Activate ${activation.name} before the fight.`, exposure(s) * 0.6);
  }
  if (!bleeding && hurt) {
    const device = deviceHealUse(view);
    if (device !== null && !recovery) {
      const after = Math.min(player.maxHp, player.hp + healingAmount(view, device));
      if (after > incoming.damage || incoming.damage >= player.hp) add("device", `Use ${device.name} to restore hit points.`, damageRisk(incoming.damage, after), false, player.hp - incoming.damage, true);
      tag("device", (after - player.hp) / Math.max(1, player.maxHp - player.hp), { cost: 0.5, costNote: "a device charge" });
    }
  }
  /* A creature whose recall says it breathes is worth a resist potion first. */
  const breather = breatherInSight(view, s.awake);
  if (!bleeding && breather !== null) {
    const resist = resistUse(view);
    if (resist !== null) add("resist", `Use ${resist.name} before the ${breather.race} breathes${breather.element === null ? "" : ` ${breather.element}`}.`, exposure(s) * 0.6);
  }
  const full = packFull(view);
  if (!bleeding && !full) {
    const loot = floorTarget(lootView, terrain, saving, persona);
    if (loot?.look === true) add("fetch", `Walk ${stepsText(loot.away)} to look at ${loot.name} on the floor.`, exposure(s) + 0.02);
    else if (loot !== null) {
      const why = loot.gold ? " It is gold, which buys the aim." : loot.sellable ? " It looks worth selling." : "";
      add("fetch", `Walk ${stepsText(loot.away)} to the ${loot.name} on the floor and pick it up.${why}`, exposure(s) + 0.02);
    }
  }
  if (!bleeding && full) {
    const junk = junkInPack(view);
    if (junk !== null) add("drop_junk", `The pack is full; drop ${junk.name} to make room.`, exposure(s));
  }
  if (hasFloorObject(lootView, at) && !full) add("pick_up", "Pick up the object on the floor under the character.", exposure(s));
  const townNeedsStairs = player.depth === 0 && knownDownStairs(view, terrain).length === 0;
  /* Town explore only looks for the way down, so with a reachable staircase it has nothing to walk to. */
  const townStairsReached = player.depth === 0 && !townNeedsStairs && reachableStairs(view, terrain);
  if ((!unlit || townNeedsStairs) && !learnFirst && !bleeding && !townStairsReached && (!exploreExhausted && reachableFrontier(view, terrain) || townNeedsStairs && townUnwalked(s, terrain))) {
    add("explore", s.unseenDamage > 0 ? "Keep exploring toward unexplored ground despite the recent unexplained hits. Small hits can be endured, but an empty visible list does not prove safety." : "Walk toward the nearest unexplored ground on this level.", exposure(s) + 0.02);
  }
  if ((shallowDive || (!unlit || player.depth === 0) && !learnFirst) && !bleeding && reachableStairs(view, terrain) && cfg.descend &&
    /* In town, the stairs are the way down whenever recall cannot be: no scroll,
     * or no depth yet to return to. Shopping comes first while it is offered. */
    (player.depth > 0 || ((recall === null || player.maxDepth <= 1) && (!shopOffered || descentPolicy(judge).appetite > 0.85)))) {
    add("descend", "Walk to a known down staircase and take it to the next, more dangerous level.", exposure(s) + (1 - s.hpShare) * 0.3);
  }
  tag("leave_level", 1, FREE);
  if (recall !== null) tag("recall_town", 0.5, itemSpend(view, recall.handle, 1.5));
  /* A poison timer can expire safely in place; walking gives it no benefit. */
  if (cureless && poisonRecovery(view, judge) && !hungry(view) && !standingOnHarm(view, terrain, at) && s.unseenDamage === 0 && s.threats.length === 0) {
    add("wait", "Wait here for the poison to subside; its remaining timer leaves a health reserve and no creature is known nearby.", damageRisk(incoming.damage, player.hp), true);
  }
  if (poisonEmergency(view)) {
    if (poisonStep(s, terrain) !== null) add("step_aside", "Walk away from the creatures while poisoned; fighting and changing level cannot treat the poison.", exposure(s));
    else add("endure", "Hold here while poisoned; resting and changing level cannot treat the poison.", exposure(s));
  }
  const adequate = out.some((offer) => SURVIVAL_GOALS.has(offer.goal) && (offer.survival ?? 0) > 0);
  if (!bleeding && (hardContactGroup(s) || player.level <= 4 && s.awake.length >= 2)) {
    const take = offerTakePosition(s, terrain);
    if (take !== null) out.push(take);
  }
  for (let i = 0; i < out.length; i++) {
    const offer = out[i]!;
    let evaluated: TacticalAlternative | undefined;
    let action = offer.action;
    if (offer.goal === "recall_town") evaluated = recallForecast;
    else if (offer.goal === "phase" || offer.goal === "teleport" || offer.goal === "cast_escape") {
      const source = offer.goal === "phase" ? s.pack.phase[0] : offer.goal === "cast_escape" ? s.pack.escapeSpell[0] : s.pack.teleport.find((item) => !/Teleport Level/i.test(item.name));
      const fail = source === undefined ? null : "sidx" in source ? (view.spellInfo?.(source.sidx)?.failChance ?? source.fail) / 100 : /Staff/i.test(source.name) ? (deviceFail(view, source) ?? 50) / 100 : 0;
      evaluated = escapeAlternative(forecastPhase(frame, fail, offer.goal === "teleport"));
      action = { frame: frame.key, goal: offer.goal, target: null, source: source === undefined ? null : "sidx" in source ? { sidx: source.sidx } : { handle: source.handle }, aim: null };
    } else if ((offer.goal === "heal" && potion !== undefined) || (offer.goal === "cast_heal" && healSpell !== undefined)) {
      const source = offer.goal === "heal" ? potion! : healSpell!;
      const fail = "sidx" in source ? source.fail / 100 : 0;
      const healed = forecastHeal(frame, healingAmount(view, source), fail, "sidx" in source ? source.mana : 0, healingStatus(view, source), "handle" in source ? source.handle : undefined);
      const following = healed.recovery ? { meanLoss: 0, scenarioLoss: 0, after: healed.after, actions: 0, viable: true, unknown: [] } : healed.kill?.viable === true ? fightAlternative(healed.kill) : escapeAlternative(healed.escape);
      evaluated = { ...following, winsFight: healed.kill?.viable === true, meanLoss: healed.loss.mean + following.meanLoss, scenarioLoss: healed.loss.upper + following.scenarioLoss,
        after: healed.after - following.scenarioLoss, actions: 1 + following.actions, viable: healed.viable };
      action = { frame: frame.key, goal: offer.goal, target: null, source: "sidx" in source ? { sidx: source.sidx } : { handle: source.handle }, aim: null };
    } else if (offer.goal === "leave_level" && exit !== null && exit.route !== undefined) {
      if (exit.route.length <= 4) evaluated = escapeAlternative(forecastWalk(frame, exit.route, true), exit.route.length + 1);
    } else if (offer.goal === "break_sight") {
      const hide = sightBreakOffer(s, terrain, melee);
      if (hide !== null) evaluated = escapeAlternative(forecastWalk(frame, hide.route.route), hide.route.route.length);
    } else if (offer.goal === "retreat") {
      const step = retreatStep(s, terrain, retreatStairs(s, terrain, widen, escapeShare(judge, player.level)));
      if (step !== null) {
        const continuation = forecastRetreat(frame, step.at);
        evaluated = step.confused ?? escapeAlternative(key(step.at) === key(at) ? forecastWalk(frame, [], true) : continuation.forecast, continuation.actions);
      }
    }
    if (evaluated !== undefined) out[i] = { ...offer, forecast: evaluated, ...(action === undefined ? {} : { action }),
      risk: Math.min(["phase", "cast_escape", "teleport"].includes(offer.goal) && evaluated.unknown.includes("landing") ? 0.95 : 1, damageRisk(Math.max(0, evaluated.scenarioLoss), Math.max(1, player.hp + (offer.goal === "heal" && potion !== undefined ? healingAmount(view, potion) : 0)))),
      survival: offer.survival ?? player.hp - evaluated.scenarioLoss };
  }
  const forecastSafe = out.some((offer) => offer.forecast?.viable === true);
  if (!out.some((offer) => offer.goal === "fight")) {
    const target = s.target;
    const reason = target === null ? "no visible target within pursuit reach"
      : player.status.afraid > 0 ? "the character is afraid"
      : meleeBarred(s, target) ? "stationary or disabling melee is barred"
      : target.asleep && s.hpShare < escapeShare(judge, player.level) ? "recover before waking the target"
      : melee === undefined ? "no executable melee attack"
      : !(player.depth === 0 ? canReach(view, terrain, target.grid) : Number.isFinite(meleeFight?.approach)) ? "the target has no reachable route"
      : weakCaster ? "the fragile caster cannot approach for melee"
      : fastUnique?.id === target.id ? "the fast unique requires escape instead of pursuit"
      : s.stationary.has(target.id) ? "the target has not approached"
      : townErrand(judge, player.depth, player.level) ? "the town errand takes priority over pursuit"
      : "a ranged attack takes priority over approaching melee";
    audit?.set("fight", `not offered: ${reason}`);
  }
  const kept = out.filter((offer) => {
    if (s.open === true) {
      if (poisonEmergency(view) && (["fight", "shoot", "throw_oil", "cast_attack", "aim_wand", "descend", "explore", "rest"].includes(offer.goal) || offer.goal === "leave_level" && s.awake.length === 0 && s.unseenDamage === 0)) return false;
      return !walksIntoDeath(s, terrain, offer.goal);
    }
    if (forecastSafe && offer.forecast?.viable === false && offer.forecast.unknown.length === 0) return false;
    if (poisonEmergency(view) && (["fight", "shoot", "throw_oil", "cast_attack", "aim_wand", "descend", "explore", "rest"].includes(offer.goal) || offer.goal === "leave_level" && s.awake.length === 0 && s.unseenDamage === 0)) return false;
    if (offer.goal === "leave_level" && hunt) return false;
    if (unseenLethal && !SURVIVAL_GOALS.has(offer.goal)) return false;
    if (offer.goal === "fight" && offer.forecast?.viable !== true && player.level <= 5 && (s.hpShare < 0.6 || fastUnique !== undefined) &&
      !(melee !== undefined && melee.minimum !== null && s.target !== null && melee.minimum >= targetHp(s.target).high && melee.failure <= 0.25) &&
      out.some((other) => other.goal !== "fight" && classOf(other.goal) === "attack")) return false;
    if (offer.goal === "fight" && offer.forecast?.viable !== true && weakCaster && out.some((other) => other.goal !== "fight" && (classOf(other.goal) === "attack" || classOf(other.goal) === "escape") && (other.survival ?? 0) > 0)) return false;
    if (offer.goal === "fight" && offer.forecast?.viable !== true && player.depth > 0 && player.level <= 4 && out.some((other) =>
      ["shoot", "throw_oil", "aim_wand", "cast_attack"].includes(other.goal) && (other.survival ?? 0) > 0 && (other.progress ?? 0) > (offer.progress ?? 0))) return false;
    if (offer.goal === "fight" && offer.forecast?.viable !== true && player.depth > 0 && player.level <= 4 && s.awake.length >= 2 && !isChokeSquare(s, terrain, at) &&
      out.some((other) => (classOf(other.goal) === "escape" || other.goal === "take_position") && (other.survival ?? 0) > 0)) return false;
    if (walksIntoDeath(s, terrain, offer.goal)) return false;
    if (adequate && (offer.goal === "heal" || offer.goal === "cast_heal" || offer.goal === "device") && (offer.survival ?? 0) <= 0) return false;
    return true;
  });
  for (const offer of out) audit?.set(offer.goal, kept.includes(offer) ? "offered" : travelExclusion(s, terrain, offer.goal) !== null ? `excluded: ${travelExclusion(s, terrain, offer.goal)!}` : forecastSafe && offer.forecast?.viable === false ? "excluded: losing forecast with a viable alternative" : "excluded: combat or status preconditions");
  return kept;
}

/** A square where the character would face the threat with fewer creatures at once. */
export interface ChokeSpot {
  readonly at: Loc;
  /** Cardinal neighbours of the spot that are walls, doors or otherwise impassable. */
  readonly walls: number;
  /** True for a closed-door square, which itself narrows the front. */
  readonly door: boolean;
  /** Incoming damage for one action at the spot, from the threats now awake. */
  readonly damage: number;
  /** Damage taken walking to the spot, one action per step, against the standing damage for the same time. */
  readonly routeDamage: number;
  /** Status damage dealt to the character along the route. */
  readonly routeStatus: number;
  /** Steps from the character, along the checked route. */
  readonly steps: number;
  /**
   * The route the check priced, one grid per step, ending on the spot. Walking
   * this exact route is what makes the offer's guarantee true: the plan never
   * walks a shorter path the check never saw.
   */
  readonly route: readonly Loc[];
}

/** The number of a grid's four cardinal neighbours that are walls or otherwise impassable. */
function cardinalWalls(s: Situation, at: Loc): number {
  let walls = 0;
  for (const n of neighbours(at)) {
    if (n.x !== at.x && n.y !== at.y) continue;
    const cell = s.view.cell(n.x, n.y);
    if (cell !== null && !cell.passable) walls += 1;
  }
  return walls;
}

/** Whether a grid is itself a choke point: a closed door, or mostly walled in. */
export function isChokeSquare(s: Situation, terrain: Terrain, at: Loc): boolean {
  if (isClosedDoor(s.view, terrain, at)) return true;
  return cardinalWalls(s, at) >= TAKE_POSITION_MIN_WALLS;
}

/** One grid's place on the cheapest route found so far, with the path that reached it. */
interface RouteEntry {
  readonly at: Loc;
  readonly damage: number;
  readonly status: number;
  readonly steps: number;
  readonly path: readonly Loc[];
}

/**
 * The damage the character takes reaching every grid within a few steps, one
 * action per step, against the active threats. A grid is dropped once a step
 * would push the running total to a lethal figure, so no route through a
 * killing blow survives. Each entry keeps the path whose damage it quotes, so
 * the plan can walk exactly the route the check priced.
 */
function routeDamages(s: Situation, terrain: Terrain): Map<string, RouteEntry> {
  const at = s.view.player().grid;
  const hp = s.view.player().hp;
  const start: RouteEntry = { at, damage: 0, status: 0, steps: 0, path: [at] };
  const best = new Map<string, RouteEntry>([[key(at), start]]);
  const queue: { readonly at: Loc; readonly entry: RouteEntry }[] = [{ at, entry: start }];
  for (let head = 0; head < queue.length && head < 4000; head += 1) {
    const here = queue[head]!;
    if (here.entry.steps >= TAKE_POSITION_REACH) continue;
    for (const next of neighbours(here.at)) {
      if (!isRoutable(s.view, terrain, next)) continue;
      const step = damageFor(s, next, 1, terrain);
      const damage = here.entry.damage + step.damage;
      if (damage >= hp) continue;
      const prev = best.get(key(next));
      if (prev !== undefined && damage >= prev.damage) continue;
      const entry: RouteEntry = { at: next, damage, status: here.entry.status + step.status, steps: here.entry.steps + 1, path: [...here.entry.path, next] };
      best.set(key(next), entry);
      queue.push({ at: next, entry });
    }
  }
  return best;
}

/**
 * Find nearby choke points over ground the character remembers. A spot is a
 * choke point when at least TAKE_POSITION_MIN_WALLS of its four cardinal
 * neighbours are impassable, or the spot itself is a closed door. A spot whose
 * route takes more damage than standing still for the same number of turns, or
 * whose route leaves the character status-affected, is left out, so the persona
 * never has to choose between a worse spot and a walk through a killing blow.
 */
export function chokeSpots(s: Situation, terrain: Terrain): ChokeSpot[] {
  const player = s.view.player();
  const at = player.grid;
  if (pinned(s) || player.status.confused > 0) return [];
  const routes = routeDamages(s, terrain);
  const out: ChokeSpot[] = [];
  for (const route of routes.values()) {
    if (route.steps === 0) continue;
    const grid = route.at;
    if (!isWalkable(s.view, terrain, grid)) continue;
    const door = isClosedDoor(s.view, terrain, grid);
    const walls = cardinalWalls(s, grid);
    if (!door && walls < TAKE_POSITION_MIN_WALLS) continue;
    /* The walk costs no more than standing still as long, and neither does the walk with the one-turn wait there. */
    const spotDamage = damageFor(s, grid, 1, terrain).damage;
    if (route.damage > damageFor(s, at, route.steps, terrain).damage) continue;
    if (route.damage + spotDamage > damageFor(s, at, route.steps + 1, terrain).damage) continue;
    /* Only status beyond what standing still for the same time already brings counts. */
    if (route.status > damageFor(s, at, route.steps, terrain).status) continue;
    out.push({ at: grid, walls, door, damage: spotDamage, routeDamage: route.damage, routeStatus: route.status, steps: route.steps, route: route.path.slice(1) });
  }
  return out;
}

/** The best defensible square to step to now, judged by damage then by how walled in it is. */
export function bestChokeSpot(s: Situation, terrain: Terrain): ChokeSpot | null {
  const here = damageFor(s, s.view.player().grid, 1, terrain).damage;
  const spots = chokeSpots(s, terrain)
    .filter((spot) => spot.damage < here || spot.damage === here && (spot.door || spot.walls >= TAKE_POSITION_MIN_WALLS) && spot.steps >= 1)
    .sort((a, b) => a.damage - b.damage || b.walls - a.walls || a.routeDamage - b.routeDamage || a.steps - b.steps);
  return spots[0] ?? null;
}

/**
 * The offer Squire extends to take a defensible square nearby, when the
 * character faces a summoner, a breather, or a group. A character already in a
 * choke point has nothing to gain from another move, and the route is verified
 * against standing still for the same time, so the persona never has to choose
 * between fighting from a worse spot and walking into one.
 */
export function offerTakePosition(s: Situation, terrain: Terrain): Offer | null {
  const player = s.view.player();
  const at = player.grid;
  if (player.status.confused > 0 || player.status.afraid > 0 || player.status.blind > 0) return null;
  /* The caller has already checked hardContactGroup. */
  if (pinned(s)) return null;
  if (isChokeSquare(s, terrain, at)) return null;
  const best = bestChokeSpot(s, terrain);
  if (best === null) return null;
  const reach = stepsText(best.steps);
  const reason = best.door
    ? "the doorway narrows the front to one creature at a time"
    : best.walls >= 3
      ? "the dead end limits who can reach it together"
      : "the corridor limits who can reach it together";
  return {
    goal: "take_position",
    criteria: `Step ${reach} to a nearby choke point so ${reason}; the route has been checked and does not take more damage than standing here for the same time, and waiting there for the creature to come alone is part of the same offer.`,
    risk: damageRisk(best.damage, player.hp),
    /* The plan walks the route, then waits, so both costs bound what is left. */
    survival: Math.max(0, player.hp - best.routeDamage - best.damage),
  };
}

/**
 * A distribution cut down to the goals the escape band left. When the answer
 * put no weight on any of them, the safer ones get the weight instead.
 */
function restrictTo(dist: Readonly<Record<string, number>>, allowed: ReadonlySet<string>, offers: readonly Offer[]): Record<string, number> {
  const kept = Object.fromEntries(Object.entries(dist).filter(([goal]) => allowed.has(goal)));
  const mass = Object.entries(kept).filter(([goal]) => goal !== "none_of_these").reduce((sum, [, p]) => sum + p, 0);
  if (mass > 1e-9) return kept;
  return { ...kept, ...Object.fromEntries(offers.filter((o) => allowed.has(o.goal)).map((o) => [o.goal, 1 / (1 + o.risk * 8)])) };
}

export function createGoalPlanner(options: GoalPlannerOptions): Planner<GoalDigest> {
  const records = createDiagnosticLog(options.log, options.now);
  let planner = createCharacterPlanner(options, 0, records);
  let previous: PlayerView | null = null;
  let previousView: AgentView | null = null;
  let previousKey: string | null = null;
  let generation = 0;
  const contexts = new WeakMap<GoalDigest, number>();

  function observe(view: AgentView): boolean {
    const player = view.player();
    /* External respawns can keep the game clock running while replacing the character. */
    const identity = view.characterKey?.() ?? null;
    const born = previous !== null && !player.dead && (identity !== null && previousKey !== null && identity !== previousKey || player.depth === 0 && player.level === 1 &&
      (previous.dead || player.race !== previous.race || player.cls !== previous.cls || player.maxLevel < previous.maxLevel || player.maxExp < previous.maxExp));
    if (born) {
      planner.death?.(previousView ?? undefined);
      options.decisionMemory?.reset();
      generation += 1;
      planner = createCharacterPlanner(options, generation, records);
      options.log("A new character starts with fresh shopping, training and recovery decisions.");
    }
    const snapshot = { ...player, grid: { ...player.grid }, status: { ...player.status } };
    const turn = view.turn();
    const inventory = view.inventory();
    const equipment = view.equipment();
    const monsters = view.monsters();
    const books = view.spellbooks();
    const quiver = view.quiver?.() ?? [];
    previousView = { ...view, characterKey: () => identity, player: () => snapshot, turn: () => turn, inventory: () => inventory, equipment: () => equipment, monsters: () => monsters, spellbooks: () => books, quiver: () => quiver };
    previous = snapshot;
    previousKey = identity;
    planner.observe?.(view);
    return born;
  }

  function bind<T extends ReturnType<Planner<GoalDigest>["ask"]> | Choice | null>(result: T): T {
    if (result !== null && "context" in result && result.context !== undefined) contexts.set(result.context, generation);
    if (result === null || !("plan" in result)) return result;
    const plan = result.plan;
    const bornOn = generation;
    return { ...result, plan: { ...plan, step(view, act) {
      observe(view);
      return generation === bornOn ? plan.step(view, act) : null;
    }, end(view) {
      if (view !== undefined) observe(view);
      if (generation === bornOn) plan.end?.(view);
    } } };
  }

  return {
    observe(view) { observe(view); },
    death(view) { if (view?.characterKey?.() != null && previousKey !== null && view.characterKey() !== previousKey) return; planner.death?.(view); },
    recover(view, reason) { observe(view); return bind(planner.recover!(view, reason)); },
    ask(view) { observe(view); return bind(planner.ask(view)); },
    choose(answers, context, view, answeredBy) {
      const born = observe(view);
      const askedOn = contexts.get(context);
      if (born || askedOn !== undefined && askedOn !== generation) return bind(planner.rules!(view, "shop and train the new character"));
      return bind(planner.choose(answers, context, view, answeredBy));
    },
    rules(view, reason, stuck) { observe(view); return bind(planner.rules!(view, reason, stuck)); },
    watchdog(view, decision) { observe(view); return bind(planner.watchdog!(view, decision)); },
    trigger(view, plan) {
      if (observe(view)) return "A new character needs fresh supplies and training.";
      return planner.trigger(view, plan);
    },
  };
}

function createCharacterPlanner(options: GoalPlannerOptions, character: number, records: ReturnType<typeof createDiagnosticLog>): Planner<GoalDigest> {
  const manual = createManual(options.birthOptions);
  const { cfg, terrain, log } = options;
  const levelsPersist = (): boolean => {
    try {
      return (options.birthOptions?.() ?? []).some((option) => option.name === "birth_levels_persist" && option.value === true);
    } catch {
      return false;
    }
  };
  let actionId = 0;
  let pendingAction: { id: string; decision: string; frame: string; goal: Goal | null; command: string; turn: number; depth: number; hp: number; gold: number; grid: string; resources: readonly number[]; facts: ReturnType<typeof inventoryFacts>; mana: number; record: Readonly<Record<string, unknown>>; emitted: boolean; situation: string } | null = null;
  const meaningful: unknown[][] = [];
  let lastExit: { goal: Goal; endpoint: string; turn: number; frame: string } | null = null;
  let deathLogged = false;
  let birthLogged = false;
  let latestView: AgentView | null = null;
  let witnessedKills = 0;
  const seenCombat = new WeakSet<object>();
  let episodeId = 0;
  let episode: { id: string; target: { id: number; race: string }; depth: number; turn: number; at: number; hp: number; expenditure: { oil: number; missiles: number; cures: number; escapes: number; mana: number }; accepted: boolean; reason: string } | null = null;
  const measurements = (view: AgentView) => inventoryFacts(view, character === 0 ? options.kills?.() ?? (view.combatEvents === undefined ? null : witnessedKills) : view.combatEvents === undefined ? null : witnessedKills);
  function finishEpisode(view: AgentView, result: string): void {
    if (episode === null) return;
    const before = episode;
    episode = null;
    writeRecord(log, { event: "combat-episode", id: before.id, character, turn: view.turn(), depth: before.depth, target: before.target, accepted: before.accepted, reason: before.reason, result,
      elapsedTurns: Math.max(0, view.turn() - before.turn), elapsedMs: Math.max(0, (options.now ?? Date.now)() - before.at), hpDelta: view.player().hp - before.hp,
      expenditure: before.expenditure });
  }
  function beginEpisode(view: AgentView, target: MonsterView | null, offer?: Offer): void {
    if (episode !== null || target === null || !target.visible || view.player().depth === 0) return;
    episode = { id: `e${String(character)}:${String(++episodeId)}`, target: { id: target.id, race: target.race }, depth: view.player().depth, turn: view.turn(), at: (options.now ?? Date.now)(), hp: view.player().hp,
      expenditure: { oil: 0, missiles: 0, cures: 0, escapes: 0, mana: 0 }, accepted: false,
      reason: offer?.forecast?.viable === false ? "encounter-forecast-nonviable" : "exit-or-recovery-preferred" };
  }
  const resources = (view: AgentView): readonly number[] => { const stock = supplies(view); return [stock.cures, stock.poison, stock.phase + stock.escapes, stock.food, stock.fuel]; };
  const actionSituation = (view: AgentView): string => {
    const player = view.player();
    const cell = view.cell(player.grid.x, player.grid.y);
    return JSON.stringify([player.depth, view.knownLevel?.()?.levelId, player.hp, player.maxHp, player.sp, player.gold, player.level, player.dead,
      Object.entries(player.status).filter(([name, value]) => name !== "food" && value > 0).map(([name]) => name), hungry(view), resources(view),
      view.monsters().filter((monster) => monster.visible).map((monster) => [monster.id, monster.grid, monster.hp]),
      cell?.feat, cell === null ? 0 : knownCount(cell)]);
  };
  function observeActions(view: AgentView): void {
    const player = view.player();
    latestView = view;
    if (!birthLogged) {
      birthLogged = true;
      writeRecord(log, { event: "character-birth", id: `birth${String(character)}`, character, key: view.characterKey?.() ?? null, turn: view.turn(), depth: player.depth, ...measurements(view) });
    }
    if (pendingAction !== null) {
      const before = pendingAction;
      pendingAction = null;
      const delta = resources(view).map((count, index) => count - before.resources[index]!);
      if (episode !== null) {
        const after = measurements(view);
        episode.expenditure.oil += Math.max(0, before.facts.offense.oil - after.offense.oil);
        episode.expenditure.missiles += Math.max(0, before.facts.offense.missiles - after.offense.missiles);
        episode.expenditure.cures += Math.max(0, -delta[0]!);
        episode.expenditure.escapes += Math.max(0, before.facts.actualEscapes.scrolls + (before.facts.actualEscapes.charges ?? 0) - after.actualEscapes.scrolls - (after.actualEscapes.charges ?? 0));
        episode.expenditure.mana += Math.max(0, before.mana - player.sp);
      }
      const elapsed = view.turn() - before.turn;
      const changed = elapsed !== 0 || player.depth !== before.depth || player.hp !== before.hp || player.gold !== before.gold || key(player.grid) !== before.grid || delta.some((count) => count !== 0);
      const interrupted = !changed || elapsed === 0 || before.command === "walk" && key(player.grid) === before.grid || actionSituation(view) !== before.situation;
      if (before.emitted || interrupted) {
        if (!before.emitted) records.write(before.record);
        records.write({ event: "action-result", id: before.id, character, decision: before.decision, frame: before.frame, token: view.inputToken?.() ?? null, turn: view.turn(), depth: player.depth, levelId: view.knownLevel?.()?.levelId ?? null,
          command: before.command, result: changed ? "observed-change" : "no-observed-change", elapsed, hpDelta: player.hp - before.hp, goldDelta: player.gold - before.gold, resourcesDelta: delta, moved: key(player.grid) !== before.grid });
      }
      if (changed && !["hold", "rest"].includes(before.command)) {
        meaningful.push([before.id, before.turn, before.depth, before.goal, before.command, player.hp - before.hp]);
        if (meaningful.length > 20) meaningful.shift();
      }
    }
    for (const event of view.combatEvents?.() ?? []) {
      if (seenCombat.has(event)) continue;
      seenCombat.add(event);
      if (event.attacker === "player" && event.died && typeof event.target === "object") {
        witnessedKills++;
        if (episode?.target.id === event.target.monster) finishEpisode(view, "kill");
      }
    }
    if (episode !== null) {
      if (player.depth !== episode.depth) finishEpisode(view, "exit");
      else if (!player.dead && !view.monsters().some((monster) => monster.visible && monster.id === episode?.target.id) && journey.safeDelay(view) && player.hp >= player.maxHp * descentPolicy(personaOf()).recoveryShare) finishEpisode(view, "recovery");
    }
    if (player.dead) recordDeath(view);
  }
  function recordDeath(view?: AgentView): void {
    if (deathLogged) return;
    deathLogged = true;
    view ??= latestView ?? undefined;
    if (view !== undefined) finishEpisode(view, view.player().dead ? "death" : "terminal-delivery");
    writeRecord(log, { event: "death-actions", id: `death${String(character)}`, character, turn: view?.turn() ?? pendingAction?.turn ?? null, depth: view?.player().depth ?? pendingAction?.depth ?? null,
      ...(view === undefined ? {} : measurements(view)), terminal: view?.player().dead === true ? "observed-death" : "no-terminal-view", actions: meaningful, lastExit, unobservedCommand: pendingAction === null ? null : { id: pendingAction.id, goal: pendingAction.goal, command: pendingAction.command, hpDelta: null } });
  }
  const observedDamage = new Map<string, number>();
  const journey = createJourney(terrain, (view) => situationNow(view).unseenDamage > 0, levelsPersist, options.now, log, observedDamage, options.reflex !== false, character, records, measurements,
    (view) => safeRecovery(situationNow(view), terrain));
  journey.setPolicy(options.policy ?? "legacy");
  const openNow = (view: AgentView): boolean => options.policy === "open" && view.player().depth <= OPEN_DEPTH;
  const personaOwner: Owner = options.personaOwner ?? "model";
  const commitment = createCommitment();
  let decisionNumber = 0;
  /* The level whose way down has been offered, so a first sight of one interrupts a walk once. */
  let downTold: string | null = null;
  const levelKey = (view: AgentView): string => `${String(view.player().depth)}:${String(view.knownLevel?.()?.levelId ?? "")}`;
  const preparationNow = (view: AgentView, depth: number, persona: Persona | null = personaOf()) => journey.preparation(view, depth, persona);
  const personaOption = options.persona;
  const personaOf = typeof personaOption === "function" ? personaOption : () => personaOption ?? null;
  const flourishesNow = () => options.flourishes?.() ?? emptyFlourishes();
  function flourishView(view: AgentView): AgentView {
    const run = flourishesNow();
    const persona = personaOf();
    if (!persona?.toggles.inheritedSuperstitions || run.superstitions.length === 0) return view;
    return { ...view, inventory: () => view.inventory().map((item) => distrusted(item, run, persona) ? { ...item, activation: false } : item) };
  }
  const rng = options.rng ?? Math.random;
  const backstoryTokens = options.backstoryTokens ?? 600;
  const stateBudget = options.stateTokens ?? STATE_TOKEN_CAP;
  const floorOption = options.confidenceFloor ?? CONFIDENCE_FLOOR;
  const floorNow = (): number => (typeof floorOption === "function" ? floorOption() : floorOption);
  const gateOption = options.goalGate ?? "shadow";
  const gateNow = (): GoalGateMode => (typeof gateOption === "function" ? gateOption() : gateOption);
  /* Awake creatures seen at the last decision, so a craven persona can tell what is new. */
  let lastAwake = new Set<number>();
  /* Creatures whose grudge has been told in the log, so each is told once. */
  const grudgeNoticed = new Set<number>();
  const visitedShops = new Set<number>();
  let shopping: Plan | null = null;
  let townStock = new Map<string, number>();
  /* Studies already tried, as "level:spell", so a study the game refused is not repeated. */
  const triedStudies = new Set<string>();
  const refusedWear = new Set<number>();
  const refusedFloor = new Set<string>();
  let refusalFloorId: number | undefined;
  let itemAttempt: { code: string; handle: number | null; grid: string; worn: string; count: number } | null = null;
  let explorationPressure = 0;
  const equipmentKey = (v: AgentView) => JSON.stringify(v.equipment().map((item) => item === null ? null : [item.handle, item.tval, item.sval]));
  function lootView(v: AgentView): AgentView {
    return { ...v, cell: (x, y) => {
      const cell = v.cell(x, y);
      return cell === null || !refusedFloor.has(key({ x, y })) ? cell : { ...cell, objectCount: 0, knownObjectCount: 0 };
    } };
  }

  let decisionDepth: number | null = null;
  let descentFrom: number | null = null;
  const diveChecksAt = new Map<number, number>();
  const widenedReasons = new Set<string>();
  let levelSummary: { depth: number; turn: number; at: number; commands: number } | null = null;

  function observeLevel(view: AgentView): void {
    const depth = view.player().depth;
    const floorId = view.knownLevel?.()?.levelId;
    if (floorId !== refusalFloorId || levelSummary !== null && (levelSummary.depth !== depth || view.turn() < levelSummary.turn)) {
      refusedWear.clear();
      refusedFloor.clear();
      refused.clear();
      stalled.clear();
      sameTurn.clear();
      itemAttempt = null;
    }
    refusalFloorId = floorId;
    if (itemAttempt !== null) {
      if (itemAttempt.code === "wield" && itemAttempt.handle !== null && equipmentKey(view) === itemAttempt.worn) refusedWear.add(itemAttempt.handle);
      const cell = view.cell(view.player().grid.x, view.player().grid.y);
      if (itemAttempt.code === "pickup" && key(view.player().grid) === itemAttempt.grid && cell !== null && knownCount(cell) >= itemAttempt.count) refusedFloor.add(itemAttempt.grid);
      itemAttempt = null;
    }
    const time = (options.now ?? Date.now)();
    if (levelSummary !== null && (levelSummary.depth !== depth || view.turn() < levelSummary.turn)) {
      if (view.turn() >= levelSummary.turn && levelSummary.depth > 0) log(`level summary: depth ${String(levelSummary.depth)}, commands ${String(levelSummary.commands)}, minutes ${(Math.max(0, time - levelSummary.at) / 60000).toFixed(1)}`);
      if (view.turn() < levelSummary.turn) diveChecksAt.clear();
      widenedReasons.clear();
      levelSummary = null;
    }
    levelSummary ??= { depth, turn: view.turn(), at: time, commands: 0 };
    levelSummary.turn = view.turn();
  }

  function logDiveCheck(view: AgentView, persona: Persona | null, routeChecked: boolean, descendOffered: boolean, recalling: boolean): void {
    const player = view.player();
    if (player.depth < 1 || player.depth > 4 || knownDownStairs(view, terrain).length === 0) return;
    const time = (options.now ?? Date.now)();
    if (time - (diveChecksAt.get(player.depth) ?? -Infinity) >= 60000) {
      diveChecksAt.set(player.depth, time);
      const checks = shallowDiveChecks(view, persona);
      const policy = descentPolicy(persona);
      log(`dive check: ranged ${String(checks.ranged)}, hp===maxHp ${String(checks.fullHp)}, hp>=${String(Math.round(policy.hpShare * 100))}percent ${String(checks.hpReady)}, caster attack ${String(checks.casterAttack)}, cures plus escapes ${String(checks.reserves)}>=${String(2 * policy.reserve)}, maximum level ${String(player.maxLevel)}>=${String(checks.levelFloor)}, maxHp ${String(player.maxHp)}>=${String(checks.maxHpFloor)}, tripLight ${String(checks.tripLight)}, food ${String(checks.food)}>=${String(policy.food)}, hungry ${String(checks.hungry)}, status ready ${String(checks.statusReady)}, stair reachable ${String(reachableStairs(view, terrain))}, route checked ${String(routeChecked)}, descend enabled ${String(cfg.descend)}, recalling ${String(recalling)}, descend offered ${String(descendOffered)}.`);
    }
  }
  /* When and where Squire last read Word of Recall, for games whose view does not report a pending recall. */
  let recallRead: RecallRead | null = null;
  let descentRead: RecallRead | null = null;
  const rememberedThreats = new Map<number, { monster: MonsterView; turn: number }>();
  const pursuit = new Map<number, { grid: Loc; distance: number; since: number }>();
  let observed: { depth: number; levelId: number | undefined; hp: number; grid: Loc; turn: number } | null = null;
  let unseenHit: UnseenHit | null = null;
  let hunting: { id: number; race: string; depth: number } | null = null;
  let trainingTarget: { id: number; race: string; depth: number } | null = null;
  /* Kinds that have taken hit points from the character, which are never
   * harmless again, and how many observations each creature on this level has
   * spent next to the character without a loss. */
  const hurtBy = new Set<string>();
  const contacts = new Map<number, number>();
  /* Races that stood next to the character while it lost turns. Melee against them is not offered again. */
  const disablers = new Set<string>();
  const heldTurns = new Map<string, number[]>();
  /* Town grids walked during this visit, so a town already walked end to end is not explored again. */
  const townWalked = new Set<string>();
  function harmlessNow(view: AgentView, monster: MonsterView): boolean {
    return !hurtBy.has(monster.race) && harmlessKind(monster, view, contacts.get(monster.id) ?? 0);
  }
  function situationNow(view: AgentView, update = false, observe = update): Situation {
    view = flourishView(view);
    const player = view.player();
    const turn = view.turn();
    const levelId = view.knownLevel?.()?.levelId;
    if (observed !== null && (observed.depth !== player.depth || observed.levelId !== levelId || turn < observed.turn)) {
      rememberedThreats.clear();
      pursuit.clear();
      if (view.turn() < observed.turn) observedDamage.clear();
      unseenHit = null;
      contacts.clear();
      stillSince.clear();
      observed = null;
    }
    /* API 2 omits creatures outside perception; absence is not evidence of a kill. */
    if (observe) {
      const visible = view.monsters().filter((m) => m.visible);
      const damaged = observed !== null && player.hp < observed.hp;
      for (const monster of visible) {
        const prior = pursuit.get(monster.id);
        const distance = steps(player.grid, monster.grid);
        const approached = prior !== undefined && key(prior.grid) !== key(monster.grid) && distance < prior.distance;
        pursuit.set(monster.id, { grid: { ...monster.grid }, distance, since: prior === undefined || damaged || approached || distance <= 1 ? turn : prior.since });
      }
      const explains = (grid: Loc, damage: number) => {
        const background = incomingDamage(view, grid, 2, terrain, { monsters: [], ...(options.speedEnergy === undefined ? {} : { energy: options.speedEnergy }) }).damage;
        return starvationDamage(view) > 0 && background >= damage || visible.some((monster) => !monster.asleep && incomingDamage(view, grid, 2, terrain, { monsters: [monster], ...(options.speedEnergy === undefined ? {} : { energy: options.speedEnergy }) }).damage - background >= damage);
      };
      if (unseenHit !== null && explains(unseenHit.grid, unseenHit.damage)) unseenHit = null;
      if (observed !== null && observed.depth === player.depth && observed.hp > player.hp && !explains(observed.grid, observed.hp - player.hp) && !explains(player.grid, observed.hp - player.hp) && player.status.poisoned === 0 && player.status.cut === 0 && !standingOnHarm(view, terrain, observed.grid) && !standingOnHarm(view, terrain, player.grid)) {
        const likely = [...rememberedThreats.values()].filter((m) => steps(player.grid, m.monster.grid) <= 1).sort((a, b) => b.turn - a.turn)[0];
        unseenHit = { grid: { ...player.grid }, damage: observed.hp - player.hp, turn, ...(likely === undefined ? {} : { direction: directionToward(player.grid, likely.monster.grid) ?? undefined }) };
      }
      for (const monster of visible) rememberedThreats.set(monster.id, { monster: { ...monster, grid: { ...monster.grid }, visible: false }, turn });
      const awakeVisible = visible.filter((monster) => !monster.asleep);
      const adjacent = awakeVisible.filter((monster) => steps(player.grid, monster.grid) <= 1 || observed !== null && steps(observed.grid, monster.grid) <= 1);
      if (observed !== null && observed.depth === player.depth && observed.hp > player.hp) {
        const blamed = adjacent.length > 0 ? adjacent : awakeVisible.filter((monster) => knownSpellFlags(view, monster).length > 0);
        for (const monster of blamed) hurtBy.add(monster.race);
        if (blamed.length === 1 && player.status.poisoned === 0 && player.status.cut === 0 && starvationDamage(view) === 0 &&
          turn > observed.turn && turn - observed.turn <= turnsPerAction(player.speed, options.speedEnergy) * 1.5 &&
          !standingOnHarm(view, terrain, observed.grid) && !standingOnHarm(view, terrain, player.grid) &&
          !awakeVisible.some((monster) => monster.id !== blamed[0]!.id && monster.spellFlags.length > 0)) {
          const race = blamed[0]!.race;
          observedDamage.set(race, Math.max(observedDamage.get(race) ?? 0, observed.hp - player.hp));
        }
      } else {
        for (const monster of adjacent) contacts.set(monster.id, (contacts.get(monster.id) ?? 0) + 1);
      }
      observed = { depth: player.depth, levelId, hp: player.hp, grid: { ...player.grid }, turn };
    }
    const patience = threatMemoryTurns(openNow(view) ? null : personaOf(), player.speed, options.speedEnergy);
    for (const [id, memory] of rememberedThreats) if (turn < memory.turn || turn - memory.turn > (view.apiVersion.startsWith("2.") ? patience : 50) || rememberedCleared(view, memory.monster, memory.turn, terrain, options.speedEnergy)) rememberedThreats.delete(id);
    const unseenDamage = unseenDamageAt(unseenHit ?? undefined, player.grid, turn);
    if (player.depth !== 0) townWalked.clear();
    else if (observe) townWalked.add(key(player.grid));
    let situation = situationOf(view, dreadedNow(), stationaryNow(view, update), [...rememberedThreats.values()].map((m) => m.monster), unseenDamage, terrain, options.speedEnergy, (monster) => harmlessNow(view, monster), disablers);
    const nominated = trainingTarget?.depth === player.depth ? view.monsters().find((monster) => monster.visible && monster.id === trainingTarget?.id && monster.race === trainingTarget.race) : undefined;
    if (nominated !== undefined && !situation.awake.some((monster) => steps(player.grid, monster.grid) <= 1)) situation = { ...situation, target: nominated };
    if (hunting !== null && (hunting.depth !== player.depth || situation.target?.id !== hunting.id || situation.target.race !== hunting.race)) hunting = null;
    const threats = situation.threats.filter((monster) => !monster.visible || steps(player.grid, monster.grid) <= 1 || turn - (pursuit.get(monster.id)?.since ?? turn) <= patience);
    return { ...(openNow(view) ? { open: true as const } : {}), ...situation, threats, awake: situation.awake.filter((monster) => threats.some((threat) => threat.id === monster.id)), swarming: breedersOverwhelm(view, terrain, openNow(view) ? null : personaOf(), observedDamage), persona: openNow(view) ? null : personaOf(), observedDamage, depthMinutes: journey.depthMinutes(view), earlyStair: journey.firstStair(view), ...(hunting === null ? {} : { hunting: hunting.id }), ...(unseenHit === null ? {} : { unseenHit }), ...(player.depth === 0 ? { townWalked } : {}), breederExit: journey.breederExit(view, personaOf()), lastSeen: new Map([...rememberedThreats].map(([id, memory]) => [id, memory.turn])) };
  }
  /* Goals whose last plan ended without a command, keyed to the game turn it
   * ended on. Offering one again before time moves would repeat the same empty
   * plan, so it is left out until the turn changes. */
  const stalled = new Map<Goal, number>();
  /* Plans started for each goal on the game turn in `sameTurnAt`. A plan whose
   * commands are refused or pass no time leaves the turn where it was, so the
   * same choice would otherwise come back on every decision for good. */
  const sameTurn = new Map<Goal, number>();
  let sameTurnAt: number | null = null;
  /* Whether the last question offered the escapes held back at first, which the retreat build needs to pick its stairs as the offer did. */
  let offeredWiden = false;
  /* Whether the explore on offer may walk past the journey's stair leash. */
  let exploreUnleashed = false;
  const loops = createLoopGuard();
  const decisionMemory = options.decisionMemory ?? createDecisionMemory(options.now);
  /* A loop found and not yet answered. The next decision is a re-plan told which tactic failed. */
  let loopFound: LoopFinding | null = null;
  /* Explore loops found on this level. The ground it keeps failing to reach counts as walked out. */
  let exploreLoops = 0;
  /**
   * Closes a loop once a decision answers it, and returns the tactic that
   * decision must not repeat. The history starts over either way, so the same
   * loop is not reported again.
   */
  function settleLoop(digest: GoalDigest): Goal | null {
    if (digest.loop === undefined) return null;
    loops.reset();
    loopFound = null;
    return digest.loop.tactic;
  }

  /* The game refused these goals where the character stood. Fear, blindness,
   * confusion, darkness and low mana are already filtered out of the offers, so
   * whatever blocked the goal is something the view doesn't show, and it will
   * block it again until something here changes. */
  const refused = new Map<Goal, { readonly where: string; readonly turn: number; readonly empty?: boolean }>();

  function takeDive(view: AgentView, take = journey.dive(view, personaOf(), recallPending(view.player(), recallRead, view.turn())).take): boolean {
    const refusal = refused.get("descend");
    const held = refusal !== undefined && refusal.where === whereNow(view) && view.turn() - refusal.turn <= refusalHold(view, personaOf());
    return cfg.descend && options.focus?.()?.has("descend") !== false && !held && stalled.get("descend") !== view.turn() &&
      (sameTurnAt !== view.turn() || (sameTurn.get("descend") ?? 0) < SAME_TURN_PLANS) && take;
  }

  let exploreFailures = 0;
  let idleWaits = 0;
  let quietTactics = 0;
  let tacticHp = 0;
  let strandedRefresh = false;

  /* The model's last answer, the situation it answered and its key. It is
   * reused only for the same situation, from the model that answered most
   * recently, under the same question pack and goal policy. */
  let lastAnswer: { readonly situation: string; readonly turn: number; readonly pick: Goal; readonly model: string | null; readonly packVersion: number; readonly policyVersion: number } | null = null;
  let latestModel: string | null = null;
  const participants = new Set<string>();
  /* The fallback goal now running, with the hit points it started at, and for
   * each fallback goal whether its last two runs lost hit points. After two
   * losses in a row, another survival goal is taken if one is offered. */
  let pendingFallback: { readonly goal: Goal; readonly hp: number; readonly depth: number } | null = null;
  const fallbackLosses = new Map<Goal, boolean[]>();
  let lastFailedEscape: { readonly goal: Goal; readonly damage: number; readonly turn: number } | null = null;
  function settleFallback(view: AgentView): void {
    if (pendingFallback === null) return;
    const p = view.player();
    const lost = p.depth === pendingFallback.depth && p.hp < pendingFallback.hp;
    if (lost && classOf(pendingFallback.goal) === "escape") lastFailedEscape = { goal: pendingFallback.goal, damage: pendingFallback.hp - p.hp, turn: view.turn() };
    fallbackLosses.set(pendingFallback.goal, [...(fallbackLosses.get(pendingFallback.goal) ?? []), lost].slice(-2));
    pendingFallback = null;
  }
  function failingFallback(goal: Goal): boolean {
    const last = fallbackLosses.get(goal) ?? [];
    return last.length === 2 && last.every(Boolean);
  }

  /* The game turn on which the errand-order fallback last ended having done nothing. */

  /* How the last plan ended, told to the model at the next decision: it keeps
   * no memory between calls, so without this it cannot know that fear just
   * stopped a walk or that the game refused a command. */
  let lastOutcome: string | null = null;
  let lastOfferAudit = () => "";
  let outcomeVersion = 0;
  /* A bad level feeling is announced once, on arrival, so it is remembered for
   * as long as the character stays on that level. */
  let badFeeling: string | null = null;
  let feelingDepth = -1;
  function noteFeeling(view: AgentView): void {
    const depth = view.player().depth;
    const messages = view.messages();
    /* The game announces a feeling on arrival at every new level, so a fresh one also means a fresh floor at the same depth. */
    if (depth !== feelingDepth || arrivalFeeling(messages)) {
      feelingDepth = depth;
      badFeeling = null;
    }
    const seen = badLevelFeeling(messages);
    if (seen !== null) badFeeling = seen;
  }
  function noteOutcome(text: string): void {
    lastOutcome = text;
    outcomeVersion += 1;
  }

  /**
   * Steps over remembered ground to where the near-term goal leads, or null
   * when it leads nowhere a walk can measure. The strategy's near goal comes
   * first; without one, the chosen goal's own destination stands in.
   */
  function nearDistance(goal: Goal, view: AgentView): number | null {
    const near = options.strategy?.().nearKind ?? null;
    const goals = near === "explore" || near === null && goal === "explore" ? frontiers(view, terrain)
      : near === "down" || near === null && goal === "descend" ? knownDownStairs(view, terrain)
      : near === "leave" || near === null && (goal === "leave_level" || goal === "retreat") ? knownStairs(view, terrain)
      : null;
    if (goals === null || goals.length === 0) return null;
    const distance = flowFrom({ goals, canEnter: (grid) => isRoutable(view, terrain, grid) }).distance(view.player().grid);
    return Number.isFinite(distance) ? distance : null;
  }

  function noteStalls(goal: Goal | null, plan: Plan, view: AgentView, guard = true, offer?: Offer): Plan {
    const turn = view.turn();
    const decision = `a${String(character)}:${String(++actionId)}`;
    const frame = offer?.action?.frame ?? tacticalKey(view);
    const target = situationNow(view).target;
    beginEpisode(view, target, offer);
    let commandId = 0;
    writeRecord(log, { event: "action-offer", id: decision, character, frame, token: view.inputToken?.() ?? null, turn, depth: view.player().depth, levelId: view.knownLevel?.()?.levelId ?? null,
      goal, target: target?.id ?? null, targetHp: target === null ? null : targetHp(target), quantile: riskQuantile(personaOf()),
      action: offer?.action ?? null, forecast: offer?.forecast ?? null, carried: resources(view) });
    const refusal = (v: AgentView, command: AgentCommand | null, reason: string) => writeRecord(log, { event: "action-refused", id: decision, character, frame, token: v.inputToken?.() ?? null, turn: v.turn(), depth: v.player().depth, goal, command, reason });
    const route = (plan as Plan & { travel?: TravelRoute }).travel;
    /* Safe travel never asks the model; it runs until one of the fixed travel interrupts fires. */
    const travel = route === undefined ? null : createTravelWatch(view, { ...route, terrain, harmless: (m, v) => routineMonster(v, m) || seenOnLevel.get(m.id) === m.race });
    if (guard) plan = journey.guarded(goal, plan, view);
    const chosenOn = gearOf(view);
    const fightTarget = goal === "fight" ? situationNow(view).target?.id : undefined;
    if (goal !== null) {
      loops.chose(goal, view, nearDistance(goal, view));
      decisionMemory.begin(goal, view);
    }
    if (goal !== null) {
      if (sameTurnAt !== turn) {
        sameTurnAt = turn;
        sameTurn.clear();
      }
      sameTurn.set(goal, (sameTurn.get(goal) ?? 0) + 1);
    }
    let issued = 0;
    /* The command codes this plan sent, for the loop guard's record of a sequence the game refused. */
    const codes: string[] = [];
    let startTurn: number | null = null;
    let credited = false;
    let explorationFailed = false;
    const failedExplore = (): void => {
      if (goal === "explore" && !explorationFailed) {
        explorationFailed = true;
        exploreFailures += 1;
      }
    };
    let lastSingle: { turn: number; depth: number } | null = null;
    let expected: Expected | null = null;
    let danger: DangerMark | null = null;
    const version = outcomeVersion;
    /* An instruction counts as carried out only once a command it chose has taken game time. */
    const settle = (v: AgentView): void => {
      if (credited || goal === null || issued === 0 || startTurn === null || v.turn() === startTurn) return;
      credited = true;
      if (goal === "explore") exploreFailures = 0;
      options.orders?.carried(goal, v);
    };
    const step: Plan["step"] = (v, act) => {
      observeLevel(v);
      decisionMemory.observe(v);
      startTurn ??= v.turn();
      settle(v);
      const offeredCommand = plan.step(v, act);
      let proposed = journey.stairCommand(v, offeredCommand);
      let unsafe = proposed === null || goal === null ? null : unsafeStep(goal, proposed, v);
      if (goal === "explore" && journey.breederExit(v) && (proposed === null || unsafe !== null)) {
        const why = unsafe ?? plan.refusal?.() ?? "the breeder exit has no executable exploration step";
        log(`explore switches to recovery: ${why}`);
        proposed = recover(v, why).plan.step(v, act);
        unsafe = null;
      }
      const handle = (proposed?.args as { readonly handle?: number } | undefined)?.handle;
      const refusedItem = proposed?.code === "pickup" && refusedFloor.has(key(v.player().grid)) || proposed?.code === "wield" && handle !== undefined && refusedWear.has(handle);
      const distrustedCommand = unsafe === null && !refusedItem && proposed !== null && distrustedUse(proposed, v, flourishesNow(), personaOf());
      const command = proposed !== null && (unsafe !== null || refusedItem || distrustedCommand) ? null : proposed;
      lastSingle = command !== null && SINGLE_ACTION.has(command.code) ? { turn: v.turn(), depth: v.player().depth } : null;
      if (unsafe !== null) {
        refusal(v, proposed, unsafe);
        if (issued === 0 && goal !== null) {
          refused.set(goal, { where: whereNow(v), turn: v.turn(), empty: true });
          log(`${goal} ended without a command: ${unsafe}`);
        }
        noteOutcome(`${plan.label} stopped: ${unsafe}`);
        return null;
      }
      /* The command answers the game's prompt with the target it was chosen for, and is never sent when that target is gone. */
      const gone = command === null ? null : unboundTarget(command, v, chosenOn);
      if (gone !== null) {
        refusal(v, proposed, gone);
        if (goal !== null) stalled.set(goal, v.turn());
        if (goal !== null && issued === 0) {
          refused.set(goal, { where: whereNow(v), turn: v.turn(), empty: true });
          log(`${goal} ended without a command: ${gone}.`);
        }
        noteOutcome(`${plan.label} cancelled: ${gone}`);
        return null;
      }
      if (command === null && unsafe === null && (issued === 0 || offeredCommand !== null || plan.refusal?.() != null)) refusal(v, offeredCommand, plan.refusal?.() ?? (refusedItem ? "item-refused-on-this-floor" : distrustedCommand ? "inherited-item-distrust" : offeredCommand !== null ? "stair-reversal-guard" : "no-executable-command"));
      if (command !== null) {
        if (episode !== null && goal !== null && classOf(goal) === "attack") { episode.accepted = true; episode.reason = offer?.forecast?.viable === false ? "least-loss-attack" : "executable-attack"; }
        journey.noteCommand(goal, command, v);
        const player = v.player();
        const id = `${decision}.${String(++commandId)}`;
        const record = { event: "action-command", id, character, decision, frame, token: v.inputToken?.() ?? null, turn: v.turn(), depth: player.depth, levelId: v.knownLevel?.()?.levelId ?? null, goal, command };
        const situation = actionSituation(v);
        const routine = goal === "explore" && ["walk", "search", "hold"].includes(command.code) && !v.monsters().some((monster) => monster.visible);
        const emitted = records.actionCommand(record, situation, routine);
        pendingAction = { id, decision, frame, goal, command: command.code, turn: v.turn(), depth: player.depth, hp: player.hp, gold: player.gold, grid: key(player.grid), resources: resources(v), facts: measurements(v), mana: player.sp, record, emitted, situation };
        idleWaits = goal === "wait" || goal === "endure" ? idleWaits + 1 : 0;
        quietTactics = ["wait", "endure", "step_aside"].includes(goal ?? "") && v.player().hp >= tacticHp ? quietTactics + 1 : 0;
        tacticHp = v.player().hp;
        issued += 1;
        if (levelSummary !== null) levelSummary.commands += 1;
        if (command.code === "descend") descentFrom = v.player().depth;
        if (command.code === "wield" || command.code === "pickup") {
          const args = command.args as { readonly handle?: number } | undefined;
          itemAttempt = { code: command.code, handle: args?.handle ?? null, grid: key(v.player().grid), worn: equipmentKey(v), count: v.cell(v.player().grid.x, v.player().grid.y) === null ? 0 : knownCount(v.cell(v.player().grid.x, v.player().grid.y)!) };
        }
        codes.push(command.code);
        loops.command(command, v);
        expected = expectationOf(command, v);
        danger = DANGER_CODES.has(command.code) || v.monsters().some((m) => m.visible && !harmlessNow(v, m)) ? dangerMark(command, v) : null;
      }
      /* A plan that ends with no game time passed changed nothing: either it
       * issued no command, or the game refused every one it issued (a spell
       * while confused, a blocked step). Asking again this turn would repeat it. */
      else if (issued === 0 || v.turn() === startTurn) {
        failedExplore();
        if (goal !== null) stalled.set(goal, v.turn());
        if (goal !== null && issued > 0) {
          refused.set(goal, { where: whereNow(v), turn: v.turn() });
          const why = refusalOf(goal, v);
          loops.failed(goal, codes, `the game refused it${why === null ? "" : ` ${why}`}`, v);
          noteOutcome(`${plan.label}: the game refused it${why === null ? "" : ` ${why}`}, and no game time passed.`);
        } else {
          /* A blocked route needs a short pause before another attempt from this position. */
          if (goal !== null) refused.set(goal, { where: whereNow(v), turn: v.turn(), empty: true });
          const why = plan.refusal?.() ?? (goal === null ? null : refusalOf(goal, v)) ?? (goal === "step_aside" ? "no adjacent safe square exists" : goal === "explore" ? journey.blocked(v) ?? "no executable first step reaches the selected frontier" : "the goal's preconditions have no executable action in this view");
          log(`${goal ?? plan.label} ended without a command: ${why}. ${lastOfferAudit()}`);
          noteOutcome(`${plan.label}: ${why}; no game time passed.`);
        }
      } else if (outcomeVersion === version) {
        noteOutcome(`${plan.label}: done.`);
      }
      return command;
    };
    /* Actions the character lost since its last one-action command. */
    const lostActions = (v: AgentView): number => {
      if (lastSingle === null || v.player().depth !== lastSingle.depth) return 0;
      return Math.floor((v.turn() - lastSingle.turn) / turnsPerAction(v.player().speed, options.speedEnergy)) - 1;
    };
    /* What the last command left that it should not have: no game time passed,
     * a walk onto open ground that did not move the character, or a pickup that
     * left the object on the floor. Any of these ends the plan. A refusal is
     * recorded as the plan's own end would record it. */
    const mismatch = (v: AgentView): string | null => {
      const found = mismatchOf(v);
      if (found !== null && goal !== null) loops.failed(goal, codes, found.replace(/(?:, and no game time passed)?\.$/, ""), v);
      return found;
    };
    const mismatchOf = (v: AgentView): string | null => {
      const was = expected;
      expected = null;
      if (was === null) return null;
      const p = v.player();
      if (p.dead || p.depth !== was.depth) return null;
      if (v.turn() === was.turn) {
        if (TIMELESS.has(was.code)) return null;
        failedExplore();
        if (goal !== null) stalled.set(goal, v.turn());
        const why = goal === null ? null : refusalOf(goal, v);
        if (goal !== null && v.turn() === startTurn) refused.set(goal, { where: whereNow(v), turn: v.turn() });
        return `the game refused the ${was.code} command${why === null ? "" : ` ${why}`}, and no game time passed.`;
      }
      const stayed = p.grid.x === was.grid.x && p.grid.y === was.grid.y;
      if (was.walks && stayed) return "the step left the character where it was.";
      if (was.code === "pickup" && was.underfoot > 0 && stayed) {
        const cell = v.cell(p.grid.x, p.grid.y);
        if (cell !== null && knownCount(cell) >= was.underfoot) return "the object is still on the floor after picking it up.";
      }
      return null;
    };
    /* Whether the danger grew since the last command that could change it:
     * hit points fell a band, a status effect landed, or a creature woke. */
    const dangerRose = (v: AgentView): string | null => {
      const was = danger;
      danger = null;
      if (was === null) return null;
      const p = v.player();
      const health = HEALTH_ORDER.indexOf(healthBand(p.hp, p.maxHp));
      if (health >= 0 && health < was.health) return `hit points fell to ${String(p.hp)} of ${String(p.maxHp)} (${healthBand(p.hp, p.maxHp)}).`;
      const landed = DANGER_STATUS.filter((name) => p.status[name] > 0 && !was.status.includes(name));
      if (landed.length > 0) return `the character is now ${landed.join(" and ")}.`;
      const woke = v.monsters().find((m) => m.visible && !m.asleep && m.id !== was.struck && m.id !== fightTarget && !was.awake.has(m.id) && !harmlessNow(v, m));
      if (woke !== undefined) return `the ${woke.race} is awake and in view.`;
      return null;
    };
    return { ...plan, step, settle, goal, lostActions, mismatch, dangerRose, ...(travel === null ? {} : { travelWatch: travel }) } as Plan;
  }

  /** What a command should change, read back by `mismatch` before the next step. */
  function expectationOf(command: AgentCommand, v: AgentView): Expected {
    const p = v.player();
    let walks = false;
    if (command.code === "walk" && command.dir !== undefined) {
      const dir = DIRECTIONS.find((d) => d.key === command.dir);
      const to = dir === undefined ? null : { x: p.grid.x + dir.dx, y: p.grid.y + dir.dy };
      const cell = to === null ? null : v.cell(to.x, to.y);
      /* Confusion turns a step aside, and a closed door or a creature in the way takes the step without moving. */
      walks = to !== null && cell !== null && cell.known && cell.passable && !terrain.isClosedDoor(cell.feat) && p.status.confused === 0 && !v.monsters().some((m) => m.grid.x === to.x && m.grid.y === to.y);
    }
    const here = v.cell(p.grid.x, p.grid.y);
    return { code: command.code, turn: v.turn(), depth: p.depth, grid: { ...p.grid }, walks, underfoot: here === null ? 0 : knownCount(here) };
  }

  /** The danger as it stands when a command that can change it goes out. */
  function dangerMark(command: AgentCommand, v: AgentView): DangerMark {
    const p = v.player();
    const dir = command.dir === undefined ? undefined : DIRECTIONS.find((d) => d.key === command.dir);
    const struckAt = dir === undefined ? null : { x: p.grid.x + dir.dx, y: p.grid.y + dir.dy };
    /* A potion, scroll or stair takes no aim, so a target left from an earlier shot is not what it struck. */
    const aimed = struckAt === null && AIMED_CODES.has(command.code) ? (v.target?.()?.midx ?? null) : null;
    const struck = struckAt === null ? aimed : (v.monsters().find((m) => m.grid.x === struckAt.x && m.grid.y === struckAt.y)?.id ?? null);
    return {
      health: HEALTH_ORDER.indexOf(healthBand(p.hp, p.maxHp)),
      status: DANGER_STATUS.filter((name) => p.status[name] > 0),
      awake: new Set(v.monsters().filter((m) => m.visible && !m.asleep).map((m) => m.id)),
      struck,
    };
  }

  /**
   * The reason an errand's next step is unsafe, or null: a blow at a creature
   * that paralyses, a step onto lava, or a step to where a creature in view can
   * kill the character before its next action.
   */
  function unsafeStep(goal: Goal, command: AgentCommand, v: AgentView): string | null {
    if (WALKS.has(goal) && walksIntoDeath(situationNow(v), terrain, goal)) return "recover or break contact before travel.";
    if (poisonEmergency(v) && (classOf(goal) === "attack" || goal === "explore")) return "the poison must be treated before fighting or exploring.";
    if (poisonEmergency(v) && command.code === "rest") return "the poison must be treated before resting.";
    if (command.code !== "walk" && command.code !== "melee" || command.dir === undefined) return null;
    const p = v.player();
    const dir = DIRECTIONS.find((d) => d.key === command.dir);
    if (dir === undefined) return null;
    const to = { x: p.grid.x + dir.dx, y: p.grid.y + dir.dy };
    const s = situationNow(v);
    const there = v.monsters().find((m) => m.visible && m.grid.x === to.x && m.grid.y === to.y);
    if (besideParalysingGazer(v, to)) return "the next step enters a paralysing gaze's reach.";
    if (besideStationaryThreat(v, to)) return "the next step comes within melee reach of a stationary creature.";
    if (there !== undefined && meleeBarred(s, there)) return `the next step would strike the ${there.race}, and a blow at it can leave the character unable to move.`;
    if (standingOnHarm(v, terrain, to) && !standingOnHarm(v, terrain, p.grid)) return "the next step is onto lava or other ground that burns.";
    if (!WALKS.has(goal)) return null;
    if (s.open !== true && p.depth > 0 && p.level <= 4 && (goal === "explore" || goal === "fetch")) {
      const contact = incomingDamage(v, to, 1, terrain, { ...combatContext(s).facts, creaturesOnly: true });
      if (contact.damage > p.hp * descentPolicy(personaOf()).risk || contact.status > 0) return "the next step enters a creature's attack reach before recovery or combat.";
    }
    const damage = creatureDamageFor(s, to, terrain);
    if (damage > 0 && damage >= p.hp && !(goal === "descend" && stairsUnderfoot(s, terrain))) return `the next step leads where a creature in view can kill the character before it acts again.`;
    return null;
  }

  /** The dashboard reason for handing back with nothing to offer. */
  function nothingToDo(v: AgentView, tried: readonly Goal[]): string {
    if (tried.length > 0) {
      const wait = refused.has("wait") ? "waiting a turn here either was refused by the game or did nothing" : stalled.has("wait") ? "waiting a turn passed no game time" : "waiting a turn is not safe here";
      return `Squire has nothing left to try here: ${tried.join(", ")} came to nothing this turn, and ${wait}.`;
    }
    if (knownDownStairs(v, terrain).length > 0 && !reachableStairs(v, terrain)) {
      return "Squire can see nothing to do here: a down staircase is known, but no remembered ground leads to it, and nothing unexplored can be reached.";
    }
    return "Squire can see nothing to do here: no creature to fight, nothing unexplored, and no known way down.";
  }

  /** The cause of a refusal, when the view shows one. */
  function refusalOf(goal: Goal, v: AgentView): string | null {
    const p = v.player();
    if (goal === "fight" && p.status.afraid > 0) return "while the character is afraid";
    if (READS.has(goal) && !canRead(v)) {
      return p.status.blind > 0 ? "while the character is blind" : p.status.confused > 0 ? "while the character is confused" : "because it is too dark here to read";
    }
    return null;
  }

  /** The character's depth, grid, health, status and the awake creatures around it. */
  function whereNow(v: AgentView): string {
    const p = v.player();
    const awake = awakeInSight(v.monsters()).map((m) => `${String(m.id)}@${String(m.grid.x)},${String(m.grid.y)}`).sort();
    return JSON.stringify([p.depth, p.grid.x, p.grid.y, healthBand(p.hp, p.maxHp), statusOf(v, canRead(v)), awake]);
  }

  /* A fight the model chose may wake a sleeper: the state says which creatures
   * are asleep, so waking one is part of the choice. */
  const fightCfg: SquireCfg = { ...cfg, wakeSleepers: true };

  function context(view: AgentView, act: AgentActions, progress: Progress, with_: SquireCfg = cfg): SquireContext {
    return { view: flourishView(view), act, terrain, cfg: with_, progress, log };
  }

  /* Creatures seen on this level. One that steps out of the light and back is
   * not news: at night in town that happens every few turns, and treating it
   * as new ended every plan before it got anywhere. */
  let seenDepth = -1;
  const seenOnLevel = new Map<number, string>();
  function noteSeen(view: AgentView): void {
    const depth = view.player().depth;
    if (depth !== seenDepth) {
      seenDepth = depth;
      seenOnLevel.clear();
      breedersOnLevel.clear();
    }
    /* The game reuses a dead creature's id for the next one it makes, so an id
     * that comes back as another kind is news. An id missing from the list is
     * kept: some games list only the creatures in view, and forgetting those
     * made Farmer Maggot news each time he stepped back into the light. */
    for (const m of view.monsters()) {
      if (!m.visible) continue;
      seenOnLevel.set(m.id, m.race);
      if (m.raceFlags.includes("MULTIPLY")) breedersOnLevel.add(m.race);
    }
  }

  /* Kinds of breeder already seen on this level. One more of them coming into
   * view is how breeding looks, not news, even beside the character: a worm
   * mass ended a plan every turn. Damage from one still stops the plan by the
   * hit point rules. */
  const breedersOnLevel = new Set<string>();
  function routineBreeder(m: MonsterView): boolean {
    return m.raceFlags.includes("MULTIPLY") && breedersOnLevel.has(m.race);
  }

  function routineMonster(view: AgentView, monster: MonsterView): boolean {
    return harmlessNow(view, monster) || routineBreeder(monster) && incomingDamage(view, view.player().grid, 1, terrain, { observedDamage, monsters: [monster], ...(options.speedEnergy === undefined ? {} : { energy: options.speedEnergy }) }).damage < Math.max(1, view.player().maxHp * DAMAGE_SHARE_REDECIDE);
  }

  function watch(view: AgentView): Watcher {
    const player = view.player();
    const hurt = player.maxHp > 0 && player.hp <= player.maxHp * cfg.retreatFraction;
    noteSeen(view);
    const watcher = createWatcher(view, {
      /* Already under the line: crossing it again is not news, but every
       * further blow is, so the model is asked again after each one. Poison
       * and bleeding cost a point every turn, which would end every plan at
       * once, so then only the damage-share rule below applies. */
      stopOnAnyDamage: (hurt || !view.monsters().some((monster) => monster.visible && !monster.asleep)) && player.status.poisoned === 0 && player.status.cut === 0,
      stopOnNewCreature: true,
      stopOnLowHealth: !hurt,
      retreatFraction: cfg.retreatFraction,
      /* Above the line, a big blow or a run of smaller ones is news too. */
      stopOnDamageShare: DAMAGE_SHARE_REDECIDE,
      /* One more breeder of a kind already counted does not end the plan,
       * unless one of its actions could cost a tenth of the character's maximum
       * hit points. */
      routine: (monster) => routineMonster(view, monster),
    });
    const races = new Map(view.monsters().map((m) => [m.id, m.race]));
    for (const [id, race] of seenOnLevel) {
      if ((races.get(id) ?? race) === race) watcher.acknowledge(id);
      else seenOnLevel.delete(id);
    }
    return watcher;
  }

  /** Town errands obey the same interruption rules as dungeon errands. */
  function watched(plan: Plan, view: AgentView): WatchedPlan {
    return { label: plan.label, watcher: watch(view), step: (v, act) => plan.step(v, act) };
  }

  /** Run a mission as a plan. The mission's own stop ends the plan. */
  function missionPlan(label: string, mission: Mission, view: AgentView, with_: SquireCfg = cfg, limit = Infinity): WatchedPlan {
    const progress = newProgress(view.player().depth);
    const player = view.player();
    /* A plan chosen while already under the retreat line would otherwise end
     * before its first step. The outer watcher stops it on the next blow instead. */
    const hurt = player.maxHp > 0 && player.hp <= player.maxHp * with_.retreatFraction;
    /* The plan's own watcher decides what counts as a new creature, using what
     * was seen on this level, so the mission's watcher leaves that to it. */
    const missionCfg = { ...with_, stopOnNewCreature: false, ...(hurt ? { stopOnLowHealth: false } : {}) };
    let begun = false;
    let done = false;
    /* The game can refuse a command without spending time, such as a blow from
     * an afraid character. Nothing then changes for the watcher to notice, so
     * the errand would repeat the refused command forever. */
    let lastTurn: number | null = null;
    let refused = 0;
    let refusal: string | null = null;
    return {
      label,
      refusal: () => refusal,
      watcher: watch(view),
      step(v, act) {
        if (done || progress.steps >= limit) return null;
        const turn = v.turn();
        refused = lastTurn !== null && turn === lastTurn ? refused + 1 : 0;
        if (refused >= REFUSED_COMMANDS) {
          done = true;
          log(`${label}: the game refused the last command and no time passed.`);
          noteOutcome(`${label}: the game refused the command and no time passed.`);
          return null;
        }
        const ctx = context(v, act, progress, missionCfg);
        if (!begun) {
          begun = true;
          const declined = mission.begin(ctx);
          if (declined !== null) {
            refusal = declined.detail;
            done = true;
            log(`${label}: ${declined.detail}`);
            noteOutcome(`${label}: ${declined.detail}`);
            return null;
          }
        }
        const decision = mission.step(ctx);
        if (isStop(decision)) {
          refusal = decision.stop.detail;
          done = true;
          log(`${label}: ${decision.stop.detail}`);
          noteOutcome(`${label}: ${decision.stop.detail}`);
          return null;
        }
        lastTurn = turn;
        return decision.command;
      },
    };
  }

  /** A plan of commands worked out one at a time, ending when `next` returns null. */
  function stepsPlan(
    label: string,
    view: AgentView,
    next: (ctx: SquireContext, stepIndex: number) => AgentCommand | null,
  ): WatchedPlan {
    const progress = newProgress(view.player().depth);
    let index = 0;
    let done = false;
    return {
      label,
      watcher: watch(view),
      step(v, act) {
        if (done) return null;
        const command = next(context(v, act, progress), index);
        index += 1;
        if (command === null) done = true;
        return command;
      },
    };
  }

  /** A plan that travels without asking the model, stopped by the fixed travel interrupts. */
  function travelling(plan: WatchedPlan, route: TravelRoute): WatchedPlan {
    return { ...plan, travel: route } as WatchedPlan;
  }

  /** One command, then a new decision. */
  function once(label: string, view: AgentView, command: (ctx: SquireContext) => AgentCommand | null): WatchedPlan {
    return stepsPlan(label, view, (ctx, i) => (i === 0 ? command(ctx) : null));
  }

  /** One command aimed at the creature the option named: set the target, then issue it. A creature no longer in view cancels it. */
  function atTarget(label: string, view: AgentView, command: (ctx: SquireContext) => AgentCommand | null, ball = false, targetId?: number): WatchedPlan {
    const named = targetId ?? situationNow(view).target?.id ?? null;
    return once(label, view, (ctx) => {
      const s = situationNow(ctx.view);
      if (named === null) return null;
      const target = ctx.view.monsters().find((m) => m.id === named && m.visible);
      if (target === undefined) {
        noteOutcome(`${label} cancelled: the creature it was aimed at is out of sight.`);
        return null;
      }
      if (ball && ctx.view.blastArea !== undefined && ctx.view.projectionPath !== undefined) {
        const aim = bestBallAim(ctx.view, s.awake, target);
        if (aim === null) return null;
        ctx.act.setTargetLocation(aim.x, aim.y);
      } else if (!ctx.act.setTargetMonster(target.id)) return null;
      return command(ctx);
    });
  }

  /**
   * A volley: fire at the one target the model chose until it dies, leaves
   * sight, the line of fire closes, or the ammunition runs out. Only built when
   * the view can report the line of fire, so an older game keeps the single
   * shot.
   */
  function volleyPlan(goal: RangedGoal, label: string, view: AgentView, spellSidx?: number): WatchedPlan {
    const target = situationNow(view).target;
    if (target === null) return once("no target", view, () => null);
    const next = volleySteps(goal, target.id, spellSidx, (v) => combatContext(situationNow(v)));
    return stepsPlan(label, view, (ctx) => next(ctx));
  }

  /** The command that consumes one buff, resist, device or activation. */
  function useCommand(ctx: SquireContext, use: CombatUse): AgentCommand {
    switch (use.how) {
      case "cast": return ctx.act.cast(use.sidx);
      case "quaff": return ctx.act.quaff(use.handle);
      case "read": return ctx.act.read(use.handle);
      case "staff": return ctx.act.useStaff(use.handle);
      case "rod": return ctx.act.zapRod(use.handle);
      case "activate": return ctx.act.activate(use.handle);
    }
  }

  /** Whether the character is saving for a priced aim it cannot yet afford. */
  function savingFor(view: AgentView): boolean {
    const aims = options.strategy?.().aims ?? [];
    const gold = view.player().gold;
    return aims.some((aim) => aim.how === "save" && aim.price !== null && gold < aim.price);
  }

  function packSpellName(view: AgentView, sidx: number): string {
    return view.spellbooks().flatMap((book) => book.spells).find((spell) => spell.sidx === sidx)?.name ?? "";
  }

  function build(goal: Goal, view: AgentView, action?: ActionBinding): Plan {
    view = flourishView(view);
    if (action !== undefined && action.frame !== tacticalKey(view)) {
      noteOutcome("The selected action expired because its public frame changed.");
      return once("reconsider the changed frame", view, () => null);
    }
    if (action !== undefined && action.target !== null && ["shoot", "throw_oil", "aim_wand", "cast_attack"].includes(goal)) {
      const spell = action.source !== null && "sidx" in action.source ? action.source.sidx : undefined;
      const handle = action.source !== null && "handle" in action.source ? action.source.handle : undefined;
      const targetId = action.target;
      const spellName = spell === undefined ? "" : packSpellName(view, spell);
      if (goal === "cast_attack" && spell !== undefined && /ball|orb|cloud|storm/i.test(spellName)) {
        return atTarget(`cast ${spellName}`, view, (ctx) => combatOptions(situationNow(ctx.view), "cast_attack").some((a) => a.source !== null && "sidx" in a.source && a.source.sidx === spell) ? ctx.act.cast(spell) : null, true, targetId);
      }
      const next = volleySteps(goal as RangedGoal, targetId, spell, (v) => combatContext(situationNow(v)), handle);
      return volleyAvailable(view) ? stepsPlan(goal, view, next) : once(goal, view, next);
    }
    const pack = readPack(view);
    switch (goal) {
      case "endure":
        return once("wait for an opening", view, (ctx) => ctx.act.hold());
      case "step_aside":
        return once("try another safe step", view, (ctx) => {
          const s = situationNow(ctx.view);
          const at = ctx.view.player().grid;
          const escape = disablingStep(s, terrain) ?? (poisonEmergency(ctx.view) ? poisonStep(s, terrain) : null);
          if (escape !== null) return ctx.act.move(directionToward(at, escape)!);
          /* Poison and cuts hurt on every square alike, so only creatures count here, as in the offer. */
          const safe = neighbours(at).filter((grid) => isWalkable(ctx.view, terrain, grid) && !standingOnHarm(ctx.view, terrain, grid) && !ctx.view.monsters().some((m) => m.visible && steps(m.grid, grid) <= 1) && creatureDamageFor(s, grid, terrain) < ctx.view.player().hp);
          const next = safe[Math.floor(rng() * safe.length)];
          const dir = next === undefined ? null : directionToward(at, next);
          return dir === null ? null : ctx.act.move(dir);
        });
      case "swing_unseen":
        return once("swing at the unseen attacker", view, (ctx) => {
          if (ctx.view.player().status.afraid > 0) return null;
          const s = situationNow(ctx.view);
          const remembered = s.threats.filter((monster) => !monster.visible && !monster.asleep && steps(ctx.view.player().grid, monster.grid) <= 1)
            .sort((a, b) => (s.lastSeen.get(b.id) ?? 0) - (s.lastSeen.get(a.id) ?? 0))[0];
          const dir = s.unseenHit?.direction ?? (remembered === undefined ? null : directionToward(ctx.view.player().grid, remembered.grid)) ?? DIRECTIONS[Math.floor(rng() * DIRECTIONS.length)]!.key;
          return ctx.act.melee(dir);
        });
      case "cast_area":
      case "unseen_staff":
      case "unseen_wand":
      case "unseen_rod":
        return once("answer the unseen attacker", view, (ctx) => {
          const s = situationNow(ctx.view);
          if (s.unseenDamage <= 0) return null;
          const source = unseenAttacks(ctx.view, goal, ctx.view.player().depth > 0 && ctx.view.player().gold < RECALL_MIN_GOLD && !reachableAnyStairs(ctx.view, terrain) && reachableFrontier(ctx.view, terrain))[0];
          if (source === undefined) return null;
          const dir = s.unseenHit?.direction ?? DIRECTIONS[Math.floor(rng() * DIRECTIONS.length)]!.key;
          const offset = DIRECTIONS.find((d) => d.key === dir)!;
          const at = ctx.view.player().grid;
          ctx.act.setTargetLocation(at.x + offset.dx, at.y + offset.dy);
          return source.how === "wand" ? ctx.act.aimWand(source.handle) : useCommand(ctx, source);
        });
      case "recall_town":
      case "recall_dungeon": {
        const item = recallItem(view);
        if (item === null) return once("no recall scroll", view, () => null);
        recallRead = { turn: view.turn(), depth: view.player().depth };
        return watched(recallPlan(item), view);
      }
      case "shop":
        return watched(shopping ??= townTripPlan(terrain, personaOf(), visitedShops, log, options.strategy?.().aims ?? [], flourishesNow, options.strategy, options.purchaseOrder, options.strategy?.().homeStock, options.strategy?.().saveHomeStock, { character, trip: journey.townTripId, purchased: journey.purchased }), view);
      case "fight":
        return missionPlan("fight", autofight(action?.target ?? situationNow(view).target?.id, view.player().depth > 0), view, fightCfg);
      case "shoot": {
        if (volleyAvailable(view)) return volleyPlan("shoot", "shoot", view);
        const target = situationNow(view).target;
        const next = target === null ? () => null : volleySteps("shoot", target.id, undefined, (v) => combatContext(situationNow(v)));
        return once("shoot", view, next);
      }
      case "throw_oil": {
        if (volleyAvailable(view)) return volleyPlan("throw_oil", "throw oil", view);
        const target = situationNow(view).target;
        const next = target === null ? () => null : volleySteps("throw_oil", target.id, undefined, (v) => combatContext(situationNow(v)));
        return once("throw oil", view, next);
      }
      case "aim_wand": {
        const wand = pack.attackWand[0];
        if (volleyAvailable(view)) return volleyPlan("aim_wand", `aim ${wand?.name ?? "a wand"}`, view);
        const target = situationNow(view).target;
        const next = target === null ? () => null : volleySteps("aim_wand", target.id, undefined, (v) => combatContext(situationNow(v)));
        return once(`aim ${wand?.name ?? "a wand"}`, view, next);
      }
      case "cast_attack": {
        const cast = combatOptions(situationNow(view), "cast_attack")[0];
        const spell = cast?.source !== null && cast?.source !== undefined && "sidx" in cast.source ? cast.source : undefined;
        const label = `cast ${spell?.name ?? "a spell"}`;
        const ball = spell !== undefined && /(?:ball|orb|cloud|storm)/i.test(spell.name);
        /* A ball is aimed afresh every cast to keep the blast off the
         * character, so only bolts volley. */
        if (!ball && spell !== undefined && volleyAvailable(view)) return volleyPlan("cast_attack", label, view, spell.sidx);
        return atTarget(label, view, (ctx) => {
          const usable = spell !== undefined && combatOptions(situationNow(ctx.view), "cast_attack").some((attack) => attack.source !== null && "sidx" in attack.source && attack.source.sidx === spell.sidx);
          return usable ? ctx.act.cast(spell!.sidx) : null;
        }, ball);
      }
      case "heal": {
        const potion = healingPotion(view, damageFor(situationNow(view)).damage);
        return once(`drink ${potion?.name ?? "a potion"}`, view, (ctx) => {
          const s = situationNow(ctx.view);
          if (!offersFor(s, cfg, terrain).some((offer) => offer.goal === "heal")) return null;
          const now = healingPotion(ctx.view, damageFor(s).damage);
          if (action?.source !== null && action?.source !== undefined && "handle" in action.source && now?.handle !== action.source.handle) return null;
          return now === undefined ? null : ctx.act.quaff(now.handle);
        });
      }
      case "cast_heal": {
        const spell = healingSpell(view, damageFor(situationNow(view)).damage);
        return once(`cast ${spell?.name ?? "a spell"}`, view, (ctx) => {
          const s = situationNow(ctx.view);
          if (!offersFor(s, cfg, terrain).some((offer) => offer.goal === "cast_heal")) return null;
          const now = healingSpell(ctx.view, damageFor(s).damage);
          if (action?.source !== null && action?.source !== undefined && "sidx" in action.source && now?.sidx !== action.source.sidx) return null;
          return now === undefined ? null : ctx.act.cast(now.sidx);
        });
      }
      case "quaff_unknown":
      case "read_unknown": {
        const kind = goal === "quaff_unknown" ? "potion" : "scroll";
        const item = unknownFlavours(view, kind)[0];
        return once(goal === "quaff_unknown" ? "drink an unknown potion" : "read an unknown scroll", view, (ctx) => {
          if (item === undefined || kind === "scroll" && (!unknownScrollReady(ctx.view, personaOf()) || !safeRecovery(situationNow(ctx.view), terrain))) return null;
          return kind === "potion" ? ctx.act.quaff(item.handle) : ctx.act.read(item.handle);
        });
      }
      case "phase": {
        const scroll = pack.phase[0];
        return once("phase away", view, (ctx) => scroll === undefined ? null : ctx.act.read(scroll.handle));
      }
      case "cast_escape": {
        const spell = pack.escapeSpell[0];
        return once(`cast ${spell?.name ?? "an escape"}`, view, (ctx) => spell === undefined ? null : ctx.act.cast(spell.sidx));
      }
      case "teleport": {
        const item = pack.teleport.find((entry) => !/Teleport Level/i.test(entry.name));
        return once("teleport away", view, (ctx) => {
          if (item === undefined) return null;
          return /Staff/i.test(item.name) ? ctx.act.useStaff(item.handle) : ctx.act.read(item.handle);
        });
      }
      case "teleport_level": {
        const item = pack.teleport.find((entry) => /Teleport Level/i.test(entry.name));
        return once("read Teleport Level", view, (ctx) => item === undefined ? null : ctx.act.read(item.handle));
      }
      case "teleport_other": {
        const item = pack.teleportOther[0];
        return atTarget(`send the creature away with ${item?.name ?? "Teleport Other"}`, view, (ctx) => {
          if (item === undefined) return null;
          if (/\bScrolls?\b/i.test(item.name)) return ctx.act.read(item.handle);
          return /\bRods?\b/i.test(item.name) ? ctx.act.zapRod(item.handle) : ctx.act.aimWand(item.handle);
        });
      }
      case "break_sight": {
        /* Walk the route the offer priced, then, for a hit-and-run, wait once
         * for the creature to come round the corner. A step that now costs
         * more than the offer allowed ends the plan. */
        const offer = sightBreakOffer(situationNow(view), terrain, combatOptions(situationNow(view), "fight")[0]);
        if (offer === null) return once("no square out of sight", view, () => null);
        const route = offer.route.route;
        return stepsPlan(offer.hitAndRun ? "break sight, then strike" : "break line of sight", view, (ctx, i) => {
          if (i >= TACTIC_ACTIONS) return null;
          const here = ctx.view.player().grid;
          if (i >= route.length) {
            const s = situationNow(ctx.view);
            const adjacent = s.awake.some((m) => steps(m.grid, here) <= 1);
            return offer.hitAndRun && i === route.length && !adjacent ? ctx.act.hold() : null;
          }
          const next = route[i]!;
          if (steps(here, next) !== 1 || !isWalkable(ctx.view, terrain, next) || isClosedDoor(ctx.view, terrain, next)) return null;
          const dir = directionToward(here, next);
          return dir === null ? null : ctx.act.move(dir);
        });
      }
      case "deep_descent": {
        const scroll = pack.descent[0];
        return once("read Deep Descent", view, (ctx) => {
          if (scroll === undefined || !deepDescentSafe(situationNow(ctx.view), terrain)) return null;
          descentRead = { turn: ctx.view.turn(), depth: ctx.view.player().depth };
          return ctx.act.read(scroll.handle);
        });
      }
      case "retreat": {
        /* Fleeing heads for the way out of the level when one is known and
         * leads somewhere safer, and only backs up a few steps when not. */
        const flight = retreatStairs(situationNow(view), terrain, offeredWiden, escapeShare(personaOf(), view.player().level));
        const depth = view.player().depth;
        let hp = view.player().hp;
        let turn = view.turn();
        return stepsPlan("back away", view, (ctx, i) => {
          if (ctx.view.player().depth !== depth) return null;
          const here = ctx.view.player().grid;
          const cell = ctx.view.cell(here.x, here.y);
          if (flight !== "none" && cell !== null && terrain.isDownStair(cell.feat)) return ctx.act.descend();
          if (flight === "any" && cell !== null && terrain.isUpStair(cell.feat)) return ctx.act.ascend();
          if (flight === "none" && i >= RETREAT_STEPS) return null;
          const checked = retreatStep(situationNow(ctx.view), terrain, flight);
          if (checked === null) return null;
          const continuation = forecastRetreat(tacticalFrame(ctx.view, combatContext(situationNow(ctx.view))), checked.at);
          if (ctx.view.turn() > turn && (ctx.view.player().hp < hp || !continuation.forecast.escaped && continuation.forecast.recontact > 0)) return null;
          hp = ctx.view.player().hp;
          turn = ctx.view.turn();
          const dir = directionToward(here, checked.at);
          if (dir === null) return null;
          return isClosedDoor(ctx.view, terrain, checked.at) ? ctx.act.open(dir) : ctx.act.move(dir);
        });
      }
      case "rest":
        return travelling(once("rest", view, (ctx) => safeRecovery(situationNow(ctx.view), terrain) ? ctx.act.rest() : null), { mode: "rest" });
      case "wait": {
        const holdOne = (ctx: SquireContext): AgentCommand | null => {
          const s = situationNow(ctx.view);
          const incoming = damageFor(s, ctx.view.player().grid, 2, terrain);
          const poisonWait = poisonRecovery(ctx.view, personaOf()) && s.threats.length === 0 && s.unseenDamage === 0 && !hungry(ctx.view) && !standingOnHarm(ctx.view, terrain, ctx.view.player().grid);
          if (!poisonWait && (incoming.damage !== 0 || incoming.status !== 0)) return null;
          /* Holding on a shop entrance opens the shop instead of passing a turn, and a
           * rest of one turn repeats the last rest count, which may be none. */
          const here = ctx.view.player().grid;
          return terrain.isShopEntrance(ctx.view.cell(here.x, here.y)?.feat ?? -1) ? ctx.act.rest(2) : ctx.act.hold();
        };
        const depth = view.player().depth;
        if (!recallPending(view.player(), recallRead, view.turn())) return once("wait a turn", view, holdOne);
        /* A recall takes 15 to 34 player turns, and asking again after each one
         * spent a decision per turn on the same answer; the errand's own watch
         * still stops the wait for anything that comes into view. */
        return stepsPlan("wait for the recall", view, (ctx, i) =>
          i >= RECALL_HOLD_STEPS || ctx.view.player().depth !== depth || !recallPending(ctx.view.player(), recallRead, ctx.view.turn()) ? null : holdOne(ctx));
      }
      case "study": {
        const study = studyable(view, triedStudies);
        if (study === null) return once("nothing to study", view, () => null);
        /* The spell is recorded only when the study command is issued, so a plan
         * that an interruption stops before its first step does not lock the
         * spell out for the level. */
        return once("study", view, (ctx) => {
          triedStudies.add(`${String(ctx.view.player().level)}:${String(study.sidx)}`);
          return ctx.act.raw("study", { handle: study.handle, spell: study.sidx });
        });
      }
      case "identify": {
        const identification = identifyPreparation(view, personaOf());
        return once("identify worn gear", view, (ctx) => {
          const now = identifyPreparation(ctx.view, personaOf());
          if (identification === null || now === null || now.target.handle !== identification.target.handle || immediateDanger(situationNow(ctx.view))) return null;
          const { source, target } = identification;
          if (now.source.code !== source.code || ("handle" in now.source ? now.source.handle : now.source.sidx) !== ("handle" in source ? source.handle : source.sidx)) return null;
          const command = source.code === "read" ? ctx.act.read(source.handle) : ctx.act.cast(source.sidx);
          return { ...command, args: { ...command.args, tgtitem: { handle: target.handle } } };
        });
      }
      case "wear": {
        const personaNow = personaOf();
        const tieBreakKind = personaNow?.toggles.favouredWeapons === true ? flourishesNow().favouredKind : null;
        const candidate = gearCandidates(view, tieBreakKind).find((gear) => !refusedWear.has(gear.handle) && (!gear.unknown || (personaNow?.sliders.curiosity ?? 0) >= 50));
        return once(`wear ${candidate?.name ?? "gear"}`, view, (ctx) => candidate === undefined || damageFor(situationNow(ctx.view)).damage >= ctx.view.player().hp || !gearCandidates(ctx.view, personaOf()?.toggles.favouredWeapons === true ? flourishesNow().favouredKind : null).some((gear) => gear.handle === candidate.handle) ? null : ctx.act.wear(candidate.handle));
      }
      case "detect": {
        const reactive = situationNow(view).unseenDamage > 0;
        if (reactive) return once("detect", view, (ctx) => {
          const source = unseenSources(ctx.view, "detect")[0];
          return source === undefined ? null : useCommand(ctx, source);
        });
        const source = detectionSource(view);
        return once(`detect with ${source?.name ?? "a known source"}`, view, (ctx) => {
          if (source === null) return null;
          if (source.kind === "cast") return ctx.act.cast(source.sidx);
          return source.kind === "zap" ? ctx.act.zapRod(source.handle) : ctx.act.read(source.handle);
        });
      }
      case "see_invisible":
      case "light_room":
        return once(goal === "see_invisible" ? "see invisible creatures" : "light the room", view, (ctx) => {
          const source = unseenSources(ctx.view, goal)[0];
          return source === undefined ? null : useCommand(ctx, source);
        });
      case "eat": {
        const food = pack.food[0];
        return once("eat", view, (ctx) => (food === undefined ? null : ctx.act.eat(food.handle)));
      }
      case "pick_up":
        return once("pick up", view, (ctx) => {
          const floor = floorAmmunitionIndex(ctx.view, personaOf());
          return floor === null ? ctx.act.pickup() : { code: "pickup", args: { floor } };
        });
      case "fetch":
        return (() => {
          const saving = savingFor(view);
          const loot = floorTarget(journey.fetchView(lootView(view)), terrain, saving, personaOf());
          if (loot === null) return once("nothing to fetch", view, () => null);
          let grabbed = false;
          return travelling(stepsPlan("fetch item", view, (ctx) => {
            if (grabbed || !stillWorthIt(ctx.view, loot, saving, personaOf())) return null;
            const here = ctx.view.player().grid;
            if (here.x === loot.at.x && here.y === loot.at.y) {
              grabbed = true;
              const floor = floorAmmunitionIndex(ctx.view, personaOf());
              return floor === null ? ctx.act.pickup() : { code: "pickup", args: { floor } };
            }
            const engine = engineTravel(ctx, [loot.at], { run: true });
            if (engine !== null) return engine;
            const travel = travelTo(ctx, [loot.at]);
            return travel.kind === "step" ? travel.command : null;
          }), { mode: "pathfind", destinations: [loot.at], target: loot.at });
        })();
      case "drop_junk": {
        const junk = junkInPack(view);
        return once(`drop ${junk?.name ?? "junk"}`, view, (ctx) => {
          const now = junkInPack(ctx.view);
          return now === null ? null : ctx.act.drop(now.handle);
        });
      }
      case "buff":
        return once("use a combat buff", view, (ctx) => {
          const use = buffUse(ctx.view);
          return use === null ? null : useCommand(ctx, use);
        });
      case "resist":
        return once("drink a resist potion", view, (ctx) => {
          const use = resistUse(ctx.view);
          return use === null ? null : useCommand(ctx, use);
        });
      case "device":
        return once("use a curing device", view, (ctx) => {
          const use = deviceHealUse(ctx.view);
          return use === null ? null : useCommand(ctx, use);
        });
      case "activate":
        return once("activate an item", view, (ctx) => {
          const use = activationUse(ctx.view);
          return use === null ? null : useCommand(ctx, use);
        });
      case "disarm":
        return once("disarm a trap", view, (ctx) => {
          const dir = trapDirection(ctx.view);
          return dir === null ? null : ctx.act.disarm(dir);
        });
      case "tunnel":
        return once("tunnel through rubble", view, (ctx) => {
          const dir = rubbleDirection(ctx.view, terrain);
          return dir === null ? null : ctx.act.tunnel(dir);
        });
      case "explore":
        /* The model saw every awake creature before choosing to explore. */
        return travelling(view.player().depth === 0
          ? missionPlan("explore", autoexplore({ allowAwake: true, findTownStairs: true, walked: townWalked }), view)
          : (() => { const wide = offeredWiden || exploreUnleashed; return stepsPlan("explore", view, (ctx) => journey.explore(ctx, wide) ?? (wide ? null : journey.explore(ctx, true))); })(), { mode: "explore" });
      case "leave_level": {
        /* The journey reroutes the walk to its own exit, often the up stairs, so the label names the stairs it will take. */
        const checkedExit = journey.exitWay(view) !== null;
        const way = journey.exitWay(view) ?? (leaveStep(situationNow(view), terrain)?.down === true ? "down" : null);
        /* With every other choice used up, the readiness gate no longer holds a down staircase back. */
        const stranded = offeredWiden;
        return { ...stepsPlan(way === "down" ? "take the stairs down" : way === "up" ? "take the stairs up" : "take the nearest stairs", view, (ctx) => {
          const here = ctx.view.player();
          if (here.depth !== view.player().depth) return null;
          const cell = ctx.view.cell(here.grid.x, here.grid.y);
          if (cell !== null && terrain.isDownStair(cell.feat) && (here.depth < 10 || stranded || preparationNow(ctx.view, here.depth + 1, personaOf()).length === 0)) return ctx.act.descend();
          if (cell !== null && terrain.isUpStair(cell.feat)) return ctx.act.ascend();
          const checked = leaveStep(situationNow(ctx.view), terrain);
          if (checked === null) return null;
          const dir = directionToward(here.grid, checked.at);
          if (dir === null) return null;
          return isClosedDoor(ctx.view, terrain, checked.at) ? ctx.act.open(dir) : ctx.act.move(dir);
        }), checkedExit } as WatchedPlan;
      }
      case "close_door":
        return once("close a door", view, (ctx) => {
          const s = situationNow(ctx.view);
          if (s.breederExit !== true) return null;
          const at = closeDoorStep(s, terrain);
          const dir = at === null ? null : directionToward(ctx.view.player().grid, at);
          return dir === null ? null : ctx.act.close(dir);
        });
      case "descend":
        return travelling(stepsPlan("take the stairs down", view, (ctx, i) => {
          const at = ctx.view.player().grid;
          const stairs = knownDownStairs(ctx.view, terrain);
          if (stairs.some((s) => s.x === at.x && s.y === at.y)) {
            /* One descend, then the plan is over: the next level is a new decision. */
            return ctx.view.player().depth === view.player().depth ? ctx.act.descend() : null;
          }
          if (i === 0) {
            const engine = engineTravel(ctx, stairs, { stairs: "down" });
            if (engine !== null) return engine;
          }
          const travel = travelTo(ctx, stairs);
          return travel.kind === "step" ? travel.command : null;
        }), { mode: "pathfind", destinations: knownDownStairs(view, terrain) });
      case "take_position": {
        /* Step along the route the offer's check priced, worked out once and
         * replayed step by step. A step that now costs more than standing
         * still ends the plan rather than walking into a worse spot. */
        let route: readonly Loc[] | null = null;
        let waited = false;
        let started = false;
        return stepsPlan("step to a defensible square", view, (ctx, i) => {
          if (i >= TACTIC_ACTIONS) return null;
          const s = situationNow(ctx.view);
          const at = ctx.view.player().grid;
          if (isChokeSquare(s, terrain, at)) {
            /* Standing in the spot: one wait lets a creature that can walk
             * come to us. With one already adjacent, or none that can close
             * in, the plan ends so the next decision fights. */
            if (waited) return null;
            const adjacent = s.awake.some((m) => steps(m.grid, at) <= 1);
            const closing = s.awake.some((m) => !m.raceFlags.includes("NEVER_MOVE"));
            if (adjacent || !closing) return null;
            waited = true;
            return ctx.act.hold();
          }
          if (route === null) {
            const target = bestChokeSpot(s, terrain);
            if (target === null) return null;
            route = target.route;
          }
          const index = route.findIndex((cell) => key(cell) === key(at));
          /* The route starts beside the character. Pushed off it after that,
           * the plan ends and the next decision prices the new square. */
          const next = index >= 0 ? route[index + 1] : !started && route[0] !== undefined && steps(at, route[0]) === 1 ? route[0] : undefined;
          if (next === undefined) return null;
          if (!isWalkable(ctx.view, terrain, next) && !isClosedDoor(ctx.view, terrain, next)) return null;
          const ahead = damageFor(s, next, 1, terrain);
          const here = damageFor(s, at, 1, terrain);
          if (ahead.damage > here.damage || ahead.status > here.status) return null;
          const dir = directionToward(at, next);
          if (dir === null) return null;
          if (isClosedDoor(ctx.view, terrain, next)) return ctx.act.open(dir);
          started = true;
          return ctx.act.move(dir);
        });
      }
    }
  }

  /* Where each awake creature in view was first seen still, to tell a mold
   * from a creature that happens to be standing still for a turn. */
  const stillSince = new Map<number, { readonly x: number; readonly y: number; readonly count: number }>();
  function stationaryNow(view: AgentView, update = true): ReadonlySet<number> {
    const out = new Set<number>();
    if (!update) {
      for (const [id, was] of stillSince) if (was.count >= STATIONARY_DECISIONS) out.add(id);
      return out;
    }
    const live = new Set<number>();
    for (const m of view.monsters()) {
      if (!m.visible || m.asleep) continue;
      live.add(m.id);
      const was = stillSince.get(m.id);
      const count = was !== undefined && was.x === m.grid.x && was.y === m.grid.y ? was.count + 1 : 1;
      stillSince.set(m.id, { x: m.grid.x, y: m.grid.y, count });
      if (count >= STATIONARY_DECISIONS) out.add(m.id);
    }
    for (const id of [...stillSince.keys()]) if (!live.has(id)) stillSince.delete(id);
    return out;
  }

  function dreadedNow(): ReadonlySet<string> {
    return options.dreaded?.() ?? new Set<string>();
  }

  function grudgesNow(): readonly Feeling[] {
    return options.grudges?.() ?? [];
  }

  function lessonsFor(view: AgentView): { lessons?: string } {
    const persona = personaOf();
    let lines = options.lessons?.(view) ?? [];
    if (persona !== null) lines = forget(lines, persona, rng);
    return lines.length === 0 ? {} : { lessons: lines.join(" ") };
  }

  /**
   * Pick from the answers. With no persona this is the best-move answer. With
   * one, the best and in-character answers are blended by persona strength, the
   * safety floor removes options riskier than the persona accepts, and a few
   * quirks decide outright. With `sample` set, Law to Chaos then draws the pick
   * from the options left; without it the top option is taken.
   */
  function decide(raw: Answer & { type: "choice" }, inCharacter: Answer | undefined, digest: GoalDigest, answers: Readonly<Record<string, Answer>>, view: AgentView, allowed: ReadonlySet<string> | null = null, sample = false, failed: Goal | null = null): string {
    delete digest.chaos;
    const persona = personaOf();
    const within = (dist: Readonly<Record<string, number>>): Record<string, number> => allowed === null ? { ...dist } : restrictTo(dist, allowed, digest.offers);
    const probs = within(options.calibrate === undefined ? raw.probabilities : options.calibrate(raw.probabilities));
    for (const goal of Object.keys(probs)) {
      if (goal === "explore") probs[goal] = (probs[goal] ?? 0) * (1 + 8 * explorationPressure);
      else if (["wait", "endure", "step_aside", "take_position", "rest", "pick_up", "fetch"].includes(goal)) probs[goal] = (probs[goal] ?? 0) / (1 + 8 * explorationPressure);
    }
    const top = Object.entries(probs).sort((a, b) => b[1] - a[1])[0]?.[0] ?? raw.choice;
    const held = descentHeld(digest, answers, view);
    const kept = held ? withoutDescent(probs) : probs;
    const best = { ...raw, probabilities: kept, choice: held ? Object.entries(kept).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "none_of_these" : top };
    if (persona === null) return best.choice;
    const offered = new Set(digest.offers.map((o) => o.goal as string));
    const advice = best.choice;
    const record = (pick: string, extra: Omit<PersonaTrace, "advice" | "pick">): string => {
      digest.trace = { advice, pick, ...extra };
      return pick;
    };
    const blank = { best: best.probabilities, inCharacter: null, blended: best.probabilities, strength: 0, removed: [] };
    if (mustPickUp(persona) && offered.has("pick_up") && (allowed === null || allowed.has("pick_up"))) return record("pick_up", { ...blank, quirk: "compulsive collector" });
    if (fleesFromNew(persona) && digest.newCreatures > 0) {
      const away = ["teleport", "teleport_level", "teleport_other", "cast_escape", "phase", "break_sight", "retreat"].find((g) => offered.has(g));
      if (away !== undefined) return record(away, { ...blank, quirk: "craven" });
    }
    const inChar = inCharacter?.type === "choice" ? within(held ? withoutDescent(inCharacter.probabilities) : inCharacter.probabilities) : null;
    const strength = jitteredStrength(persona, rng);
    const blended = inChar === null ? { ...best.probabilities } : blend(best.probabilities, inChar, strength);
    const risk: Record<string, number> = { none_of_these: 0 };
    for (const offer of digest.offers) risk[offer.goal] = offer.risk;
    const weighted = withoutHeld(options.orders === undefined ? blended : options.orders.weigh(blended, answers, view, digest.offers), held);
    /* An order at high adherence carries its options past the ceiling, as Death wish does for every option. */
    const lifted = new Set<string>();
    for (const goal of options.orders?.passes(view) ?? []) {
      if ((risk[goal] ?? 0) <= riskCeiling(persona)) continue;
      risk[goal] = riskCeiling(persona);
      if (!persona.quirks.deathwish.on) lifted.add(goal);
    }
    /* A level with nothing left to explore has nothing safe and useful left, and the depth target no longer holds the character on it. */
    const spent = !digest.offers.some((o) => o.goal === "explore");
    const sighted = view.monsters().filter((m) => m.visible).map((m) => m.race);
    const pursued = nudgePursuits(nudgeAims(weighted, digest.offers, persona.sliders.ambition, riskCeiling(persona)), digest.offers, options.strategy?.().pursuits ?? [], view, riskCeiling(persona), descentEscapes(view, badFeeling !== null));
    const felt = nudgeGrudges(pursued, digest.offers, grudgesNow(), sighted, riskCeiling(persona));
    const grounded = nudgeGrounds(nudgeWariness(felt, flourishesNow(), view, persona, digest.offers), digest.offers, flourishesNow(), view, persona, riskCeiling(persona));
    const cursed = nudgeCursedGround(grounded, options.familyFlourishes?.() ?? emptyFamilyFlourishes(), view, persona, riskCeiling(persona));
    const unseen = nudgeUnseen(cursed, digest.offers, persona, situationNow(view).unseenDamage, view.player().hp, riskCeiling(persona));
    const positioned = nudgePosition(unseen, digest.offers, persona);
    const nudged = withoutHeld(holdDescent(positioned, options.strategy?.().aims ?? [], view, badFeeling !== null, spent), held);
    const floor = applySafetyFloor(nudged, risk, riskCeiling(persona), persona.quirks.deathwish.on);
    /* The nudges can lift an option the escape band left out, so the band applies once more at the end. */
    const banded = allowed === null ? floor.dist : Object.fromEntries(Object.entries(floor.dist).filter(([goal]) => allowed.has(goal)));
    const first = pickTop(banded) ?? advice;
    const pick = sample ? chaosDraw(banded, first, digest, failed, options.orders?.passes(view) ?? new Set<string>(), lifted, persona) : first;
    return record(pick, { best: best.probabilities, inCharacter: inChar, blended: banded, strength, removed: floor.removed });
  }

  /**
   * Law to Chaos over the options still allowed. A refusal is never drawn in
   * place of an action, nor an action in place of a refusal. An option an order
   * carries past the ceiling is taken as it stands, and is never drawn in place
   * of another option. A tactic a loop showed failing is not drawn unless it is
   * the top option already.
   */
  function chaosDraw(dist: Readonly<Record<string, number>>, top: string, digest: GoalDigest, failed: Goal | null, passes: ReadonlySet<string>, lifted: ReadonlySet<string>, persona: Persona): string {
    if (options.chaos === false || top === "none_of_these" || passes.has(top)) return top;
    const pool = Object.fromEntries(Object.entries(dist).filter(([goal]) => goal === top || (goal !== "none_of_these" && goal !== failed && !lifted.has(goal))));
    const { pick, record } = chaosPick(pool, { lawchaos: persona.sliders.lawchaos, method: options.chaosMethod ?? "sampling", rng });
    if (record === null || pick === undefined) return top;
    digest.chaos = record;
    if (chaosTold(record)) log(record.pick === record.top ? `goal: Law to Chaos keeps ${record.top} (${chaosNote(record)})` : `goal: Law to Chaos picks ${record.pick} over ${record.top} (${chaosNote(record)})`);
    return pick;
  }

  /**
   * A descent with soft gaps goes ahead only when the readiness answer clears the persona's
   * threshold. With no answer, as when Squire picks by its own rules, the character stays.
   */
  function descentHeld(digest: GoalDigest, answers: Readonly<Record<string, Answer>>, view: AgentView): boolean {
    if (journey.dive(view, personaOf(), recallPending(view.player(), recallRead, view.turn())).take) return false;
    if (!digest.offers.some((offer) => offer.goal === "descend" && offer.gaps !== undefined)) return false;
    const answer = answers["ready_to_descend"];
    /* A fallback pick after a refusal keeps the answer the model already gave. */
    const first = digest.readiness === undefined;
    const p = answer?.type === "noul" ? answer.p : digest.readiness?.p ?? null;
    const threshold = readinessThreshold(personaOf(), digest.depth, decisionMemory.facts(view, personaOf()).turnsWithoutExperience);
    digest.readiness = { p, threshold };
    const stale = decisionMemory.facts(view, personaOf()).turnsWithoutExperience;
    const survival = view.player().hp >= view.player().maxHp * (1 - drive(personaOf()) / 2) && view.player().status.blind === 0 && view.player().status.confused === 0;
    const held = p === null ? !(digest.depth > 0 && digest.depth < 5 && survival && stale >= stuckThresholds(personaOf()).cooldown) : p < threshold;
    if (held && first) log(`goal: not ready to go down (${p === null ? "no readiness answer" : `readiness ${p.toFixed(2)} under ${threshold.toFixed(2)}`})`);
    return held;
  }

  /** Repeated stair trips need evidence of hunting before another refresh. */
  function refreshHeld(offer: Offer, s: Situation, view: AgentView, persona: Persona | null): boolean {
    if (offer.goal === "leave_level" && strandedRefresh) return false;
    if (offer.goal === "leave_level" && s.breederExit === true) return false;
    if (offer.goal === "leave_level" && journey.returning() && journey.exitWay(view) === "up") return false;
    if (offer.goal === "leave_level" && safeHunt(s, persona, terrain)) return true;
    if (offer.goal !== "leave_level" || view.player().depth === 0 || s.awake.length > 0 || s.unseenDamage > 0 ||
      s.hpShare < escapeShare(persona, view.player().level) || view.player().status.afraid > 0 || supplyMargin(view, persona) !== null ||
      badFeeling !== null && !lootOnlyFeeling(badFeeling)) return false;
    return s.target !== null || reachableFrontier(view, terrain) || !decisionMemory.canRefresh(view, persona);
  }


  /** What a confused, held or poisoned character does before anything else is weighed. */
  function conditionReflex(offers: readonly Offer[], persona: Persona | null, s: Situation): { readonly goal: Goal; readonly why: string } | null {
    if (s.view.player().status.confused > 0 && offers.some((offer) => offer.goal === "heal" && offer.forecast?.viable === true)) return { goal: "heal", why: "cure confusion before attempting a safe step" };
    const here = s.view.player().grid;
    if (s.view.player().status.confused > 0 && s.view.player().depth > 0 && !poisonEmergency(s.view) && terrain.isUpStair(s.view.cell(here.x, here.y)?.feat ?? -1) &&
      s.awake.some((monster) => steps(monster.grid, here) <= 1) &&
      offers.some((offer) => offer.goal === "leave_level" && (offer.survival ?? 0) > 0)) return { goal: "leave_level", why: "take the up staircase underfoot before another confused turn in contact" };
    /* An open decision weighs a confused step against fighting on, since three such steps in four go astray. */
    if (s.open !== true && s.view.player().status.confused > 0 && offers.some((offer) => offer.goal === "retreat" && offer.uncertain === true) &&
      !offers.some((offer) => offer.goal === "heal" && offer.forecast?.viable === true)) return { goal: "retreat", why: "try to leave losing contact while confused" };
    if (s.open !== true && s.view.player().status.confused > 0 && offers.some((offer) => offer.goal === "heal" && (offer.survival ?? 0) > 0)) return { goal: "heal", why: "cure confusion before attempting a safe step" };
    if (offers.some((offer) => offer.goal === "step_aside") && disablingStep(s, terrain) !== null) return { goal: "step_aside", why: "leave the creature's reach immediately" };
    if (poisonEmergency(s.view) && offers.some((offer) => offer.goal === "heal")) {
      const potion = healingPotion(s.view, damageFor(s).damage);
      const step = poisonStep(s, terrain);
      if (potion !== undefined && healingStatus(s.view, potion).poisoned > 0 && step !== null &&
        creatureDamageFor(s, s.view.player().grid, terrain) > s.view.player().hp * descentPolicy(persona).risk &&
        damageFor(s, step, 1, terrain).damage < s.view.player().hp && offers.some((offer) => offer.goal === "step_aside")) return { goal: "step_aside", why: "leave poisonous contact before another wound cure" };
      return { goal: "heal", why: "treat poison before travel" };
    }
    return null;
  }

  function reflexFor(offers: readonly Offer[], persona: Persona | null, situation: string, turn: number, passes: ReadonlySet<string>, s: Situation, safetyOnly = false): { readonly goal: Goal; readonly why: string } | null {
    if (options.reflex === false && !byRules && !safetyOnly) return null;
    const woundedBreederContact = s.hpShare < escapeShare(persona, s.view.player().level) &&
      s.awake.some((monster) => monster.raceFlags.includes("MULTIPLY") && steps(monster.grid, s.view.player().grid) <= 1);
    const stock = woundedBreederContact ? supplies(s.view) : null;
    const emptyBreederContact = stock !== null && stock.cures + stock.phase + stock.escapes === 0;
    if (safetyOnly && !emptyBreederContact && s.breederExit !== true) return null;
    if (s.breederExit === true) {
      if (offers.some((offer) => offer.goal === "leave_level" && (offer.survival ?? 0) > 0) && journey.exitWay(s.view) !== null) return { goal: "leave_level", why: "follow the checked population exit" };
      if (journey.searching(s.view) && offers.some((offer) => offer.goal === "explore") && !outpacesSearch(s, terrain) && journey.canExplore(s.view, true)) return { goal: "explore", why: "walk the population exit search before clearing replacements" };
    }
    const condition = conditionReflex(offers, persona, s);
    if (condition !== null) return condition;
    if (stairsUnderfoot(s, terrain) && offers.some((offer) => offer.goal === "leave_level") && s.awake.length > 0 &&
      (s.hpShare < 0.6 || s.awake.some((monster) => fleeUnique(monster, s.view.player(), persona, s.view)))) return { goal: "leave_level", why: "take the staircase underfoot before another blow" };
    if (emptyBreederContact) {
      const escape = offers.filter((offer) => ["leave_level", "retreat", "step_aside"].includes(offer.goal) && (offer.survival ?? 0) > 0)
        .sort((a, b) => compareForecasts(a, b) || a.risk - b.risk)[0];
      if (escape !== undefined) return { goal: escape.goal, why: "leave breeder contact below the persona's recovery line without reserves" };
    }
    const earlyFlight = s.view.player().level <= 4 && s.awake.some((monster) => fleeUnique(monster, s.view.player(), persona, s.view));
    if (earlyFlight) {
      const escape = offers.filter((offer) => ["leave_level", "retreat", "phase", "teleport", "teleport_level", "cast_escape"].includes(offer.goal) && (offer.survival ?? 0) > 0)
        .sort((a, b) => compareForecasts(a, b) || a.risk - b.risk || (a.cost ?? 0) - (b.cost ?? 0))[0];
      if (escape !== undefined) return { goal: escape.goal, why: "leave the fast creature before it closes in" };
    }
    const attacks = offers.filter((offer) => classOf(offer.goal) === "attack");
    const policy = descentPolicy(persona);
    const cureShare = Math.min(1, policy.appetite / Math.max(0.01, 1 - policy.appetite));
    const lossBudget = s.view.player().hp * policy.risk;
    const affordableFight = attacks.some((offer) => offer.forecast?.viable === true && offer.forecast.scenarioLoss - (offer.forecast.healing ?? 0) * cureShare <= lossBudget);
    const cure = offers.find((offer) => offer.goal === "heal" && offer.forecast?.viable === true);
    const potion = cure === undefined ? undefined : healingPotion(s.view, damageFor(s).damage);
    const curableFight = cure?.forecast?.winsFight === true && potion !== undefined &&
      cure.forecast.scenarioLoss - (cure.forecast.healing ?? 0) * cureShare <= lossBudget + healingAmount(s.view, potion);
    if ((affordableFight || curableFight) && attacks.every((offer) => (offer.forecast?.scenarioLoss ?? Infinity) > lossBudget) && cure !== undefined && s.hpShare < escapeShare(persona, s.view.player().level)) return { goal: "heal", why: "spend a cure to finish the affordable fight" };
    const freeRetreat = offers.find((offer) => offer.goal === "retreat" && (offer.survival ?? 0) > 0 &&
      offer.forecast?.escaped === true && offer.forecast.complete === true && offer.forecast.scenarioLoss <= lossBudget && offer.forecast.scenarioLoss < damageFor(s).damage);
    if (s.unseenDamage === 0 && freeRetreat !== undefined && !affordableFight) return { goal: "retreat", why: s.hpShare < escapeShare(persona, s.view.player().level) ? "below the persona's recovery line" : "leave a fight outside the persona's loss budget" };
    const townFight = s.target !== null && townErrand(persona, s.view.player().depth, s.view.player().level) && !harmlessKind(s.target, s.view);
    if (attacks.length > 0 && (damageFor(s).damage > 0 || townFight) && (!affordableFight || townFight)) {
      /* Unknown lore cannot justify a losing exchange while a survivable exit exists. */
      const escape = offers.filter((offer) => classOf(offer.goal) === "escape" && (offer.survival ?? 0) > 0 &&
        (townFight || s.target !== null && offer.forecast?.viable === true || attacks.every((attack) => (offer.forecast?.scenarioLoss ?? Infinity) <= (attack.forecast?.scenarioLoss ?? 0))))
        .sort((a, b) => compareForecasts(a, b) || a.risk - b.risk || (a.cost ?? 0) - (b.cost ?? 0))[0];
      if (escape !== undefined) return { goal: escape.goal, why: "leave a fight outside the persona's loss budget" };
    }
    if (s.breederExit === true && journey.searching(s.view) && s.hpShare >= escapeShare(persona, s.view.player().level)) {
      const escape = offers.find((offer) => ["phase", "teleport", "cast_escape"].includes(offer.goal) && (offer.survival ?? 0) > 0);
      if (escape !== undefined && damageFor(s).damage > s.view.player().hp * descentPolicy(persona).risk) return { goal: escape.goal, why: "break contact before the breeder stair search exceeds the persona's loss budget" };
      if (offers.some((offer) => offer.goal === "explore")) return { goal: "explore", why: "find a staircase away from the breeders" };
    }
    if (s.breederExit === true && offers.some((offer) => offer.goal === "leave_level") && journey.exitWay(s.view) !== null) return { goal: "leave_level", why: "follow the checked breeder exit" };
    if (!safetyOnly && takeDive(s.view) && offers.some((offer) => offer.goal === "descend")) return { goal: "descend", why: "take the checked down staircase before optional detours" };
    const incoming = damageFor(s).damage;
    const viable = offers.filter((offer) => SURVIVAL_GOALS.has(offer.goal) && (offer.survival ?? 0) > 0 &&
      !(offer.goal === "retreat" && stairsUnderfoot(s, terrain) && offers.some((other) => other.goal === "leave_level")));
    if (incoming > 0 && incoming >= s.view.player().hp && viable.length === 1) return { goal: viable[0]!.goal, why: viable[0]!.uncertain === true ? "the only feasible immediate escape" : "the only immediate survival option" };
    if (safetyOnly) return null;
    const ceiling = persona === null ? FORCED_RISK : persona.quirks.deathwish.on ? 1 : riskCeiling(persona);
    const training = s.training === undefined || incoming > 0 || !journey.prefersTraining(s.view) ? undefined : attacks.find((offer) =>
      offer.goal === s.training?.kind && offer.forecast?.viable === true && offer.risk <= ceiling && (offer.survival ?? 0) > 0);
    const routine = ROUTINE.map((goal) => offers.find((o) => o.goal === goal && o.routine === true)).find((o) => o !== undefined);
    /* A wait that competes with other options is the persona's call, drawn from its Patience slider. */
    if (routine !== undefined && !(routine.goal === "wait" && training !== undefined) && !(explorationPressure > 0 && ["wait", "endure", "step_aside", "rest", "pick_up"].includes(routine.goal))) {
      /* With no persona there is no Patience to draw from, so the wait stays the routine it always was. */
      if (routine.goal !== "wait" || byRules || persona === null || !waitCompetes(offers)) return { goal: routine.goal, why: "routine upkeep" };
      if (rng() < persona.sliders.patience / 100) return { goal: "wait", why: "routine upkeep" };
    }
    const rest = offers.find((offer) => offer.goal === "rest");
    if (rest !== undefined && s.view.player().hp < s.view.player().maxHp) return { goal: "rest", why: "safe recovery before travel" };
    if (training !== undefined && s.target !== null) {
      hunting = { id: s.target.id, race: s.target.race, depth: s.view.player().depth };
      return { goal: training.goal, why: "safe experience in sight" };
    }
    const cheap = offers.filter((offer) => classOf(offer.goal) === "attack" && offer.forecast?.viable === true && (offer.forecast.actions <= 4 || (offer.forecast.healing ?? 0) > 0) && offer.forecast.scenarioLoss - (offer.forecast.healing ?? 0) * cureShare <= s.view.player().hp * descentPolicy(persona).risk)
      .sort((a, b) => compareForecasts(a, b) || (a.cost ?? 0) - (b.cost ?? 0))[0];
    const freeContact = cheap?.forecast?.scenarioLoss === 0 && cheap.forecast.recontact === 0 &&
      s.target !== null && steps(s.target.grid, s.view.player().grid) <= 1;
    if (!freeContact && journey.returning() && journey.safeDelay(s.view) && offers.some((offer) => offer.goal === "leave_level") && journey.exitWay(s.view) === "up") return { goal: "leave_level", why: "follow the checked town return" };
    if (cheap !== undefined && !s.swarming && !earlyFlight && s.unseenDamage === 0 && s.view.player().status.confused === 0 && s.view.player().status.blind === 0 && s.view.player().status.poisoned === 0 && s.view.player().status.cut === 0) {
      return { goal: cheap.goal, why: safeHunt(s, persona, terrain) ? "safe experience in sight" : "take the cheap survivable fight" };
    }
    if (s.hpShare < escapeShare(persona, s.view.player().level) || incoming >= s.view.player().hp * (1 - escapeShare(persona, s.view.player().level)) || s.awake.some((monster) => fleeUnique(monster, s.view.player(), persona, s.view))) {
      const recovery = offers.filter((offer) => (offer.goal === "rest" || classOf(offer.goal) === "escape" || classOf(offer.goal) === "heal") && offer.goal !== "recall_town" && (offer.survival ?? 0) > 0)
        .sort((a, b) => compareForecasts(a, b) || a.risk - b.risk || (a.cost ?? 0) - (b.cost ?? 0))[0];
      if (recovery !== undefined) return { goal: recovery.goal, why: "below the persona's recovery line" };
    }
    const player = s.view.player();
    if ((player.status.blind > 0 || player.status.poisoned > 0 || player.status.cut > 0) && offers.some((offer) => offer.goal === "heal" && (offer.survival ?? 0) > 0)) return { goal: "heal", why: "cure the condition before travel" };
    if (player.depth > 0 && player.level <= 5 && !isChokeSquare(s, terrain, player.grid) && s.awake.length >= 2 && offers.some((offer) => offer.goal === "take_position")) return { goal: "take_position", why: "meet the group from a corridor or doorway" };
    const target = s.target;
    if (target !== null && player.depth > 0 && player.level <= 5 && !earlyFlight && s.hpShare >= 0.85 && damageFor(s).damage === 0 && damageFor(s).status === 0) {
      const ranged = offers.filter((offer) => ["shoot", "throw_oil", "aim_wand", "cast_attack"].includes(offer.goal))
        .sort((a, b) => (b.progress ?? 0) - (a.progress ?? 0) || a.risk - b.risk || (a.cost ?? 0) - (b.cost ?? 0))[0];
      if (ranged !== undefined) return { goal: ranged.goal, why: safeHunt(s, persona, terrain) ? "safe experience in sight" : "attack from range before the creature reaches melee" };
    }
    if (target !== null && neverMoves(s.view, target) && steps(s.view.player().grid, target.grid) > 1 &&
      s.unseenDamage === 0 && damageFor(s, s.view.player().grid, 2, terrain).damage === 0 && damageFor(s).status === 0) {
      const ranged = offers.filter((offer) => ["shoot", "throw_oil", "aim_wand", "cast_attack"].includes(offer.goal))
        .sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0) || a.risk - b.risk)[0];
      if (ranged !== undefined) return { goal: ranged.goal, why: "clear the stationary creature from range" };
    }
    const hunt = safeHunt(s, persona, terrain);
    if (hunt) {
      const attack = offers.filter((offer) => classOf(offer.goal) === "attack" && offer.risk <= ceiling && (offer.survival ?? 0) > 0 && incoming <= player.hp * (1 - escapeShare(persona, player.level)))
        .sort((a, b) => compareForecasts(a, b) || a.risk - b.risk || (a.cost ?? 0) - (b.cost ?? 0))[0];
      if (attack !== undefined && target !== null) {
        hunting = { id: target.id, race: target.race, depth: player.depth };
        return { goal: attack.goal, why: "safe experience in sight" };
      }
    }
    const ammunition = hungry(s.view) ? null : launcherResupply(s.view, persona);
    if (ammunition !== null) {
      const loot = floorTarget(journey.fetchView(lootView(s.view)), terrain, false, persona);
      if (loot !== null && ammunition(loot.name) && offers.some((offer) => offer.goal === "fetch") && journey.checkedRoute(s.view, [loot.at]) !== null) {
        return { goal: "fetch", why: "Recover matching ammunition" };
      }
      const standing = s.view.player().grid;
      if (offers.some((offer) => offer.goal === "pick_up") && s.view.floorItems(standing.x, standing.y).some((item) => ammunition(shownName(item) ?? ""))) {
        return { goal: "pick_up", why: "Recover matching ammunition" };
      }
    }
    const only = offers.length === 1 ? offers[0] : undefined;
    /* With one option the answer can only be that option or none, and in danger none falls back to it, so asking adds nothing. */
    if (only !== undefined && only.gaps === undefined) return { goal: only.goal, why: "the only option" };
    const last = lastAnswer;
    const again = last === null ? undefined : offers.find((o) => o.goal === last.pick);
    /* A reused answer still has to clear today's ceiling, which an order may have lifted. */
    const allowed = again !== undefined && again.gaps === undefined && (persona === null || again.risk <= ceiling || passes.has(again.goal));
    const sameKey = last !== null && last.model === latestModel && last.packVersion === QUESTION_PACK_VERSION && last.policyVersion === GOAL_POLICY_VERSION;
    if (last !== null && allowed && sameKey && last.situation === situation && turn - last.turn >= 0 && turn - last.turn <= SAME_SITUATION_TURNS) {
      return { goal: last.pick, why: "same situation as the last answer" };
    }
    return null;
  }

  /** The few things decided without weighing the options: leaving breeders, a condition that comes first, upkeep, a lone option and an intention still in force. */
  function openReflex(offers: readonly Offer[], persona: Persona | null, s: Situation, draft: OpenDecision): { readonly goal: Goal; readonly why: string } | null {
    if (options.reflex === false && !byRules) return null;
    const has = (goal: Goal): boolean => offers.some((offer) => offer.goal === goal);
    if (s.breederExit === true) {
      if (offers.some((offer) => offer.goal === "leave_level" && (offer.survival ?? 1) > 0) && journey.exitWay(s.view) !== null) return { goal: "leave_level", why: "follow the checked population exit" };
      if (journey.searching(s.view) && has("explore") && !outpacesSearch(s, terrain) && journey.canExplore(s.view, true)) return { goal: "explore", why: "walk the population exit search before clearing replacements" };
    }
    const condition = conditionReflex(offers, persona, s);
    if (condition !== null) return condition;
    const upkeep = (["eat", "wear", "detect", "study"] as const).find((goal) => offers.some((offer) => offer.goal === goal && offer.routine === true));
    if (upkeep !== undefined) return { goal: upkeep, why: "routine upkeep" };
    if (offers.length === 1) return { goal: offers[0]!.goal, why: "the only option" };
    const kept = commitment.holds(draft.circumstance);
    return kept.goal === null ? null : { goal: kept.goal as Goal, why: "nothing that mattered to the last choice has changed" };
  }

  function openDraft(offers: readonly Offer[], view: AgentView, s: Situation, persona: Persona | null, descent: ReturnType<typeof journey.openOffers>["descent"], leaving: ReturnType<typeof journey.openOffers>["leaving"], audit: ReadonlyMap<Goal, string>, newCreatures: number): OpenDecision {
    const player = view.player();
    const needs = supplyNeeds(view, s.pack, null).filter((need) => need.want > 0);
    const end = descent.path.route?.at(-1);
    const facts: PriceFacts = {
      hp: player.hp, maxHp: player.maxHp, manaMissing: restRestoresMana(player.cls) && player.maxSp > 0 ? 1 - player.sp / player.maxSp : 0,
      incoming: damageFor(s, player.grid, 4, terrain).damage, threatened: s.threats.some((monster) => !monster.asleep) || s.unseenDamage > 0,
      pursued: s.threats.some((monster) => !monster.asleep && monster.speed >= player.speed && !neverMoves(view, monster)),
      trainingNeed: Math.min(1, descent.costs.filter((cost) => cost.kind === "training" || cost.kind === "hit points").reduce((sum, cost) => sum + cost.amount, 0)),
      supplyNeed: needs.length === 0 ? 0 : needs.reduce((sum, need) => sum + Math.max(0, 1 - need.have / need.want), 0) / needs.length,
      wayDownKnown: descent.path.route !== null, descentCosts: descent.costs, leavingCosts: leaving, ...(end === undefined ? {} : { descentTo: key(end) }),
    };
    const near = options.strategy?.().nearKind ?? null;
    const token = view.inputToken?.() ?? null;
    const orders = options.orders?.revision(view) ?? "";
    const number = ++decisionNumber;
    return {
      frame: JSON.stringify({ character, level: levelKey(view), turn: view.turn(), token, orders, goal: near, decision: number }), number, turn: view.turn(),
      candidates: offers.map((offer) => priced(offer, facts)),
      excluded: [...audit].filter(([goal, state]) => !state.startsWith("offered") && !state.startsWith("not offered") && !offers.some((offer) => offer.goal === goal)).map(([goal, state]) => ({ goal, why: state.replace(/^excluded(?: by journey)?: /, "") })),
      circumstance: {
        depth: player.depth, level: levelKey(view), turn: view.turn(), awake: s.awake.map((monster) => monster.id), health: healthBand(player.hp, player.maxHp),
        status: JSON.stringify([Object.entries(player.status).filter(([name, value]) => name !== "food" && value > 0).map(([name]) => name), hungry(view), s.unseenDamage > 0]),
        losing: offers.filter((offer) => offer.forecast?.viable === false).map((offer) => offer.goal),
        purpose: JSON.stringify([orders, near, (token as { readonly epoch?: unknown } | null)?.epoch ?? null]), goals: offers.map((offer) => offer.goal),
      },
      inSight: [...new Set(inSight(view.monsters()).map((monster) => monster.race))], hpShare: s.hpShare, newCreatures, pressure: explorationPressure,
    };
  }

  function sheetOf(draft: OpenDecision, goal: string, kind: DecisionSheet["kind"], selection: DecisionSheet["selection"]): DecisionSheet {
    return { frame: draft.frame, kind, candidates: draft.candidates, excluded: draft.excluded, goal, selection };
  }

  /**
   * The one place an open decision is picked. The base odds are the model's when
   * it gave usable ones and Squire's own otherwise, over the same candidates.
   * Everything that bends them is applied once, here, and kept on the record.
   */
  function chooseOpen(answers: Readonly<Record<string, Answer>> | null, digest: GoalDigest, view: AgentView, failed: Goal | null = settleLoop(digest)): Choice {
    const draft = digest.open!;
    const persona = personaOf();
    const executable = draft.candidates.filter((candidate) => digest.offers.some((offer) => offer.goal === candidate.goal));
    const others = failed === null ? executable : executable.filter((candidate) => candidate.goal !== failed);
    const candidates = others.length > 0 ? others : executable;
    if (candidates.length === 0) return recover(view, "No option is left to choose from.");
    const goals = candidates.map((candidate) => candidate.goal);
    const judgment = answers === null ? null : readJudgment(answers, goals);
    const judged = judgment?.kind === "judged" ? judgment : null;
    if (judgment !== null && judged === null) log(`goal: Squire uses its own odds, because ${judgment.kind === "none" ? "the model found no option fitting" : judgment.kind === "unusable" ? judgment.why : ""}`);
    const base = judged === null ? baseline(candidates) : options.calibrate === undefined ? judged.odds : options.calibrate(judged.odds);
    const owner: Owner = judged === null ? "code" : personaOwner;
    const influences: Influence[] = [
      ...traitInfluences(persona, candidates, { hpShare: draft.hpShare, newCreatures: draft.newCreatures }, owner),
      ...(persona === null ? [] : feelingInfluences(grudgesNow(), draft.inSight, candidates, owner)),
      ...experienceInfluences(options.experience?.() ?? [], persona, view.turn(), draft.inSight, candidates, owner),
      ...goalInfluence(options.strategy?.().nearKind ?? null, candidates, judged === null ? "code" : "model"),
      ...(options.orders === undefined ? [] : orderInfluence(base, options.orders.weigh(base, answers ?? {}, view, digest.offers))),
      ...(draft.pressure > 0 && goals.includes("explore") ? [{ name: "walking the same ground", kind: "goal" as const, owner: "code" as const, shifts: { explore: Math.log(1 + 8 * draft.pressure) } }] : []),
    ];
    const selection = select({
      source: judged === null ? "rules" : "model", base, influences, lawchaos: persona?.sliders.lawchaos ?? 0, deterministic: persona === null || options.chaos === false,
      rng: options.seed === undefined ? rng : stream(options.seed(), draft.turn, draft.number),
    })!;
    const offer = digest.offers.find((candidate) => candidate.goal === selection.pick)!;
    digest.decision = sheetOf(draft, offer.goal, "rules", selection);
    const advice = Object.entries(selection.base).sort((a, b) => b[1] - a[1])[0]![0];
    digest.trace = { best: selection.base, inCharacter: null, blended: selection.probabilities, strength: (persona?.sliders.strength ?? 0) / 100, removed: [], advice, pick: offer.goal };
    if (digest.loop !== undefined && judged === null) digest.loop = { ...digest.loop, fellBack: true };
    log(`goal: ${offer.goal} (${String(Math.round((selection.probabilities[offer.goal] ?? 0) * 100))}%, ${judged === null ? "Squire's own odds" : "the model's odds"}${selection.pick === selection.top ? "" : `, over ${selection.top}`})`);
    commitment.made(offer.goal, draft.circumstance);
    options.orders?.decided(offer.goal, view);
    return { plan: noteStalls(offer.goal, build(offer.goal, view, offer.action), view, true, offer) };
  }

  function ownChoice(full: GoalDigest, view: AgentView, without: Goal | null = settleLoop(full)): Choice {
    if (full.open !== undefined) return chooseOpen(null, full, view, without);
    const s = situationNow(view);
    const persona = personaOf();
    /* A tactic a loop showed failing is left out, unless nothing else is on offer. */
    const rest = without === null ? full.offers : full.offers.filter((offer) => offer.goal !== without);
    const digest: GoalDigest = rest.length === 0 || rest.length === full.offers.length ? full : { ...full, offers: rest };
    if (digest !== full && full.loop !== undefined) full.loop = { ...full.loop, fellBack: true };
    const preferred = proceduralPick(digest.offers, s.hpShare);
    const probabilities = Object.fromEntries(digest.offers.map((offer) => [offer.goal, (offer.goal === preferred ? 2 : 1) / (1 + offer.risk * 8)]));
    if (s.unseenDamage > 0 && persona !== null) {
      const bold = persona.sliders.boldness / 100;
      for (const offer of digest.offers) {
        if (["swing_unseen", "cast_area", "unseen_wand"].includes(offer.goal)) probabilities[offer.goal] = (probabilities[offer.goal] ?? 0) * (1 + bold * 4);
        if (["detect", "see_invisible", "light_room", "unseen_staff", "unseen_rod"].includes(offer.goal)) probabilities[offer.goal] = (probabilities[offer.goal] ?? 0) * (1 + (1 - bold) * 4);
        if (persona.quirks.cowardice.on && ["leave_level", "retreat", "phase", "cast_escape", "teleport", "teleport_level", "teleport_other", "break_sight"].includes(offer.goal)) probabilities[offer.goal] = (probabilities[offer.goal] ?? 0) * 16;
      }
    }
    const answer: Answer & { type: "choice" } = { type: "choice", choice: preferred ?? digest.offers[0]?.goal ?? "wait", confidence: 1, probabilities };
    const picked = decide(answer, undefined, digest, { goal: answer }, view);
    if (digest !== full) {
      if (digest.trace !== undefined) full.trace = digest.trace;
      if (digest.readiness !== undefined) full.readiness = digest.readiness;
    }
    const offer = digest.offers.find((offer) => offer.goal === picked) ?? [...digest.offers].filter((offer) => offer.gaps === undefined).sort((a, b) => a.risk - b.risk)[0];
    if (offer === undefined) {
      /* A rejected descent needs new ground or a fresh floor, since random steps earn no experience. */
      const recalling = recallPending(view.player(), recallRead, view.turn());
      const focus = options.focus?.() ?? null;
      const fresh = offersFor(s, cfg, terrain, persona, visitedShops, triedStudies, false, recalling, true);
      if (!recalling && s.target === null && !reachableFrontier(view, terrain) && decisionMemory.canRefresh(view, persona) && s.awake.length === 0 && s.unseenDamage === 0 && view.player().depth > 0 && preparationNow(view, view.player().depth + 1, persona).length > 0) fresh.push({ goal: "leave_level", criteria: "Refresh the level by a checked up staircase to find more experience.", risk: 0.02, survival: view.player().hp });
      const progress = decisionMemory.withhold(journey.apply(fresh, view, persona, visitedShops, recalling, true), view, persona)
        .filter((next) => next.goal !== "descend" && next.goal !== "wait" && next.goal !== without && !refreshHeld(next, s, view, persona) && (focus === null || focus.has(next.goal)) && !failingFallback(next.goal) && !refused.has(next.goal) && !stalled.has(next.goal) && (next.goal !== "explore" || s.hpShare >= escapeShare(persona, view.player().level)))
        .sort((a, b) => Number(b.goal === "rest") - Number(a.goal === "rest") || Number(b.goal === "leave_level") - Number(a.goal === "leave_level") || a.risk - b.risk)[0];
      if (progress !== undefined) {
        offeredWiden = true;
        exploreUnleashed = progress.goal === "explore";
        full.fallback = progress.goal;
        log(`goal: ${progress.goal}, after the descent was held`);
        return { plan: noteStalls(progress.goal, build(progress.goal, view, progress.action), view, true, progress) };
      }
      return recover(view, "The held descent left no executable ordinary alternative.");
    }
    full.trace ??= { best: probabilities, inCharacter: null, blended: probabilities, strength: 0, removed: [], advice: answer.choice, pick: offer.goal };
    options.orders?.decided(offer.goal, view);
    return { plan: noteStalls(offer.goal, build(offer.goal, view, offer.action), view, true, offer) };
  }

  /* True while Squire picks by its own rules, which keep today's reflexes. */
  let byRules = false;

  function recoveryShop(view: AgentView) {
    journey.setPersona(personaOf());
    return journey.needsTownShopping(view, visitedShops) && journey.safeDelay(view) ? build("shop", view) : null;
  }

  function recover(view: AgentView, reason: string) {
    const context: GoalDigest = { depth: view.player().depth, newCreatures: 0, offers: [], reflex: reason };
    /* Shopping that already came to nothing on this turn would come to nothing again, and no time would ever pass. */
    const shop = stalled.get("shop") === view.turn() ? null : recoveryShop(view);
    if (shop !== null) return { reflex: reason, plan: noteStalls("shop", shop, view), context, answers: {} };
    let issued = false;
    const plan: Plan = { label: "recover with a real command", step(current, act) {
      if (issued) return null;
      issued = true;
      journey.setPersona(personaOf());
      const s = situationNow(current);
      if (hungry(current) && s.pack.food[0] !== undefined && creatureDamageFor(s, current.player().grid, terrain) === 0) return act.eat(s.pack.food[0].handle);
      if (poisonEmergency(current)) {
        for (const goal of ["heal", "cast_heal"] as const) {
          const command = build(goal, current).step(current, act);
          if (command !== null) return command;
        }
      }
      if (s.target !== null && steps(current.player().grid, s.target.grid) > 1 && creatureDamageFor(s, current.player().grid, terrain) === 0) {
        for (const goal of ["shoot", "throw_oil", "aim_wand", "cast_attack"] as const) {
          const attack = combatOptions(s, goal)[0];
          if (attack === undefined) continue;
          if (!forecastFight(tacticalFrame(current, combatContext(s)), s.target, attack).viable) continue;
          const command = build(goal, current, bindAttack(tacticalFrame(current, combatContext(s)), s.target, attack)).step(current, act);
          if (command !== null) return command;
        }
      }
      return journey.emergency(current, act);
    } };
    return { reflex: reason, plan: noteStalls(null, plan, view, false), context, answers: {} };
  }

  const planner: Planner<GoalDigest> = {
    observe: observeActions,
    death(view) { if (view?.player().dead === true) observeActions(view); recordDeath(view); },
    recover,
    watchdog(view, decision) {
      journey.setPersona(personaOf());
      const plan = journey.watchdog(flourishView(view), decision);
      if (plan === null) return null;
      lastAnswer = null;
      loops.reset();
      stalled.clear();
      sameTurn.clear();
      exploreLoops = 0;
      exploreFailures = 0;
      const why = `${plan.label}: the progress deadline expired.`;
      const context: GoalDigest = { depth: view.player().depth, newCreatures: 0, offers: [], reflex: why };
      const shop = recoveryShop(view);
      return { reflex: why, plan: shop === null ? noteStalls(null, plan, view, false) : noteStalls("shop", shop, view), context, answers: {} };
    },
    rules(view, reason, stuck = false) {
      if (stuck) {
        lastAnswer = null;
        for (const goal of sameTurn.keys()) stalled.set(goal, view.turn());
      }
      byRules = true;
      let question: ReturnType<typeof planner.ask>;
      try {
        question = planner.ask(view);
      } finally {
        byRules = false;
      }
      if ("handBack" in question || "reflex" in question) return question;
      const choice = ownChoice(question.context, view);
      if ("handBack" in choice) return choice;
      const goal = question.context.trace?.pick ?? question.context.offers[0]?.goal ?? "wait";
      return { reflex: reason, plan: choice.plan, context: question.context, answers: { goal: { type: "choice", choice: goal, confidence: 1, probabilities: { [goal]: 1 } } } };
    },
    ask(view) {
      view = flourishView(view);
      const persona = personaOf();
      const open = openNow(view);
      journey.setPersona(persona);
      const player = view.player();
      const source = view;
      const inventory = source.inventory();
      const equipment = source.equipment();
      const monsters = source.monsters();
      /* Every safety check in this decision must use the same observed state. */
      view = { ...source, player: () => player, inventory: () => inventory, equipment: () => equipment, monsters: () => monsters };
      shareSnapshot(source, view);
      observeLevel(view);
      if (player.depth > 0) {
        visitedShops.clear();
        shopping = null;
        townStock.clear();
      } else {
        const needs = essentialNeeds(view, persona);
        if (needs.some((need) => need.have < need.want && need.have < (townStock.get(need.kind) ?? need.have))) {
          visitedShops.clear();
          shopping = null;
          refused.delete("shop");
          stalled.delete("shop");
        }
        townStock = new Map(needs.map((need) => [need.kind, need.have]));
      }
      if (player.dead || player.winner) return { handBack: player.dead ? "The character has died." : "The character has won." };
      if (!open && journey.refreshReturn(view)) {
        const why = "finish the depth-preserving refresh on the connected down staircase";
        const context: GoalDigest = { depth: player.depth, newCreatures: 0, offers: [{ goal: "descend", criteria: why, risk: 0, survival: player.hp }], reflex: why };
        return { reflex: why, plan: noteStalls("descend", build("descend", view), view), context, answers: { goal: { type: "choice", choice: "descend", confidence: 1, probabilities: { descend: 1 } } } };
      }
      settleFallback(view);
      decisionMemory.finish(view);
      noteSeen(view);
      noteFeeling(view);
      trainingTarget = null;
      let s = situationNow(view, true);
      const training = player.depth > 0 && player.depth < 10 && monsters.some((monster) => monster.visible) &&
        s.unseenDamage === 0 && !s.swarming && s.hpShare >= escapeShare(persona, player.level) && journey.canTrain(view) &&
        [player.status.poisoned, player.status.cut, player.status.blind, player.status.confused, player.status.afraid, player.status.stun].every((value) => value === 0)
        ? trainingEncounter(tacticalFrame(view, combatContext(s)), persona, (target) => !meleeBarred(s, target)) : null;
      if (training !== null) {
        trainingTarget = { id: training.target.id, race: training.target.race, depth: player.depth };
        s = { ...s, target: training.target, training: training.attack };
      }
      if (!safeHunt(s, persona, terrain)) hunting = null;
      const turn = view.turn();
      for (const [goal, at] of stalled) if (at !== turn) stalled.delete(goal);
      const here = whereNow(view);
      for (const [goal, r] of refused) if (r.where !== here || turn < r.turn || turn - r.turn > refusalHold(view, persona)) refused.delete(goal);
      const newLevel = decisionDepth !== player.depth;
      const descended = newLevel && descentFrom !== null && player.depth > descentFrom;
      const quietArrival = descended && player.hp > player.maxHp * 0.7 && !view.monsters().some((monster) => monster.visible) &&
        [player.status.poisoned, player.status.cut, player.status.blind, player.status.confused, player.status.afraid, player.status.stun].every((value) => value === 0);
      if (newLevel) descentFrom = null;
      decisionDepth = player.depth;
      if (newLevel) {
        exploreLoops = 0;
        exploreFailures = 0;
        idleWaits = 0;
        quietTactics = 0;
        tacticHp = player.hp;
        heldTurns.clear();
      }
      strandedRefresh = false;
      const heldAgain = view.monsters().some((monster) => monster.visible && steps(monster.grid, player.grid) <= 1 && (heldTurns.get(monster.race) ?? []).filter((at) => at <= turn && turn - at <= 20 * turnsPerAction(player.speed, options.speedEnergy)).length >= 3);
      if ((heldAgain || options.reflex !== false) && disablingStep(s, terrain) !== null) {
        const why = heldAgain ? "repeated lost turns require a step out of reach" : "leave the creature's reach immediately";
        logDiveCheck(view, persona, journey.checkedRoute(view, knownDownStairs(view, terrain)) !== null, false, recallPending(player, recallRead, turn));
        const context: GoalDigest = { depth: player.depth, newCreatures: 0, offers: [{ goal: "step_aside", criteria: why, risk: exposure(s) }], reflex: why };
        return { reflex: why, plan: noteStalls("step_aside", build("step_aside", view), view), context, answers: { goal: { type: "choice", choice: "step_aside", confidence: 1, probabilities: { step_aside: 1 } } } };
      }
      const exploreExhausted = exploreLoops >= EXPLORE_LOOPS_GIVEN_UP;
      const frontierLeft = (v: AgentView): boolean => !exploreExhausted && reachableFrontier(v, terrain);
      const widen = open && s.awake.length > 0 || s.hpShare < 0.35 || (s.awake.length > 0 && player.hp <= player.maxHp * cfg.retreatFraction);
      offeredWiden = widen;
      if (sameTurnAt !== turn) {
        sameTurnAt = turn;
        sameTurn.clear();
      }
      for (const [goal, count] of sameTurn) {
        if (count === SAME_TURN_PLANS) {
          log(`goal: ${goal} is left out until game time passes; it has started ${String(count)} times on this turn`);
          sameTurn.set(goal, count + 1);
        }
      }
      const recalling = recallPending(player, recallRead, turn);
      const saving = savingFor(view);
      const aims = options.strategy?.().aims ?? [];
      const descending = descentRead !== null && descentRead.depth === player.depth && turn - descentRead.turn >= 0 && turn - descentRead.turn <= DEEP_DESCENT_WAIT_TURNS;
      const healthyIdle = s.hpShare >= escapeShare(persona, player.level) &&
        (!restRestoresMana(player.cls) || player.sp >= player.maxSp) &&
        [player.status.poisoned, player.status.cut, player.status.blind, player.status.confused, player.status.afraid, player.status.stun].every((value) => value === 0) && !hungry(view) && !recalling && !descending;
      const townQuiet = player.depth === 0 && !recalling && !s.threats.some((monster) => hurtBy.has(monster.race)) && s.unseenDamage === 0;
      const quietCapped = quietTactics >= 3 && player.status.poisoned === 0 && player.status.cut === 0 && !recalling && !descending;
      const waitCapped = healthyIdle && idleWaits >= 3 || quietCapped || townQuiet;
      const focus = options.focus?.() ?? null;
      let explorationAvailable: boolean | undefined;
      const canExplore = () => explorationAvailable ??= journey.canExplore(view, true);
      const exclusion = (goal: Goal): string | null => {
        const travel = travelExclusion(s, terrain, goal);
        if (travel !== null) return travel;
        if (focus !== null && !focus.has(goal)) return "outside the current focus";
        if (goal === "leave_level" && !journey.canLeave(view) || goal === "descend" && !journey.canStair(view, true)) return "stair reversal guard";
        if (goal === "explore" && (player.depth === 0 ? reachableStairs(view, terrain) : !canExplore())) return "no executable exploration route";
        if ((waitCapped || quietArrival && !recalling) && (goal === "wait" || goal === "endure") || quietCapped && goal === "step_aside") return "quiet tactic limit";
        if (descending && goal === "deep_descent") return "descent already pending";
        if (goal === "deep_descent" && !deepDescentSafe(s, terrain)) return "the Deep Descent destination is unprepared";
        if (goal === "read_unknown" && !unknownScrollReady(view, persona)) return "the persona cannot safely test an unknown scroll";
        if (stalled.has(goal)) return "commandless on this game turn";
        if (refused.has(goal)) return `refused at this position until turn ${String(refused.get(goal)!.turn + refusalHold(view, persona))}`;
        if ((sameTurn.get(goal) ?? 0) >= SAME_TURN_PLANS) return "repeated plans on this game turn";
        return null;
      };
      const usableGoal = (goal: Goal) => exclusion(goal) === null;
      const usable = (offer: Offer) => usableGoal(offer.goal) && (open || !refreshHeld(offer, s, view, persona)) && !(poisonEmergency(view) && ["fight", "shoot", "throw_oil", "cast_attack", "aim_wand", "descend", "explore", "rest"].includes(offer.goal));
      const pressure = journey.explorationPressure(view, persona, !healthyIdle);
      explorationPressure = pressure.value;
      const audit = new Map<Goal, string>();
      const base = offersFor(s, cfg, terrain, persona, visitedShops, triedStudies, newLevel, recalling, widen, saving, badFeeling, aims, persona === null ? [] : grudgesNow(), flourishesNow(), options.strategy?.().storeMemory, options.strategy?.().homeStock, exploreExhausted, usableGoal("shop"), !open && quietArrival, refusedWear, lootView(view), audit);
      const steered = options.strategy === undefined ? base : steerOffers(base, view, options.strategy(), { recallActive: recalling, tripRisk: Math.max(0.02, exposure(s)) }, (goal, criteria, risk) => ({ goal, criteria, risk }));
      const chosenHome = options.townCall?.() ?? null;
      const trainingCeiling = persona === null ? FORCED_RISK : persona.quirks.deathwish.on ? 1 : riskCeiling(persona);
      const trainingOffer = steered.find((offer) => offer.goal === s.training?.kind && offer.forecast?.viable === true &&
        offer.risk <= trainingCeiling && (offer.survival ?? 0) > 0 && usable(offer));
      const fight = trainingOffer?.forecast;
      const downKnown = knownDownStairs(view, terrain).length > 0;
      if (open && !downKnown) audit.set("descend", "excluded: no staircase down is known");
      const opened = !open ? null : journey.openOffers(
        !cfg.descend || !downKnown || steered.some((offer) => offer.goal === "descend") ? steered : [...steered, { goal: "descend", criteria: "Walk to a known down staircase and take it to the next, more dangerous level.", risk: 0.02 }],
        view, persona, visitedShops, recalling, chosenHome);
      if (opened?.offers.some((offer) => offer.goal === "descend")) downTold = levelKey(view);
      const offered = opened?.offers.map((offer): Offer => {
        if (offer.goal !== "descend") return offer;
        const loss = opened.descent.path.exposure.loss;
        return { ...offer, risk: Math.max(0.02, damageRisk(loss, player.hp)), survival: player.hp - loss };
      }) ?? journey.apply(steered, view, persona, visitedShops, recalling, false, chosenHome,
        fight === undefined ? null : { loss: fight.scenarioLoss + (fight.recontact ?? 0), actions: fight.actions });
      let offers = offered.filter(usable);
      for (const goal of new Set<Goal>(["fight", "retreat", "phase", "shop", "descend", "rest", "eat", "explore", "step_aside", ...audit.keys(), ...offered.map((offer) => offer.goal)])) {
        const state = exclusion(goal);
        audit.set(goal, state !== null ? `excluded: ${state}` : offers.some((offer) => offer.goal === goal) ? "offered" : base.some((offer) => offer.goal === goal) ? `excluded by journey: ${journey.blocked(view) ?? "preparation or route policy"}` : audit.get(goal) ?? "not offered: preconditions absent");
      }
      for (const row of opened?.excluded ?? []) audit.set(row.goal, `excluded: ${row.why}`);
      const auditText = () => {
        const facts = { ...combatContext(s).facts, creaturesOnly: true };
        const one = forecastExposure(view, player.grid, 1, terrain, facts);
        const two = forecastExposure(view, player.grid, 2, terrain, facts);
        const monsters = [...s.threats, ...view.monsters().filter((m) => m.visible && !s.threats.some((threat) => threat.id === m.id))];
        const threats = monsters.map((monster) => {
          const hp = targetHp(monster);
          const forecast = forecastExposure(view, player.grid, 1, terrain, { ...facts, monsters: [monster] });
          const active = s.threats.some((m) => m.id === monster.id);
          const since = pursuit.get(monster.id)?.since ?? turn;
          return `${monster.race} m${String(monster.id)} race_level=${String(monster.level)} grid=${key(monster.grid)} distance=${String(steps(player.grid, monster.grid))} ${monster.asleep ? "asleep" : "awake"} ${monster.visible ? "visible" : `remembered age=${String(turn - (s.lastSeen.get(monster.id) ?? turn))}`} HP=${hp.exact ? "known" : hp.prior ? "assumed" : "known-average"}:${hp.low.toFixed(1)}..${hp.high.toFixed(1)} damage=${monster.knownCombat?.blows.length || /\(\d+d\d+/.test(view.monsterRecall?.(monster.raceIndex)?.text ?? "") ? "known-blows" : "assumed"} mean/scenario=${forecast.mean.toFixed(1)}/${forecast.upper.toFixed(1)} status=${String(forecast.status)} unknown=${forecast.unknown.join(",") || "none"} active=${String(active)} no_approach=${String(turn - since)}`;
        });
        const target = s.target;
        const fight = target === null ? "no visible target within pursuit reach" : player.status.afraid > 0 ? "afraid" : meleeBarred(s, target) ? "melee barred by stationary or disabling contact" : !canReach(view, terrain, target.grid) ? "target has no route" : `target m${String(target.id)}; ${audit.get("fight") ?? "preconditions absent"}`;
        return `Goal audit at turn ${String(turn)}, depth ${String(player.depth)}, position ${key(player.grid)}, HP ${String(player.hp)}: ${[...audit].map(([goal, state]) => `${goal}=${state}`).join("; ")}. Forecast creatures mean/scenario one=${one.mean.toFixed(1)}/${one.upper.toFixed(1)} two=${two.mean.toFixed(1)}/${two.upper.toFixed(1)} status=${String(two.status)} unseen=${s.unseenDamage.toFixed(1)} patience=${String(threatMemoryTurns(persona, player.speed, options.speedEnergy))}; fight reason: ${fight}; threats: ${threats.join("; ") || "none"}.`;
      };
      lastOfferAudit = auditText;
      const diving = journey.dive(view, persona, recalling);
      if (hungry(view) && !recalling && !descending && journey.safeDelay(view) && creatureDamageFor(s, player.grid, terrain) === 0) {
        const food = s.pack.food.length > 0 ? "eat" : offers.some((offer) => offer.goal === "pick_up") && view.floorItems(player.grid.x, player.grid.y).some((item) => /Ration|Food|Waybread|Mushroom/i.test(shownName(item) ?? "")) ? "pick_up" :
          offers.some((offer) => offer.goal === "fetch") && /Ration|Food|Waybread|Mushroom/i.test(floorTarget(lootView(view), terrain, false, persona)?.name ?? "") ? "fetch" :
          player.depth === 0 ? "shop" : journey.exitWay(view) === "up" && offers.some((offer) => offer.goal === "leave_level") ? "leave_level" : "explore";
        if (offers.some((offer) => offer.goal === food)) {
          const why = s.pack.food.length > 0 ? "eat before hunger spends more turns" : "find food or the staircase to town before optional goals";
          const context: GoalDigest = { depth: player.depth, newCreatures: 0, offers: offers.filter((offer) => offer.goal === food), reflex: why };
          return { reflex: why, plan: noteStalls(food, build(food, view), view), context, answers: { goal: { type: "choice", choice: food, confidence: 1, probabilities: { [food]: 1 } } } };
        }
      }
      let advance: Goal | null = takeDive(view, diving.take) ? "descend" : null;
      if (!open && advance === null && cfg.descend && player.depth > 0 && player.depth < 10 && !recalling && !descending && journey.safeDelay(view) && player.hp >= player.maxHp * descentPolicy(persona).hpShare) {
        if (s.pack.descent.length > 0 && usableGoal("deep_descent") && !journey.returning() && deepDescentDepth(view) <= 10 && deepDescentReady(view, persona)) advance = "deep_descent";
        else if (newLevel && knownDownStairs(view, terrain).length === 0 && usableGoal("detect") && /Magic Mapping/i.test(detectionSource(view)?.name ?? "")) advance = "detect";
      }
      if (advance !== null) {
        const why = advance === "descend" ? "take the checked down staircase before optional detours" : advance === "deep_descent" ? "read Deep Descent with the destination preparation met" : "map this level to find the next down staircase";
        const context: GoalDigest = { depth: player.depth, newCreatures: 0, offers: [{ goal: advance, criteria: why, risk: 0.02, survival: player.hp }], reflex: why };
        return { reflex: why, plan: noteStalls(advance, build(advance, view), view), context, answers: { goal: { type: "choice", choice: advance, confidence: 1, probabilities: { [advance]: 1 } } } };
      }
      if (player.depth >= 1 && player.depth <= 4 && knownDownStairs(view, terrain).length > 0) logDiveCheck(view, persona, journey.checkedRoute(view, knownDownStairs(view, terrain)) !== null, offers.some((offer) => offer.goal === "descend"), recalling);
      if (pressure.value > 0 && usableGoal("explore") && canExplore() && !recalling && !descending) {
        offeredWiden = true;
        if (!offers.some((offer) => offer.goal === "explore")) offers.push({ goal: "explore", criteria: "Walk to executable unexplored ground beyond the recent positions.", risk: exposure(s) + 0.02 });
        offers = offers.map((offer) => offer.goal === "explore" ? { ...offer, criteria: `${offer.criteria} ${pressure.text}` } : offer);
        if (pressure.force) {
          const why = `${pressure.text} Leave this area by the checked exploration route.`;
          const context: GoalDigest = { depth: player.depth, newCreatures: 0, offers: offers.filter((offer) => offer.goal === "explore"), reflex: why };
          return { reflex: why, plan: noteStalls("explore", build("explore", view), view), context, answers: { goal: { type: "choice", choice: "explore", confidence: 1, probabilities: { explore: 1 } } } };
        }
      }
      const reuseExplore = !open && decisionMemory.reuseWidenedExplore(view, offers.length === 0 ? offered : []) &&
        usableGoal("explore") && !walksIntoDeath(s, terrain, "explore") && canExplore();
      if (reuseExplore) {
        offeredWiden = true;
        offers = journey.apply([{ goal: "explore", criteria: "Explore reachable unknown ground to earn experience at this depth.", risk: exposure(s) + 0.02 }], view, persona, visitedShops, recalling, true, chosenHome).filter(usable);
      }
      if (offers.length === 0) {
        log(lastOfferAudit());
        const tried = offered.map((o) => o.goal);
        const reason = journey.blocked(view) ?? nothingToDo(view, tried);
        const tellWiden = !widenedReasons.has(reason);
        widenedReasons.add(reason);
        if (tellWiden) log(`goal: nothing to offer (light ${String(player.light)}, blind ${String(player.status.blind)}, confused ${String(player.status.confused)}, offered: ${tried.join(", ") || "none"}, stalled: ${[...stalled.keys()].join(", ") || "none"}, refused: ${[...refused.keys()].join(", ") || "none"})`);
        offeredWiden = true;
        const reposition = player.depth > 0 || knownDownStairs(view, terrain).length > 0 && journey.checkedRoute(view, knownDownStairs(view, terrain)) === null;
        const wider = offersFor(s, cfg, terrain, persona, visitedShops, triedStudies, newLevel, recalling, true, saving, badFeeling, aims, [], emptyFlourishes(), undefined, undefined, exploreExhausted, usableGoal("shop"), quietArrival, refusedWear, lootView(view));
        /* A loop does not exhaust unknown ground when no other goal can make progress. */
        if (reachableFrontier(view, terrain) && !wider.some((o) => o.goal === "explore") && !walksIntoDeath(s, terrain, "explore")) wider.push({ goal: "explore", criteria: "Explore reachable unknown ground to earn experience at this depth.", risk: exposure(s) + 0.02 });
        if (cfg.descend && reachableStairs(view, terrain) && !wider.some((o) => o.goal === "descend") && !walksIntoDeath(s, terrain, "descend")) wider.push({ goal: "descend", criteria: "Walk to the down stairs to earn experience and gold.", risk: exposure(s) });
        if (!recalling && s.target === null && !reachableFrontier(view, terrain) && decisionMemory.canRefresh(view, persona) && s.awake.length === 0 && s.unseenDamage === 0 && player.depth > 0 && preparationNow(view, player.depth + 1, persona).length > 0 && !wider.some((offer) => offer.goal === "leave_level")) wider.push({ goal: "leave_level", criteria: "Refresh the level by a checked up staircase to find more experience.", risk: 0.02, survival: player.hp });
        offers = journey.apply(wider, view, persona, visitedShops, recalling, true, chosenHome).filter(usable);
        if (offers.every((offer) => offer.goal === "wait") && (exploreFailures >= 2 || waitCapped)) {
          /* A stale refusal must not hide a different plain step or a checked
           * staircase while the character spends turns standing still. */
          if (player.depth > 0 && (sameTurn.get("explore") ?? 0) < SAME_TURN_PLANS && (focus === null || focus.has("explore")) && s.hpShare >= SEARCH_HP_FRACTION && !poisonEmergency(view) && !walksIntoDeath(s, terrain, "explore") && journey.canExplore(view, true)) {
            refused.delete("explore");
            stalled.delete("explore");
            offers = [{ goal: "explore", criteria: "Take a plain step toward the nearest reachable unexplored frontier after exploration failed.", risk: exposure(s) + 0.02 }];
          } else {
            const stairs = knownStairs(view, terrain).filter((grid) => terrain.isUpStair(view.cell(grid.x, grid.y)?.feat ?? -1) || preparationNow(view, player.depth + 1, persona).length === 0);
            if (player.depth > 0 && usableGoal("leave_level") && journey.checkedRoute(view, stairs) !== null) {
              strandedRefresh = true;
              offers = [{ goal: "leave_level", criteria: "Take a checked staircase to leave the position where exploration failed.", risk: 0.02, survival: player.hp }];
            } else if (reposition && canRead(view) && s.awake.length === 0 && s.unseenDamage === 0) {
              if (s.pack.descent.length > 0 && usableGoal("deep_descent") && player.hp >= player.maxHp * (1 - drive(persona) / 2)) offers = [{ goal: "deep_descent", criteria: "Read Deep Descent to leave the position where exploration failed.", risk: 0.2, survival: player.hp }];
              else if (s.pack.phase.length > 0 && usableGoal("phase")) offers = [{ goal: "phase", criteria: "Read Phase Door to find another route after exploration failed.", risk: 0.05, survival: player.hp }];
            }
          }
        }
        const idle = decisionMemory.facts(view, persona);
        if (reposition && offers.length === 0 && idle.decisionsSinceProgress >= stuckThresholds(persona).repeat && canRead(view) && s.awake.length === 0 && s.unseenDamage === 0) {
          if (s.pack.phase.length > 0 && usableGoal("phase")) offers.push({ goal: "phase", criteria: "Read Phase Door to leave this exhausted position and look for a route onward.", risk: 0.05 + 0.1 * (1 - drive(persona)), survival: player.hp });
          else if (s.pack.descent.length > 0 && usableGoal("deep_descent") && player.hp >= player.maxHp * (1 - drive(persona) / 2)) offers.push({ goal: "deep_descent", criteria: "Read Deep Descent after repeated failed exploration to reach fresh ground.", risk: 0.2 + 0.1 * (1 - drive(persona)), survival: player.hp });
        }
        /* A stalled fight must not turn a reachable exploration route into an endless wait. */
        if (offers.length === 0 && offered.length > 0 && (!recalling || journey.safeDelay(view)) && damageFor(s, player.grid, 2, terrain).damage === 0 && damageFor(s).status === 0 && usableGoal("wait")) {
          offers = [{ goal: "wait", criteria: "Wait a turn; nothing else on offer can be done from here right now.", risk: exposure(s) }];
        }
        if (offers.length === 0) {
          if (!waitCapped && usableGoal("step_aside") && neighbours(player.grid).some((grid) => isWalkable(view, terrain, grid) && !standingOnHarm(view, terrain, grid) && !view.monsters().some((m) => m.visible && steps(m.grid, grid) <= 1) && creatureDamageFor(s, grid, terrain) < player.hp)) offers.push({ goal: "step_aside", criteria: "Walk one step onto safe ground away from visible creatures.", risk: exposure(s) });
          if (safeRecovery(s, terrain) && usableGoal("wait")) offers.push({ goal: "wait", criteria: "Wait a turn for the situation to change.", risk: 0.02 });
          /* A creature that never moves can seal the only way out of a dead end where a connecting staircase put the character. The stairs underfoot are the way out. */
          const stairsOut: Offer = { goal: "leave_level", criteria: "Take the staircase underfoot: nothing else can be done from here, and staying gains nothing.", risk: exposure(s) };
          if (offers.length === 0 && stairsUnderfoot(s, terrain) && usable(stairsOut)) offers.push(stairsOut);
          if (offers.length === 0 && s.unseenDamage > 0 && player.status.afraid === 0 && usableGoal("swing_unseen")) offers.push({ goal: "swing_unseen", criteria: "Swing around the character while looking for a way out.", risk: exposure(s) });
          if (offers.length === 0 && quietArrival) return recover(view, "No ordinary arrival action is executable; use the plain recovery route.");
          if (offers.length === 0 && waitCapped) {
            const resumeDive: Offer = { goal: "descend", criteria: "Walk to the checked staircase after waiting made no progress.", risk: exposure(s) };
            const divePermitted = journey.apply([resumeDive], view, persona, visitedShops, recalling, true, chosenHome).some((offer) => offer.goal === "descend");
            if (cfg.descend && (focus === null || focus.has("descend")) && divePermitted && journey.canStair(view, true) && journey.checkedRoute(view, knownDownStairs(view, terrain)) !== null && !walksIntoDeath(s, terrain, "descend")) {
              refused.delete("descend"); stalled.delete("descend");
              offers.push(resumeDive);
            } else if (player.depth > 0 && (focus === null || focus.has("explore")) && canExplore() && !walksIntoDeath(s, terrain, "explore")) {
              refused.delete("explore"); stalled.delete("explore");
              offers.push({ goal: "explore", criteria: "Explore reachable ground after waiting made no progress.", risk: exposure(s) });
            } else return recover(view, "No ordinary offer remains after repeated waiting; use the plain recovery route.");
          }
          if (offers.length === 0 && usableGoal("endure")) offers.push({ goal: "endure", criteria: "Wait one turn for fear or another condition to pass. No checked escape or usable attack remains; another hit could kill the character.", risk: exposure(s), survival: player.hp - damageFor(s).damage, uncertain: true });
        }
        decisionMemory.rememberWidenedExplore(view, offered, offers);
        if (tellWiden) log(`goal: Squire widens its choices. ${reason}`);
      }
      if (offers.length === 0) return recover(view, "Every ordinary offer was refused; use a real recovery command.");
      /* Here the only offer is a trip down the character isn't ready for, and
       * everything inside the leash is explored. Walking past the leash is how
       * it finds the creatures it needs to level up. */
      exploreUnleashed = false;
      if (player.depth > 0 && player.hp >= player.maxHp * SEARCH_HP_FRACTION && offers.some((o) => o.goal === "descend" && o.gaps !== undefined) && !offers.some((o) => o.goal === "explore") && frontierLeft(view) && !walksIntoDeath(s, terrain, "explore")) {
        const explore: Offer = { goal: "explore", criteria: "Explore unknown ground farther from the stairs to earn the experience the next depth asks for.", risk: exposure(s) + 0.02 };
        if (usable(explore)) {
          offers.push(explore);
          exploreUnleashed = true;
        }
      }

      const found = loops.detect(view);
      if (found !== null && loopFound === null) {
        loopFound = found;
        if (found.tactic === "explore") exploreLoops += 1;
        lastAnswer = null;
        commitment.broken("the last choice went in circles");
        log(`goal: loop detected (${found.kind}: ${found.detail})${found.tactic === null ? "" : `; re-planning without trusting ${found.tactic}`}`);
      }
      const loop = loopFound;
      const passes = options.orders?.passes(view) ?? new Set<string>();
      /* A dominated option only splits the model's answer with a better one. An option an order lifts past the ceiling stays. */
      const adjacent = s.target !== null && steps(player.grid, s.target.grid) <= 1;
      const pricedOffers = offers;
      const { kept, pruned } = pruneDominated(offers, adjacent, passes);
      if (pruned.length > 0) {
        for (const removed of pruned) {
          const by = offers.find((offer) => offer.goal === removed.by);
          if (classOf(removed.goal) === "escape") writeRecord(log, { event: "escape-pruned", id: `prune${String(turn)}:${removed.goal}`, character, frame: tacticalKey(view), turn, depth: player.depth,
            goal: removed.goal, by: removed.by, endpoint: by?.forecast?.endpoint ?? "unresolved", complete: by?.forecast?.complete ?? false, recontact: by?.forecast?.recontact ?? null });
        }
        log(`goal: pruned ${pruned.map((p) => `${p.goal} (${p.by} does as well or better)`).join(", ")}`);
        offers = kept;
      }
      const decisionFrame = tacticalKey(view);
      const exit = offers.find((offer) => classOf(offer.goal) === "escape" && offer.forecast?.viable === true && offer.forecast.endpoint !== undefined);
      if (exit !== undefined) lastExit = { goal: exit.goal, endpoint: exit.forecast!.endpoint!, turn, frame: decisionFrame };
      for (const offer of offers) audit.set(offer.goal, "offered");
      for (const [goal, state] of audit) if (state === "offered" && !offers.some((offer) => offer.goal === goal)) audit.set(goal, `dominated-by:${pruned.find((removed) => removed.goal === goal)?.by ?? "final-offer-policy"}`);
      records.decision({ event: "offer-set", id: `offers${String(turn)}:${String(actionId)}`, character, frame: decisionFrame, token: view.inputToken?.() ?? null, turn, depth: player.depth,
        candidates: pricedOffers.map((offer) => [offer.goal, offer.risk, offer.cost ?? 0, offer.survival ?? null, offer.forecast?.endpoint ?? null]),
        exclusions: [...audit].filter(([, predicate]) => predicate !== "offered") }, descentPolicy(persona).scale);
      lastOfferAudit = auditText;
      if (creatureDamageFor(s, player.grid, terrain) >= player.hp) log(lastOfferAudit());
      if (open) {
        const calm = decisionMemory.withhold(offers, view, persona);
        for (const offer of offers) if (!calm.includes(offer)) audit.set(offer.goal, "excluded: it kept failing here and is resting");
        const guarded = withoutCatastrophe(calm, persona?.quirks.deathwish.on === true);
        for (const row of guarded.removed) audit.set(row.goal as Goal, `excluded: ${row.why}`);
        offers = guarded.kept;
      }
      /* The gate is asked in any fight where getting out is on offer. The persona sets
       * what the answer does, never whether it is asked, so a bold character re-checks
       * as often as a careful one. */
      const ailingNow = player.hp < player.maxHp && (player.status.poisoned > 0 || player.status.cut > 0);
      const engaged = (s.awake.length > 0 || s.unseenDamage > 0 || ailingNow) && offers.some((o) => ["escape", "heal", "gamble"].includes(classOf(o.goal)));
      const pack: PackRecord | undefined = open ? undefined : engaged ? { pruned, gate: escapeThresholds(persona) } : pruned.length > 0 ? { pruned } : undefined;

      const steeringNow = options.strategy?.();
      const aimList = steeringNow?.aims ?? [];
      const aimNote = aimList.length === 0 ? null : `Aims, best first: ${aimList.map((a) => a.label).join(", ")}.`
      const ended = steeringNow?.outcomes ?? [];
      const textOf = (value: string | undefined): string | undefined => value === undefined || value === "" ? undefined : value;
      const criteria: Record<string, string | null> = {};
      let birth: readonly BirthOption[] = [];
      try {
        birth = options.birthOptions?.() ?? [];
      } catch {
        /* A failed options read names no birth rule rather than guessing one. */
      }
      const rules = birthConstraints(birth);
      const limits = new Map(offers.map((offer) => [offer.goal, (GOAL_BIRTH[offer.goal] ?? []).flatMap((rule) => rules.get(rule) ?? [])]));
      const purposes = purposeClauses(offers, steeringNow?.nearKind ?? null, limits);
      for (const offer of offers) criteria[offer.goal] = purposes.has(offer.goal) ? `${offer.criteria} ${purposes.get(offer.goal)!}` : offer.criteria;
      criteria["none_of_these"] = NONE_OF_THESE;
      const goal: ChoiceQuestion = {
        type: "choice",
        instructions:
          "You are playing Angband, a dungeon game where death is permanent. Which option gives this character the best chance to survive and keep making progress?",
        criteria,
      };
      const seen = inSight(view.monsters());
      const awakeNow = new Set(s.awake.map((m) => m.id));
      const newCreatures = [...awakeNow].filter((id) => !lastAwake.has(id)).length;
      lastAwake = awakeNow;
      const unexplored = frontierLeft(view);
      const stairs = knownDownStairs(view, terrain).length > 0;
      /* The creatures line is the plain truth, for the best-move question. A
       * persona's optimism or delusion is what the character believes, so it
       * goes under the persona, where the in-character question reads it. */
      const believed: string[] = [];
      const feelings = persona === null ? [] : grudgesNow();
      const creatureLines = seen.map((m) => {
        const rating = assessThreat(m, player, s.awake, view, s.dreaded, terrain, options.speedEnergy);
        /* A creature whose attacks cannot reach the character, such as a
         * harmless townsperson, rates as an easy kill at any level. */
        const real = harmlessNow(view, m) ? 0 : rating.band;
        const feeling = feelingToward(feelings, m.race);
        const seenAs = persona === null ? real : fearedBand(shiftThreat(real, THREAT_BANDS.length, persona, rng), THREAT_BANDS.length, feeling);
        if (seenAs !== real) believed.push(`the ${m.race} is ${THREAT_BANDS[seenAs] ?? "deadly"}`);
        if (feeling !== undefined) {
          believed.push(feelingBelief(feeling));
          if (persona !== null && !grudgeNoticed.has(m.id)) {
            grudgeNoticed.add(m.id);
            log(feelingLog(persona.name, feeling));
          }
        }
        const stays = neverMoves(view, m) ? "never moves" : s.stationary.has(m.id) && steps(player.grid, m.grid) > 1 ? "has not moved from its square" : "";
        const tags = [m.asleep ? "asleep" : "", m.afraid ? "afraid" : "", m.raceFlags.includes("UNIQUE") ? "unique" : "", stays, m.speed > player.speed ? "faster than the character" : ""]
          .filter((t) => t !== "")
          .join(", ");
        return { race: m.race, band: THREAT_BANDS[real] ?? "deadly", ...(rating.description === null ? {} : { capability: rating.description }), away: steps(player.grid, m.grid), tags };
      });

      const creatures = seen.length === 0 ? "No creatures in sight." : groupLines(creatureLines);
      /* What the orders and the persona's ceiling say is part of the situation: a new order or a lower ceiling makes the last answer stale. */
      const situation = JSON.stringify([
        player.depth, healthBand(player.hp, player.maxHp), creatures, statusOf(view, canRead(view)), unexplored, stairs,
        player.hp, player.sp, player.speed, player.grid, s.threats.map((m) => [m.id, m.grid, m.speed, m.hp]), s.unseenDamage,
        hungry(view), explorationPressure.toFixed(2), offers.map((o) => [o.goal, o.risk, o.survival, o.uncertain]).sort(),
        options.orders?.revision(view) ?? "", [...passes].sort(), persona === null ? null : [riskCeiling(persona), persona.quirks.deathwish.on], flourishLines(flourishesNow(), persona),
      ]);
      const draft = opened === null ? undefined : openDraft(offers, view, s, persona, opened.descent, opened.leaving, audit, newCreatures);
      /* A reachable hunt can spend several decisions closing distance before it earns experience. */
      const quick = draft !== undefined ? openReflex(offers, persona, s, draft) : reflexFor(safeHunt(s, persona, terrain) ? offers : decisionMemory.withhold(offers, view, persona), persona, situation, turn, passes, s);
      /* Closing on a reachable hunt target can repeat before the first blow lands. */
      const reflex = quick !== null && loop !== null && quick.goal === loop.tactic && quick.why !== "safe experience in sight" ? null : quick;
      if (reflex !== null) {
        log(`goal: ${reflex.goal}, without asking (${reflex.why})`);
        options.orders?.decided(reflex.goal, view);
        const context: GoalDigest = { depth: player.depth, offers, newCreatures, situation, reflex: reflex.why, ...(draft === undefined ? {} : { decision: sheetOf(draft, reflex.goal, "reflex", settled(reflex.goal, reflex.why)) }), ...(pack === undefined ? {} : { pack }), ...(loop === null ? {} : { loop }) };
        settleLoop(context);
        const decided: Reflex<GoalDigest> = {
          reflex: reflex.why,
          plan: noteStalls(reflex.goal, build(reflex.goal, view, offers.find((offer) => offer.goal === reflex.goal)?.action), view, true, offers.find((offer) => offer.goal === reflex.goal)),
          context,
          answers: { goal: { type: "choice", choice: reflex.goal, confidence: 1, probabilities: { [reflex.goal]: 1 } } },
        };
        return decided;
      }

      if (!open) offers = decisionMemory.withhold(offers, view, persona);
      for (const goal of Object.keys(criteria)) if (goal !== "none_of_these" && !offers.some((offer) => offer.goal === goal)) delete criteria[goal];
      const stuck = decisionMemory.facts(view, persona, offers.map((offer) => offer.goal));
      const orderNote = options.orders?.note(view, player.gold, offers) ?? null;
      /* The situation goes first and the rules last. A state over its budget
       * sheds lessons, outcomes, goals, purpose and then the rules, so the
       * creatures and hit points are always sent. */
      const one = damageFor(s, player.grid, 1, terrain);
      const two = damageFor(s, player.grid, 2, terrain);
      const schedule = journey.schedule(view);
      const evaluatedDive = journey.dive(view, persona, recalling);
      const blocker = evaluatedDive.allowed ? evaluatedDive.route === null ? journey.exitFailure() ?? "no checked down route" : "none" : preparationNow(view, player.depth + 1, persona).map((gap) => gap.reason).join("; ") || journey.blocked(view) || "descent permission is held";
      const numeric = { ...forecastContext(tacticalFrame(view, combatContext(s)), offers, blocker), ...(lastFailedEscape === null ? {} : { failed_escape: lastFailedEscape }) };
      const compiled = contextOf([
        ["stuck", "exploration_pressure", pressure.value > 0 ? pressure.text : undefined],
        ["stuck", "dive_schedule", schedule.stage === 0 || schedule.next === null ? undefined : `After ${schedule.minutes.toFixed(1)} minutes, the target was DL${String(schedule.next.depth)} by minute ${String(schedule.next.minutes)}. ${schedule.stage === 1 ? "Prioritize the next checked down staircase with recovery reserves." : `The target exceeded the persona slack of ${schedule.slack.toFixed(1)} minutes; preparation gates soften while immediate survival and checked routes still apply. The late descent permission is ${evaluatedDive.allowed ? "available" : "blocked"}.`}`],
        ["memory", "character", `Level ${String(player.level)} (${levelBand(player.level)}) ${player.race} ${player.cls}, on dungeon level ${String(player.depth)} (${depthBand(player.depth)}); deepest reached ${String(player.maxDepth)} (${depthBand(player.maxDepth)}).`],
        ["memory", "health", `${healthBand(player.hp, player.maxHp)}: ${String(player.hp)} of ${String(player.maxHp)} hit points`],
        ["memory", "mana", player.maxSp > 0 ? `${manaBand(player.sp, player.maxSp)}: ${String(player.sp)} of ${String(player.maxSp)}` : undefined],
        ["memory", "creatures", creatures],
        ["memory", "incoming", `Up to ${String(one.damage)} HP damage in one action (${hpShare(one.damage, player.hp)}) and ${String(two.damage)} in two (${hpShare(two.damage, player.hp)}). Status danger ${String(one.status)} (${statusDangerBand(one.status)}); uncertainty ${String(one.uncertainty)} HP (${hpShare(one.uncertainty, player.hp)}). These are plausible damage scenarios, not absolute bounds or death probabilities.`],
        ["memory", "tactical", numeric],
        ["memory", "ground", standingOnHarm(view, terrain, player.grid) ? "The ground here is hurting the character." : "Safe ground."],
        /* A tactical question gets the ground within a few steps instead of the level as a whole; code turns the pick into the steps. */
        ["memory", engaged ? "geometry" : "level", engaged ? geometryText(s, terrain) : `${unexplored ? "Unexplored ground remains." : "The level is explored."} ${stairs ? "A down staircase is known." : "No down staircase is known."}`],
        ["memory", "status", statusOf(view, canRead(view))],
        ["memory", "hunger", hungry(view) ? "The character is hungry." : undefined],
        ...entriesOf("memory", swarmNote(seen)),
        ["stuck", "stuck", stuck],
        ["outcomes", "last", lastOutcome ?? undefined],
        ["stuck", "loop", loop === null ? undefined : `Squire is going in circles: it ${loop.detail}.${loop.tactic === null ? "" : ` Choosing ${loop.tactic} again has not worked here: ${loop.why}; pick something else unless nothing else can help.`}`],
        ["outcomes", "recent", textOf(ended[0])],
        ["outcomes", "prior", textOf(ended[1])],
        ["outcomes", "older", textOf(ended[2])],
        ["near_goal", "near_goal", textOf(steeringNow?.nearGoal)],
        ["orders", "orders", orderNote ?? undefined],
        /* The aim note sits with the mid-term goal. The sentences use their own keys because a state key can be filed only once. */
        ["mid_goal", "mid_goal", textOf(steeringNow?.midGoal)],
        ["mid_goal", "aims", aimNote ?? undefined],
        ["long_goal", "long_goal", textOf(steeringNow?.longGoal)],
        ["purpose", "gaps", gapFacts(view, persona, journey.depthMinutes(view), journey.firstStair(view), stairsUnderfoot(s, terrain))],
        ["persona", "persona", persona === null || open && personaOwner === "code" ? undefined : { name: persona.name, ...personaState(persona, backstoryTokens, open), ...pursuitFacts(steeringNow?.pursuits ?? []), ...(flourishLines(flourishesNow(), persona).length === 0 ? {} : { family: flourishLines(flourishesNow(), persona).join(" ") }), ...(believed.length === 0 ? {} : { believes: `${believed.join("; ")}.` }) }],
        ...entriesOf("knowledge", lessonsFor(view)),
        ["knowledge", "remembers", draft === undefined || personaOwner === "code" ? undefined : textOf(experienceLines(options.experience?.() ?? [], persona, turn, draft.inSight).join(" "))],
        ...entriesOf("manual", manual(view)),
        ["manual", "rules", HANDBOOK.join(" ")],
      ]);
      const fitted = fitToBudget(compiled, stateBudget);
      if (fitted.shed.length > 0) log(`goal: the request was over ${String(stateBudget)} tokens, so it leaves out ${fitted.shed.join(", ")}`);
      if (fitted.over) log(`goal: the request is still over ${String(stateBudget)} tokens`);
      const layers = fitted.context;
      const state = stateOf(layers);
      const gaps = offers.find((offer) => offer.goal === "descend")?.gaps;
      const ready = gaps === undefined ? {} : { ready_to_descend: readyToDescend(player.depth, gaps) };
      const gate = pack?.gate === undefined ? {} : { escape: escapeQuestion(`The character has ${String(player.hp)} of ${String(player.maxHp)} hit points (${healthBand(player.hp, player.maxHp)}) and could take up to ${String(one.damage)} damage (${hpShare(one.damage, player.hp)}) before its next action.`) };
      const question: Question<GoalDigest> = {
        request: {
          state,
          questions: draft !== undefined
            ? { goal: decisionQuestion(offers.map((offer) => ({ goal: offer.goal, text: criteria[offer.goal] ?? offer.criteria })), draft.candidates, persona === null || personaOwner === "code" ? null : persona.name), ...(options.orders?.ask(offers, view) ?? {}) }
            : persona === null
              ? { goal, ...gate, ...ready }
              : { goal, ...gate, in_character: { type: "choice", instructions: inCharacterInstructions(persona), criteria }, ...ready, ...(options.orders?.ask(offers, view) ?? {}) },
        },
        context: { depth: player.depth, offers, newCreatures, situation, layers, get audit() { return auditText(); }, stateHash: stateHash(state), ...(draft === undefined ? {} : { open: draft }), ...(pack === undefined ? {} : { pack }), ...(loop === null ? {} : { loop }) },
      };
      const requestTokens = estimateTokens(JSON.stringify(question.request));
      log(`goal: full request estimate ${String(requestTokens)} tokens`);
      return { ...question, context: { ...question.context, requestTokens } };
    },

    choose(answers: Readonly<Record<string, Answer>>, digest: GoalDigest, view: AgentView, answeredBy?: string | null): Choice {
      view = flourishView(view);
      if (answeredBy != null && !participants.has(answeredBy)) {
        participants.add(answeredBy);
        writeRecord(log, { event: "judgment-participation", id: `answer${String(character)}:${String(participants.size)}`, character, turn: view.turn(), depth: view.player().depth, answerer: answeredBy });
      }
      if (answeredBy !== undefined) latestModel = answeredBy;
      if (answeredBy !== undefined && digest.stateHash !== undefined) digest.answerKey = answerKeyOf(answeredBy, digest.stateHash);
      if (digest.open !== undefined) return chooseOpen(answers, digest, view);
      let answer = answers["goal"];
      const proposed = answer?.type === "choice" ? answer.choice : null;
      const escapeAnswer = answers["escape"];
      const escaping = escapeAnswer?.type === "noul" && digest.pack?.gate !== undefined && escapeAnswer.p >= digest.pack.gate.high;
      if (!escaping && answer?.type === "choice" && digest.offers.find((offer) => offer.goal === proposed)?.forecast?.blocker !== undefined) {
        const safer = digest.offers.filter((offer) => offer.forecast?.viable === true).sort((a, b) => compareForecasts(a, b) || a.risk - b.risk)[0];
        if (safer !== undefined) {
          log(`goal: ${answer.choice} loses its forecasted exchange; taking ${safer.goal}`);
          answer = { type: "choice", choice: safer.goal, confidence: 1, probabilities: { [safer.goal]: 1 } };
        }
      }
      if (answer?.type !== "choice") return ownChoice(digest, view);
      const failed = settleLoop(digest);
      const gate = digest.pack?.gate;
      const safety = reflexFor(digest.offers, personaOf(), digest.situation ?? "", view.turn(), options.orders?.passes(view) ?? new Set(), situationNow(view), true);
      const populationSearch = safety?.why === "walk the population exit search before clearing replacements" || safety?.why === "follow the checked population exit";
      const forcedStairs = populationSearch && safety?.goal === "leave_level" && fastPackOverwhelms(view, personaOf());
      const survivalAllowed = safety === null ? null : new Set(digest.offers.filter((offer) => offer.goal === safety.goal || !forcedStairs && (
        populationSearch && (offer.goal === "close_door" || classOf(offer.goal) === "escape" && (offer.survival ?? 0) > 0) ||
        classOf(safety.goal) === "escape" && classOf(offer.goal) === "escape" && offer.forecast?.viable === true && (offer.survival ?? 0) > 0)).map((offer) => offer.goal as string));
      if (safety !== null) log(`goal: survival gate for ${safety.why}; choosing among ${[...survivalAllowed!].join(", ")}`);
      let allowed: ReadonlySet<string> | null = survivalAllowed;
      if (gate !== undefined) {
        const escape = answers["escape"];
        gate.p = escape?.type === "noul" ? escape.p : null;
        const s = situationNow(view);
        const p = view.player();
        if (gate.p !== null && s.awake.length > 0 && s.unseenDamage === 0 &&
          p.status.poisoned === 0 && p.status.cut === 0 && p.status.blind === 0 && p.status.confused === 0 &&
          s.threats.every((monster) => breederBlow(view, monster, observedDamage) !== null)) {
          const window = damageFor(s, p.grid, 2, terrain);
          const bound = Math.min(1, window.damage / Math.max(1, p.hp) + (1 - s.hpShare));
          if (window.status === 0 && gate.p > bound) {
            log(`goal: escape estimate capped by observed breeder blows and HP (${gate.p.toFixed(2)} -> ${bound.toFixed(2)}).`);
            gate.p = bound;
          }
        }
        if (gate.p !== null) {
          gate.band = bandOf(gate.p, gate);
          const ranked = allowedGoals(gate.band, digest.offers);
          if (ranked !== null) {
            const intersection = survivalAllowed === null ? ranked : new Set([...ranked].filter((goal) => survivalAllowed.has(goal)));
            allowed = intersection.size > 0 ? intersection : survivalAllowed;
          }
          if (allowed !== null) gate.allowed = [...allowed].filter((goal) => goal !== "none_of_these");
          log(`goal: escape gate ${gate.p.toFixed(2)} against ${gate.low.toFixed(2)} and ${gate.high.toFixed(2)} (${gate.band})${gate.allowed === undefined ? "" : `, choosing among ${gate.allowed.join(", ")}`}`);
        }
      }
      /* An unsure answer is not followed on its own: the gate's lean picks the class, and the safest option of that class is taken. */
      const confidenceFloor = floorNow();
      const unsure = gate !== undefined && answer.confidence < confidenceFloor ? lowConfidencePick(allowed === null ? digest.offers : digest.offers.filter((o) => allowed.has(o.goal)), gate.p ?? null, gate.low) : null;
      if (unsure !== null && unsure !== failed) {
        digest.pack!.lowConfidence = unsure;
        log(`goal: ${unsure}, the answer was unsure (${answer.confidence.toFixed(2)}), so the safest ${classOf(unsure)} option`);
        const offer = digest.offers.find((o) => o.goal === unsure)!;
        options.orders?.decided(offer.goal, view);
        return { plan: noteStalls(offer.goal, build(offer.goal, view, offer.action), view, true, offer) };
      }
      /* Chaos yields to danger and to doubt: once the gate narrows the choice, or the answer was unsure, the top option is taken. */
      const calm = survivalAllowed === null && (gate?.band === undefined || gate.band === "stay") && !(gate !== undefined && answer.confidence < confidenceFloor);
      let pick = decide(answer, answers["in_character"], digest, answers, view, allowed, calm && unsure === null, failed);
      if (failed !== null && pick === failed) {
        log(`goal: ${pick} again after the loop, so Squire picks without it`);
        return ownChoice(digest, view, failed);
      }
      if (pick === "none_of_these") {
        const p = view.player();
        const s = situationNow(view);
        const hurt = p.maxHp > 0 && p.hp <= p.maxHp * cfg.retreatFraction;
        const danger = (hurt && (s.awake.length > 0 || p.status.poisoned > 0 || p.status.cut > 0)) || s.unseenDamage > 0 || s.worst >= 2 || digest.offers.some((o) => o.risk > 0.3);
        if (danger) {
          const priority: Goal[] = [
            ...(stairsUnderfoot(s, terrain) ? ["leave_level", "retreat"] as const : []),
            "teleport", "teleport_level", "teleport_other", "cast_escape", "phase", "heal", "device", "cast_heal", "break_sight", "quaff_unknown", "read_unknown",
            ...(!immediateDanger(s) ? ["recall_town", "deep_descent", "leave_level"] as const : []),
            "retreat",
            "fight", "shoot", "cast_attack", "aim_wand", "throw_oil",
          ];
          /* A refusal cannot turn survival into a loot errand, even when the persona rejected every useful action. */
          const fresh = offersFor(s, cfg, terrain, personaOf(), visitedShops, triedStudies, false, recallPending(p, recallRead, view.turn()), offeredWiden, false, null, options.strategy?.().aims ?? [], [], flourishesNow(), options.strategy?.().storeMemory, options.strategy?.().homeStock);
          const offered = fresh.filter((offer) => priority.includes(offer.goal) && (allowed === null || allowed.has(offer.goal)) && digest.offers.some((old) => old.goal === offer.goal));
          const working = offered.filter((offer) => !failingFallback(offer.goal));
          const candidates = working.length > 0 ? working : offered;
          const fallbackOffer = candidates.sort((a, b) => {
            const adequate = Number((b.survival ?? 0) > 0) - Number((a.survival ?? 0) > 0);
            return compareForecasts(a, b) || adequate || a.risk - b.risk || priority.indexOf(a.goal) - priority.indexOf(b.goal);
          })[0];
          const fallback = fallbackOffer?.goal;
          if (fallback === undefined) return ownChoice(digest, view);
          if (candidates.every((offer) => offer.forecast?.viable === false)) log(`goal: least-loss fallback (${fallback}); every executable forecast is nonviable`);
          log(`goal: none fit in danger, taking the survival fallback (${fallback})`);
          digest.fallback = fallback;
          settleFallback(view);
          pendingFallback = { goal: fallback, hp: p.hp, depth: p.depth };
          return { plan: noteStalls(fallback, build(fallback, view, fallbackOffer?.action), view, true, fallbackOffer) };
        }
        return ownChoice(digest, view);
      }
      let offer = digest.offers.find((o) => o.goal === pick);
      if (offer === undefined) {
        return ownChoice(digest, view);
      }
      /* The goal gate prices the pick by what a wrong one costs: how much likelier it is to end in death soon than the safest option of its class. */
      const gateMode = gateNow();
      const price = gateMode === "off" ? null : priceGoal(answer, digest.offers, offer.goal, floorNow());
      if (price !== null) {
        const safer = digest.offers.find((o) => o.goal === price.safest);
        const acted = gateMode === "acting" && price.unsure && safer !== undefined && safer.goal !== failed;
        digest.regret = { ...price, acted };
        if (price.unsure) log(`goal: ${pick} asked ${price.need.toFixed(2)} for ${price.regret.toFixed(2)} more risk than ${price.safest} and the answer gave ${price.confidence.toFixed(2)}${acted ? `, so ${price.safest}` : " (shadow, followed)"}`);
        if (acted && safer !== undefined) offer = safer;
      }
      /* Persona blending and quirks must retain the survival permission. */
      if (survivalAllowed !== null && !survivalAllowed.has(offer.goal) && safety !== null) {
        offer = digest.offers.find((candidate) => candidate.goal === safety.goal)!;
        log(`goal: the survival gate requires ${offer.goal}: ${safety.why}`);
      }
      if (offer.forecast?.blocker !== undefined) {
        const safer = digest.offers.filter((candidate) => candidate.forecast?.viable === true && (allowed === null || allowed.has(candidate.goal)))
          .sort((a, b) => compareForecasts(a, b) || a.risk - b.risk)[0];
        if (safer !== undefined) {
          log(`goal: ${offer.goal} loses its forecasted exchange; taking ${safer.goal}`);
          offer = safer;
        }
      }
      if (pick !== offer.goal) {
        pick = offer.goal;
        if (digest.trace !== undefined) digest.trace = { ...digest.trace, pick };
      }
      options.orders?.decided(offer.goal, view);
      if (digest.situation !== undefined) lastAnswer = { situation: digest.situation, turn: view.turn(), pick: offer.goal, model: answeredBy ?? latestModel, packVersion: QUESTION_PACK_VERSION, policyVersion: GOAL_POLICY_VERSION };
      const trace = digest.trace;
      if (trace !== undefined && trace.pick !== trace.advice) {
        log(`goal: ${pick}, against advice (${trace.advice})${trace.quirk === undefined ? "" : `: ${trace.quirk}`}`);
      } else {
        log(`goal: ${pick} (${String(Math.round((answer.probabilities[pick] ?? 0) * 100))}%)`);
      }
      return { plan: noteStalls(offer.goal, build(offer.goal, view, offer.action), view, true, offer) };
    },

    trigger(view, plan) {
      observeLevel(view);
      decisionMemory.observe(view);
      situationNow(view, false, true);
      if (["explore", "rest", "fetch"].includes(plan.label) && takeDive(view)) return "A down staircase has a checked route and the dive policy calls for descent.";
      if (openNow(view) && ["explore", "rest", "fetch"].includes(plan.label) && downTold !== levelKey(view) && knownDownStairs(view, terrain).length > 0 && journey.dive(view, personaOf(), recallPending(view.player(), recallRead, view.turn())).allowed) {
        downTold = levelKey(view);
        return "A way down is now known, so the options have changed.";
      }
      const exiting = journey.breederExit(view);
      /* A search for the missing staircase has to run; interrupting it every step was the loop. */
      if (exiting && !(plan.label === "explore" && journey.searchingNow(view)) && ["explore", "rest", "fetch"].includes(plan.label)) return "Breeder growth, clearing cost or a fast pack marked this level for departure.";
      const watched = plan as Partial<WatchedPlan> & { settle?: (v: AgentView) => void; goal?: Goal | null; lostActions?: (v: AgentView) => number; mismatch?: (v: AgentView) => string | null; dangerRose?: (v: AgentView) => string | null; travelWatch?: TravelWatch };
      watched.settle?.(view);
      /* Paralysis never shows at an input wait: the game skips the character's
       * turns and asks again once it can move. A one-action command followed by
       * many game turns is how it looks, whatever the frame delay. */
      const lost = watched.lostActions?.(view) ?? 0;
      if (lost >= LOST_ACTIONS) {
        const p = view.player();
        const beside = view.monsters().filter((m) => m.visible && !m.asleep && steps(m.grid, p.grid) <= 1);
        for (const m of beside) {
          disablers.add(m.race);
          const recent = (heldTurns.get(m.race) ?? []).filter((turn) => turn <= view.turn() && view.turn() - turn <= 20 * turnsPerAction(p.speed, options.speedEnergy));
          if (recent[recent.length - 1] !== view.turn()) recent.push(view.turn());
          heldTurns.set(m.race, recent);
        }
        const who = beside.length === 0 ? "" : ` beside the ${[...new Set(beside.map((m) => m.race))].join(" and the ")}`;
        const reason = `The character lost about ${String(lost)} turns (${countBand(lost)})${who} without acting, so something held it.`;
        noteOutcome(`${plan.label} stopped: ${reason}`);
        return reason;
      }
      if (exiting && watched.checkedExit === true && journey.exitWay(view) === null) return `The breeder exit route stopped: ${journey.exitFailure() ?? "an unexplained hit prevents a checked walk"}.`;
      const errand = watched.goal ?? null;
      if (errand !== "eat" && hungry(view) && readPack(view).food.length > 0 && creatureDamageFor(situationNow(view), view.player().grid, terrain) === 0) return "The hungry character can eat before continuing the plan.";
      if (errand !== null && ERRANDS.has(errand)) {
        const s = situationNow(view);
        const p = view.player();
        const incoming = creatureDamageFor(s, p.grid, terrain);
        if (incoming > 0 && incoming >= p.hp && !(errand === "descend" && stairsUnderfoot(s, terrain))) {
          const reason = "A creature in view can now kill the character before its next action.";
          noteOutcome(`${plan.label} stopped: ${reason}`);
          return reason;
        }
        if (WALKS.has(errand) && walksIntoDeath(s, terrain, errand)) return "Resolve the attacking creature or escape before continuing travel.";
      }
      const stopped = watched.watcher?.check(view) ?? null;
      if (stopped !== null) {
        noteOutcome(`${plan.label} stopped: ${stopped.detail}`);
        return stopped.detail;
      }
      /* A command whose result does not match what it should have done, or
       * one that made the danger worse, ends the plan: the next step was
       * chosen for a state that no longer holds. */
      const failed = watched.mismatch?.(view) ?? null;
      if (failed !== null) commitment.broken("the last command did not do what it was chosen for");
      const rose = failed === null ? (watched.dangerRose?.(view) ?? null) : null;
      const interrupt = watched.travelWatch?.check(view, failed) ?? null;
      const reason = failed ?? rose ?? interrupt?.detail ?? null;
      if (reason === null) return null;
      const sentence = `${reason.charAt(0).toUpperCase()}${reason.slice(1)}`;
      noteOutcome(`${plan.label} stopped: ${sentence}`);
      return sentence;
    },
  };
  return planner;
}
