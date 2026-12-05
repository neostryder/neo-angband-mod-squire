/** Preparation uses reported abilities and named supplies, never unidentified item effects. */

import type { AgentView, ItemView } from "../host-adapter.js";
import { canRead, detectionSources, hungry, readPack } from "../brain/pack.js";
import { poisonCures, shownName, supplyName, supplyNeeds, type SupplyNeed } from "../town/needs.js";
import { TV } from "../gear/compare.js";
import type { Persona } from "../persona/persona.js";
import { drive } from "./pursuits.js";
import { depthBand } from "../brain/bands.js";

const TV_FLASK = 27;

export interface Supplies {
  readonly cures: number;
  readonly poison: number;
  readonly critical: number;
  readonly serious: number;
  readonly phase: number;
  readonly escapes: number;
  readonly recall: number;
  readonly food: number;
  readonly fuel: number;
  readonly lastingLight: boolean;
  readonly workingLight: boolean;
  readonly lightTurns: number;
  readonly flasks: number;
}

function namedCount(view: AgentView, pattern: RegExp): number {
  return view.inventory().reduce((sum, item) => sum + (pattern.test(shownName(item) ?? "") ? item.number : 0), 0);
}

export const HEALING_POTION = /\bPotions? of Cure (Light|Serious|Critical) Wounds\b/i;
const PHASE_SCROLL = /\bScrolls? of Phase Door\b/i;
const TELEPORT_SCROLL = /\bScrolls? of (Teleportation|Teleport Level)\b/i;
const TELEPORT_STAFF = /\bStaff of Teleportation\b/i;
const PHASE_SPELL = /^(Phase Door|Blink|Shadow Shift)$/i;
const TELEPORT_SPELL = /^(Teleport Self|Portal|Warp)$/i;
/** Fail rate, in percent, above which an escape spell is too unreliable to count. */
const RELIABLE_FAIL = 15;

function staffCharges(view: AgentView): number {
  return view.inventory().reduce((sum, item) => {
    const name = shownName(item) ?? "";
    const charges = /\((\d+) charges?\)/i.exec(name);
    return sum + (TELEPORT_STAFF.test(name) && charges !== null ? Number(charges[1]) : 0);
  }, 0);
}

/** Whether using this item is an escape: a Phase Door or teleport scroll, or a Staff of Teleportation. */
export function escapeItem(item: ItemView): boolean {
  const name = shownName(item) ?? "";
  return PHASE_SCROLL.test(name) || TELEPORT_SCROLL.test(name) || TELEPORT_STAFF.test(name);
}

/** Escape scrolls and Staff of Teleportation charges in the pack. Spells are not counted. */
export function escapeItems(view: AgentView): number {
  return namedCount(view, PHASE_SCROLL) + namedCount(view, TELEPORT_SCROLL) + staffCharges(view);
}

/** Whether the character knows an escape spell it casts reliably. */
export function reliableEscapeSpell(view: AgentView): boolean {
  return readPack(view).escapeSpell.some((spell) => spell.fail <= RELIABLE_FAIL && (PHASE_SPELL.test(spell.name) || TELEPORT_SPELL.test(spell.name)));
}

export function supplies(view: AgentView): Supplies {
  const inventory = view.inventory();
  view = { ...view, inventory: () => inventory };
  const player = view.player();
  const light = view.equipment().find((item) => item !== null && item.tval === TV.LIGHT) ?? null;
  const permanent = light !== null && (light.artifact || light.flags.includes("NO_FUEL"));
  const lightTurns = light?.timeout ?? 0;
  const workingLight = light !== null && (lightTurns > 0 || permanent);
  /* A lantern refills from flasks of oil; a torch is replaced by a spare torch. */
  const lantern = light !== null && /\bLantern\b/i.test(shownName(light) ?? "");
  const pack = readPack(view);
  const reliable = pack.escapeSpell.filter((spell) => spell.fail <= RELIABLE_FAIL);
  const lastingLight = player.classFlags.includes("UNLIGHT") || player.objectFlags.includes("NO_FUEL") || permanent ||
    light === null && player.light > 0 && player.objectFlags.some((flag) => flag === "LIGHT_2" || flag === "LIGHT_3");
  return {
    cures: namedCount(view, HEALING_POTION),
    poison: poisonCures(view),
    critical: namedCount(view, /\bPotions? of Cure Critical Wounds\b/i),
    serious: namedCount(view, /\bPotions? of Cure (Serious|Critical) Wounds\b/i),
    phase: namedCount(view, PHASE_SCROLL) + (reliable.some((spell) => PHASE_SPELL.test(spell.name)) ? 2 : 0),
    escapes: namedCount(view, TELEPORT_SCROLL) + staffCharges(view) + (reliable.some((spell) => TELEPORT_SPELL.test(spell.name)) ? 2 : 0),
    recall: namedCount(view, /\bScrolls? of Word of Recall\b/i),
    food: view.inventory().reduce((sum, item) => sum + (pack.food.some((food) => food.handle === item.handle) ? item.number : 0), 0),
    fuel: view.inventory().reduce((sum, item) => {
      const name = shownName(item) ?? "";
      const matches = lantern ? item.tval === TV_FLASK && /\bFlasks? of Oil\b/i.test(name) :
        item.tval === TV.LIGHT && /\bWooden (Torch|Torches)\b/i.test(name) && item.timeout > 0;
      return sum + (matches ? item.number : 0);
    }, 0),
    lastingLight,
    workingLight,
    lightTurns,
    flasks: inventory.reduce((sum, item) => sum + (item.tval === TV_FLASK ? item.number : 0), 0),
  };
}

/** Measurements distinguish usable commands from strategic reserve allowances. */
export function inventoryFacts(view: AgentView, kills: number | null = null) {
  const player = view.player();
  const pack = readPack(view);
  const items = [...view.inventory(), ...(view.quiver?.() ?? [])];
  const count = (sources: readonly { readonly handle: number }[]) => {
    const handles = new Set(sources.map((source) => source.handle));
    return items.reduce((sum, item) => sum + (handles.has(item.handle) ? item.number : 0), 0);
  };
  const spells = (sources: typeof pack.escapeSpell) => sources.map((spell) => ({ name: spell.name, casts: spell.mana > 0 ? Math.floor(player.sp / spell.mana) : "unlimited", fail: spell.fail }));
  const devices = pack.teleport.filter((item) => !/Scroll/i.test(item.name));
  const charges = devices.map((item) => /\((\d+) charges?\)/i.exec(item.name)?.[1]);
  return { class: player.cls, clev: player.level, hp: player.hp, maxHp: player.maxHp, xp: player.exp, maxXp: player.maxExp, kills,
    offense: { oil: count(pack.oil), missiles: count(pack.ammo), devices: pack.attackWand.length, spells: spells(pack.attackSpell) },
    actualEscapes: { scrolls: count([...pack.phase, ...pack.teleport.filter((item) => /Scroll/i.test(item.name))]), devices: devices.length,
      charges: charges.some((value) => value === undefined) ? null : charges.reduce((sum, value) => sum + Number(value), 0), spells: spells(pack.escapeSpell) } };
}

/**
 * Current fuel can cover a shallow trip without a spare torch or oil flask.
 * Escapes are not trips: a staircase taken to survive is never held back by it.
 */
export function tripLight(view: AgentView, persona: Persona | null = null): boolean {
  const stock = supplies(view);
  return stock.lastingLight || stock.workingLight && (stock.fuel >= descentPolicy(persona).reserve ||
    view.player().depth < 5 && stock.lightTurns >= lightBudget(persona));
}

export function lightBudget(persona: Persona | null): number {
  return Math.ceil(500 * descentPolicy(persona).scale);
}

export interface Requirement {
  readonly kind: "level" | "hp" | "light" | "food" | "healing" | "poison" | "phase" | "recall" | "protection";
  readonly reason: string;
  /** Immediate survival and deeper preparation retain their guard during ordinary readiness answers. */
  readonly severe?: true;
}

/** The poison timer must expire before it consumes the persona's health reserve. */
export function poisonRecovery(view: AgentView, persona: Persona | null): boolean {
  const player = view.player();
  return !view.apiVersion.startsWith("2.") && player.status.poisoned > 0 && player.status.cut === 0 &&
    player.hp > player.status.poisoned + player.maxHp * (0.2 + 0.2 * (1 - drive(persona)));
}

export function restRestoresMana(cls: string): boolean {
  return cls !== "Blackguard";
}

/** Preparation and tempo share the same appetite so optional gates cannot restore a universal floor. */
export function descentPolicy(persona: Persona | null) {
  const s = persona?.sliders;
  const quirk = (name: "cowardice" | "forgetful" | "delusional" | "deathwish") => persona?.quirks[name].on === true ? persona.quirks[name].strength / 100 : 0;
  const appetite = Math.max(0, Math.min(1, 0.5 +
    0.003 * ((s?.ambition ?? 70) - 70) + 0.002 * ((s?.boldness ?? 65) - 65) +
    0.0025 * ((s?.impulsiveness ?? 50) - 50) - 0.002 * ((s?.selfpreservation ?? 55) - 55) -
    0.0015 * ((s?.patience ?? 50) - 50) - 0.001 * ((s?.paranoia ?? 50) - 50) -
    0.001 * ((s?.escapes ?? 50) - 50) - 0.001 * ((s?.levelfeel ?? 50) - 50) + 0.001 * ((s?.optimism ?? 50) - 50) -
    0.001 * ((s?.towntrips ?? 35) - 35) +
    0.25 * quirk("forgetful") + 0.15 * quirk("delusional") + 0.5 * quirk("deathwish") - 0.5 * quirk("cowardice")));
  return { appetite, scale: 1.5 - appetite, hpShare: 0.95 - 0.3 * appetite, recoveryShare: Math.min(1, 1.25 - 0.5 * appetite),
    reserve: Math.max(1, Math.round(2 * (1 - appetite))), food: Math.round(4 * (1 - appetite)),
    risk: 0.1 + 0.7 * appetite, poisonDepth: Math.ceil(3 + 4 * appetite), trainMinutes: 4 * (1 - appetite) ** 2,
    reversals: Math.round(1 + 4 * appetite), refreshes: Math.round(1 + 4 * (1 - appetite)) };
}

/** The kit and persona set health and experience floors that pacing cannot erase. */
function classFloor(cls: string, depth: number, persona: Persona | null): readonly [number, number] {
  const policy = descentPolicy(persona);
  const martial = ["Warrior", "Blackguard", "Paladin", "Ranger"].includes(cls);
  const scale = policy.scale;
  if (depth > 10) {
    const hp = martial || ["Rogue", "Priest", "Druid"].includes(cls) ? 60 : 80;
    const level = martial ? 6 : cls === "Rogue" ? 10 : 15;
    return [Math.ceil(hp * scale), Math.ceil(Math.max(depth, level) * scale)];
  }
  const caster = ["Mage", "Necromancer"].includes(cls);
  const caution = Math.max(0, 0.5 - policy.appetite);
  return [Math.ceil((10 + (depth - 2) * (martial ? 6 : 5) + 24 * caution) * scale),
    Math.max(1, Math.ceil((depth - policy.appetite) * (caster ? 1 : 0.8) * scale))];
}

/** Spare shallow capacity can replace reserves, but time alone cannot. */
function descentReserve(view: AgentView, depth: number, persona: Persona | null): number {
  const policy = descentPolicy(persona);
  const player = view.player();
  view = { ...view, player: () => player };
  if (depth >= policy.poisonDepth || player.hp < player.maxHp * policy.hpShare || hungry(view) || !tripLight(view, persona) || supplies(view).food < policy.food ||
    [player.status.poisoned, player.status.cut, player.status.blind, player.status.confused, player.status.afraid, player.status.stun].some((value) => value > 0)) return policy.reserve;
  const [hp, level] = classFloor(player.cls, depth, persona);
  const spare = Math.max(0, Math.min(player.maxLevel - level, player.maxHp / hp - 1));
  return Math.max(0, policy.reserve - Math.floor(spare / (1 + 2 * policy.scale)));
}

/** Cures can fund shallow contact; cautious personas still keep an independent escape. */
export function escapeReserve(view: AgentView, depth: number, persona: Persona | null, reserve = descentReserve(view, depth, persona)): number {
  const policy = descentPolicy(persona);
  return persona !== null && depth <= Math.ceil(1 + 2 * policy.appetite) && supplies(view).cures > policy.reserve
    ? Math.ceil(reserve * Math.max(0, 1 - 3 * policy.appetite)) : reserve;
}


export function descentWait(persona: Persona | null): number {
  return descentPolicy(persona).trainMinutes;
}

export interface PreparationSource {
  readonly satisfiable: boolean;
  readonly why: string;
}

export interface DescentContext {
  readonly minutes: number;
  readonly turns: number;
  readonly overdue: boolean;
  readonly sources: Partial<Record<Requirement["kind"], PreparationSource>>;
}

export interface ShallowTravelContext {
  readonly route: number | null;
  readonly recover: boolean;
  readonly fight: { readonly loss: number; readonly actions: number } | null;
  readonly explore: boolean;
  readonly resupply: { readonly value: number; readonly cost: number } | null;
  readonly committed: boolean;
  readonly stairPermission: boolean;
  readonly recalling: boolean;
  readonly minutes: number;
}

export function executableOffense(view: AgentView): boolean {
  const pack = readPack(view);
  return view.player().status.paralyzed === 0 && (pack.oil.length > 0 || pack.launcher && pack.ammo.length > 0 || pack.attackSpell.length > 0 || pack.attackWand.length > 0);
}

/** A caster's fallback and a Ranger's launcher need enough stock to start another fight. */
export function offensiveShortfall(view: AgentView, persona: Persona | null): SupplyNeed | null {
  const cls = view.player().cls;
  const kind = cls === "Ranger" ? "ammo" : ["Mage", "Necromancer", "Priest", "Druid"].includes(cls) ? "oil" : null;
  if (kind === null) return null;
  const needs = supplyNeeds(view, readPack(view), persona);
  const need = needs.find((row) => row.kind === kind);
  if (need === undefined) return null;
  const fuel = kind === "oil" ? needs.find((row) => row.kind === "light" && row.name === need.name)?.want ?? 0 : 0;
  const reserve = Math.ceil((need.want - fuel) * (0.1 + (persona?.sliders.selfpreservation ?? 55) / 500));
  const want = fuel + Math.max(1, reserve);
  return need.have < want ? { ...need, want, essential: true } : null;
}

/** Preparation debt competes with executable activities under one persona's costs. */
export function assessShallowTravel(view: AgentView, persona: Persona | null, context: ShallowTravelContext) {
  const player = view.player();
  const policy = descentPolicy(persona);
  const stock = supplies(view);
  const slider = (name: "selfpreservation" | "paranoia" | "patience" | "boldness" | "towntrips" | "levelfeel") => (persona?.sliders[name] ?? 50) / 100;
  const weights = { progress: 1 + 4 * policy.appetite, uncertainty: (0.5 + slider("selfpreservation") + slider("paranoia")) * policy.scale,
    engagement: 0.5 + slider("boldness"), training: 0.25 + slider("patience"), travel: 1.5 - slider("towntrips"), exploration: 0.5 + slider("patience") + slider("levelfeel") / 2 };
  const martial = ["Warrior", "Blackguard", "Paladin", "Ranger"].includes(player.cls);
  const hp = (10 + (player.depth - 1) * (martial ? 6 : 5) + 24 * Math.max(0, 0.5 - policy.appetite)) * policy.scale;
  const trainingTarget = 1 + player.depth * (1.25 + 0.5 * (persona?.sliders.selfpreservation ?? 55) / 100 - 0.75 * policy.appetite);
  /* Small slider changes can price partial debt without demanding an entire extra level. */
  const minimum = Math.round(trainingTarget);
  const training = { name: "training-minimum", level: player.level, minimum, met: player.level >= minimum };
  const offense = executableOffense(view);
  const debt = { level: Math.max(0, trainingTarget - player.level) / trainingTarget, hp: Math.max(0, hp - player.maxHp) / Math.max(1, hp),
    offense: offense ? 0 : 1, healing: Math.max(0, policy.reserve - stock.cures) / policy.reserve,
    escapes: Math.max(0, escapeReserve(view, player.depth + 1, persona) - stock.phase - stock.escapes) / policy.reserve,
    poison: 0.5 * ((player.depth + 1) / 10) ** 2 * Math.max(0, policy.reserve - stock.poison) / policy.reserve,
    food: Math.max(0, policy.food - stock.food) / Math.max(1, policy.food), light: tripLight(view, persona) ? 0 : 1 };
  const hard = player.dead ? "dead" : !stock.workingLight && !stock.lastingLight ? "no-light" : hungry(view) ? stock.food === 0 ? "starving" : "eat-first" :
    player.status.paralyzed > 0 ? "cannot-act:paralyzed" : null;
  const pressure = Math.min(1, context.minutes / (1 + 4 * weights.training));
  const health = Math.max(0, 1 - player.hp / Math.max(1, player.maxHp)) * weights.uncertainty;
  const mana = restRestoresMana(player.cls) ? Math.max(0, player.maxSp - player.sp) / Math.max(1, player.maxSp) : 0;
  const hpReserve = player.hp < player.maxHp * policy.hpShare ? weights.progress : 0;
  const preparation = Object.values(debt).reduce((sum, value) => sum + value, 0) * weights.uncertainty / (0.5 + policy.appetite);
  const candidate = (action: string, cost: number, removed: string | null) => ({ action, cost, removed });
  const candidates = [
    candidate("recover", -(health ** 2 * 18 + hpReserve + mana * weights.training) * (1 + pressure), context.recover ? null : "no-safe-recovery"),
    candidate("fight", (context.fight?.loss ?? 0) / Math.max(1, player.hp) * weights.uncertainty / weights.engagement +
      (context.fight?.actions ?? 0) / (10 + 20 * slider("patience")) - weights.training * 2, context.fight === null ? "no-useful-encounter" : null),
    candidate("explore", -weights.exploration / (1 + pressure), context.explore ? null : "no-executable-frontier"),
    candidate("descend", training.met ? preparation + (health + (context.route ?? 0) * 0.02 * weights.travel - weights.progress) * (1 + pressure) : Infinity,
      hard ?? (context.recalling ? "recall-pending" : !context.stairPermission ? "stair-reversal" : context.route === null ? "no-checked-down-route" : context.committed ? "committed-purchase-route" : offensiveShortfall(view, persona) !== null ? "offensive-stock" : null)),
    candidate("resupply", context.resupply === null ? 0 : (context.resupply.cost - context.resupply.value) / 1000 * weights.travel - (context.committed ? weights.progress : 0),
      context.resupply === null ? "no-valuable-purchase-route" : null),
  ];
  const chosen = candidates.filter((row) => row.removed === null && Number.isFinite(row.cost)).sort((a, b) => a.cost - b.cost)[0]?.action ?? "reassess";
  return { chosen, candidates, weights, debt, hard, training };
}

/** Waiting for unavailable preparation spends the persona's patience, even while XP or loot grows. */
export function assessDescent(view: AgentView, depth: number, persona: Persona | null, context: DescentContext) {
  const policy = descentPolicy(persona);
  const player = view.player();
  const stock = supplies(view);
  const minutes = Math.max(context.minutes, context.turns / 600);
  const restlessness = minutes / (1 + 4 * (1 - policy.appetite) ** 2);
  const reserve = descentReserve(view, depth, persona);
  const normal = missingPreparation(view, depth, persona, context.minutes);
  const checks = shallowDiveChecks(view, persona, depth);
  const readiness = relaxationReady(view, depth, persona);
  const train = checks.ranged || policy.appetite > 0.85 || readiness && context.minutes >= policy.trainMinutes;
  const levers = "ambition,boldness,impulsiveness,patience,selfpreservation,paranoia,escapes,levelfeel,optimism,towntrips,quirks";
  const rows = [
    { name: "level", kind: "level", value: player.maxLevel, threshold: checks.levelFloor + (train ? 0 : policy.scale) },
    { name: "maxHp", kind: "hp", value: player.maxHp, threshold: Math.ceil(checks.maxHpFloor * (train ? 1 : 1.25)) },
    { name: "light", kind: "light", value: stock.lastingLight || stock.workingLight && stock.fuel >= policy.reserve ? lightBudget(persona) : stock.lightTurns, threshold: lightBudget(persona) },
    { name: "food", kind: "food", value: hungry(view) ? 0 : stock.food, threshold: policy.food },
    { name: "healing", kind: "healing", value: stock.cures, threshold: reserve },
    { name: "poison", kind: "poison", value: stock.poison, threshold: depth >= policy.poisonDepth ? policy.reserve : 0 },
    { name: "escapes", kind: "phase", value: canRead(view) || reliableEscapeSpell(view) ? stock.phase + stock.escapes : 0, threshold: escapeReserve(view, depth, persona, reserve) },
    { name: "ranged", kind: "protection", value: checks.ranged || !["Mage", "Necromancer"].includes(player.cls) || player.maxLevel >= 8 * policy.scale || policy.appetite > 0.85 ? 1 : 0, threshold: 1 },
  ] as const;
  const requirements = rows.map((row) => {
    const source = context.sources[row.kind] ?? { satisfiable: false, why: "no checked source on this level" };
    const relaxation = depth <= 10 && readiness ? context.overdue ? 1 : Math.min(1, restlessness * (source.satisfiable ? 0.35 : 1)) : 0;
    const floor = row.name === "level" ? checks.levelFloor : row.name === "maxHp" ? checks.maxHpFloor :
      row.name === "healing" || row.name === "escapes" ? Math.min(1, row.threshold) : row.threshold;
    const effective = Math.max(floor, row.threshold * (1 - relaxation));
    return { ...row, effective, levers, ...source, met: row.value >= row.threshold, accepted: row.value >= effective };
  });
  const remaining = depth <= 10 ? normal.filter((gap) => {
    if (gap.reason === "clear status before a planned descent") return true;
    return !requirements.some((row) => row.kind === gap.kind && row.accepted);
  }) : normal;
  const light = requirements.find((row) => row.name === "light")!;
  if (depth <= 10 && !light.accepted && !remaining.some((gap) => gap.kind === "light")) remaining.push({ kind: "light", reason: "light for the trip" });
  const hard = remaining.filter((gap) => depth <= 10 ? gap.kind === "light" && !stock.workingLight && !stock.lastingLight || gap.kind === "food" && hungry(view) && stock.food === 0 : HARD_GAPS.has(gap.kind) || gap.severe === true);
  const statusClear = [player.status.poisoned, player.status.cut, player.status.blind, player.status.confused, player.status.afraid, player.status.stun].every((value) => value === 0);
  const immediate = [
    { name: "currentHp", value: player.hp, threshold: player.maxHp * policy.hpShare, levers, satisfiable: true, why: "safe recovery can restore current HP; route safety is checked separately", met: player.hp >= player.maxHp * policy.hpShare, accepted: player.hp >= player.maxHp * policy.hpShare },
    { name: "statusClear", value: Number(statusClear), threshold: 1, levers: "immediate survival", satisfiable: true, why: "recovery or a usable cure must clear harmful status", met: statusClear, accepted: statusClear },
  ];
  return { hard, soft: remaining.filter((gap) => !hard.includes(gap)), requirements: [...requirements, ...immediate], restlessness,
    override: depth <= 10 && readiness && context.overdue, relaxed: requirements.some((row) => !row.met && row.accepted) };
}

export function earlyDescentReady(view: AgentView, reserves = 2, hpFraction = 1): boolean {
  const player = view.player();
  const pack = readPack(view);
  const caster = ["Mage", "Necromancer"].includes(player.cls);
  return player.hp >= player.maxHp * hpFraction && player.status.poisoned === 0 && player.status.cut === 0 &&
    player.status.blind === 0 && player.status.confused === 0 && player.status.afraid === 0 &&
    (!caster || pack.oil.length > 0 || pack.attackWand.length > 0 || pack.attackSpell.length > 0 || pack.launcher && pack.ammo.length > 0) &&
    supplies(view).cures + escapeItems(view) >= reserves;
}

export function shallowDiveChecks(view: AgentView, persona: Persona | null = null, depth = view.player().depth + 1) {
  const player = view.player();
  const pack = readPack(view);
  const stock = supplies(view);
  const policy = descentPolicy(persona);
  const [maxHpFloor, levelFloor] = classFloor(player.cls, depth, persona);
  const ranged = pack.oil.length > 0 || pack.attackWand.length > 0 || pack.attackSpell.length > 0 || pack.launcher && pack.ammo.length > 0;
  return {
    ranged, fullHp: player.hp === player.maxHp, hpReady: player.hp >= player.maxHp * policy.hpShare,
    casterAttack: ranged || !["Mage", "Necromancer"].includes(player.cls) || policy.appetite > 0.85,
    reserves: stock.cures + stock.phase + stock.escapes, levelFloor, maxHpFloor,
    tripLight: tripLight(view, persona), food: stock.food, hungry: hungry(view),
    statusReady: earlyDescentReady(view, 0, policy.hpShare),
    arrivalSupplies: stock.cures >= policy.reserve && stock.phase + stock.escapes >= escapeReserve(view, depth, persona, policy.reserve) &&
      (escapeReserve(view, depth, persona, policy.reserve) === 0 || canRead(view) || reliableEscapeSpell(view)),
  };
}

function relaxationReady(view: AgentView, depth: number, persona: Persona | null): boolean {
  const checks = shallowDiveChecks(view, persona, depth);
  const stock = supplies(view);
  const policy = descentPolicy(persona);
  const usableEscapes = canRead(view) || reliableEscapeSpell(view) ? stock.phase + stock.escapes : 0;
  return checks.statusReady && view.player().maxHp >= checks.maxHpFloor && view.player().maxLevel >= checks.levelFloor &&
    checks.casterAttack && checks.tripLight && !checks.hungry && stock.food >= policy.food && stock.cures >= Math.min(1, descentReserve(view, depth, persona)) && usableEscapes >= Math.min(1, escapeReserve(view, depth, persona));
}

export function shallowDiveReady(view: AgentView, depth = view.player().depth + 1, persona: Persona | null = null): boolean {
  const player = view.player();
  if (player.depth < 1 || depth > 10 || depth !== player.depth + 1) return false;
  const checks = shallowDiveChecks(view, persona);
  return checks.ranged && checks.hpReady && missingPreparation(view, depth, persona).length === 0;
}

export function deepDescentDepth(view: AgentView): number {
  return Math.max(view.player().depth, view.player().maxDepth) + 5;
}

export function deepDescentReady(view: AgentView, persona: Persona | null): boolean {
  return canRead(view) && view.player().hp >= view.player().maxHp * descentPolicy(persona).hpShare &&
    tripLight(view, persona) && offensiveShortfall(view, persona) === null && missingPreparation(view, deepDescentDepth(view), persona).length === 0;
}

export function unknownScrollReady(view: AgentView, persona: Persona | null): boolean {
  const curiosity = (persona?.sliders.curiosity ?? 50) / 100;
  const paranoia = (persona?.sliders.paranoia ?? 50) / 100;
  return curiosity >= paranoia / 2 + view.player().depth / 20 && deepDescentReady(view, persona);
}

/** The actual destination is checked even when the command starts in town. */
export function missingPreparation(view: AgentView, depth: number, persona: Persona | null = null, depthMinutes = 0, earlyStair = false, stairEscape = false): Requirement[] {
  if (depth <= 1) return [];
  const player = view.player();
  const stock = supplies(view);
  const level = Number.isFinite(player.maxLevel) ? player.maxLevel : player.level;
  const out: Requirement[] = [];
  const need = (kind: Requirement["kind"], enough: boolean, reason: string, severe = false) => { if (!enough) out.push(severe ? { kind, reason, severe } : { kind, reason }); };
  const [classHp, classLevel] = classFloor(player.cls, depth, persona);
  const policy = descentPolicy(persona);
  const caster = ["Mage", "Necromancer"].includes(player.cls);
  const pack = readPack(view);
  const ranged = pack.oil.length > 0 || pack.attackWand.length > 0 || pack.attackSpell.length > 0 || pack.launcher && pack.ammo.length > 0;
  const equipped = ranged || policy.appetite > 0.85;
  const train = depth > 10 || equipped || relaxationReady(view, depth, persona) && depthMinutes >= policy.trainMinutes;
  const reserve = descentReserve(view, depth, persona);
  const hpFloor = Math.ceil(classHp * (train ? 1 : 1.25));
  const levelFloor = classLevel + (train ? 0 : depth <= 10 ? policy.scale : Math.ceil(policy.scale));
  need("level", level >= levelFloor || level >= 50, `maximum character level ${String(levelFloor)}`, true);
  need("hp", player.maxHp >= hpFloor, `${String(hpFloor)} maximum hit points`, true);
  need("protection", [player.status.poisoned, player.status.cut, player.status.blind, player.status.confused, player.status.afraid, player.status.stun].every((value) => value === 0), "clear status before a planned descent", true);
  need("light", stock.workingLight || stock.lastingLight, "working light");
  need("food", stock.food >= policy.food && !hungry(view), `${String(policy.food)} food units and no hunger`);
  if (depth <= 10 || level < 30) need("healing", stock.cures >= reserve, `${String(reserve)} healing potion${reserve === 1 ? "" : "s"}`);
  if (depth >= policy.poisonDepth) need("poison", stock.poison >= policy.reserve, "a poison cure", true);
  const escapes = escapeReserve(view, depth, persona, reserve);
  need("phase", stock.phase + stock.escapes >= escapes && (escapes === 0 || canRead(view) || reliableEscapeSpell(view)), `${String(escapes)} usable escape${escapes === 1 ? "" : "s"}`);
  need("protection", !caster || ranged || level >= 8 * policy.scale || policy.appetite > 0.85, "an affordable ranged attack", true);
  if (depth > 10) {
    need("recall", stock.recall >= Math.round(policy.scale) && canRead(view), "usable Word of Recall");
    need("phase", stock.escapes >= Math.ceil((depth > 25 ? 6 : 2) * policy.scale) && canRead(view), "long escapes for the persona's reserve");
    if (level < 30) need("healing", depth > 25 ? stock.serious >= Math.ceil(10 * policy.scale) : stock.critical >= Math.ceil(3 * policy.scale), "strong cures for the persona's reserve");
    const detectsInvisible = detectionSources(view).some((source) => {
      if (!/^(Detection|Reveal Monsters)$|Rods? of Detection/i.test(source.name) || /charging/i.test(source.name)) return false;
      return source.kind !== "cast" || view.spellbooks().some((book) => book.spells.some((spell) => spell.sidx === source.sidx && spell.fail <= 15));
    });
    need("protection", policy.appetite > 0.85 || player.objectFlags.includes("SEE_INVIS") || player.objectFlags.includes("TELEPATHY") || detectsInvisible, "See Invisible, telepathy or usable detection of invisible creatures");
  }
  const preparationDepth = depth * policy.scale;
  if (preparationDepth >= 20) need("protection", player.objectFlags.includes("FREE_ACT"), "Free Action");
  if (preparationDepth > 20) {
    /* Only known equipped resistance is evidence; an item's raw hidden resists are not. */
    const inspect = view as AgentView & { inspectItem?: (handle: number) => { readonly text: string } | null };
    const texts = view.equipment().flatMap((item) => item === null ? [] : [inspect.inspectItem?.(item.handle)?.text ?? ""]);
    const has = (element: string) => texts.some((text) => [...text.matchAll(/Provides (?:(?:resistance|immunity) to|protection from) ([^.\n]+)/gi)].some((line) => new RegExp(`\\b${element}\\b`, "i").test(line[1] ?? "")));
    /* Race, class and known worn flags count as well as item text: a Dwarf is never blinded. */
    const protects = (element: string, flag: string) => has(element) || player.objectFlags.includes(flag);
    const basics = ["acid", "lightning", "fire", "cold"].filter(has);
    need("protection", has("fire") && basics.length >= (preparationDepth > 25 ? 4 : 3), depth > 25 ? "all four basic resistances" : "fire resistance and two other basic resistances");
    need("protection", player.stats.length >= 5 && [0, 3, 4, ...(caster ? [1] : ["Priest", "Druid", "Paladin"].includes(player.cls) ? [2] : [])].every((index) => (player.stats[index] ?? 0) >= Math.ceil(7 * policy.scale)), `Strength, Dexterity, Constitution and the casting stat at least ${String(Math.ceil(7 * policy.scale))}`);
    if (preparationDepth >= 40) need("protection", has("poison") && protects("confusion", "PROT_CONF"), "poison and confusion resistance");
    if (preparationDepth >= 56) need("protection", protects("blindness", "PROT_BLIND"), "blindness resistance");
    if (preparationDepth >= 60) need("protection", has("chaos") && has("disenchantment"), "chaos and disenchantment resistance");
  }
  if (preparationDepth >= 46) {
    need("hp", player.maxHp >= Math.ceil(500 * policy.scale), `${String(Math.ceil(500 * policy.scale))} maximum hit points`);
    const speed = Math.ceil((preparationDepth >= 81 ? 20 : preparationDepth >= 60 ? 10 : 5) * policy.scale);
    need("protection", player.speed >= 110 + speed, `+${String(speed)} speed`);
    need("healing", namedCount(view, /\bPotions? of (\*?Healing\*?|Life)\b/i) > 0, "large healing");
    if (level < 50) need("protection", player.objectFlags.includes("HOLD_LIFE"), "Hold Life before maximum character level 50");
  }
  if (preparationDepth >= 56) {
    need("protection", player.objectFlags.includes("TELEPATHY"), "telepathy");
    need("healing", namedCount(view, /\bPotions? of Healing\b/i) >= Math.ceil(2 * policy.scale) || namedCount(view, /\bPotions? of (\*Healing\*|Life)/i) >= Math.round(policy.scale), "two Healing potions or one *Healing* or Life potion");
  }
  if (depth >= 100) {
    need("healing", namedCount(view, /\bPotions? of Healing\b/i) >= Math.ceil(5 * policy.scale), `${String(Math.ceil(5 * policy.scale))} Healing potions`);
    need("healing", namedCount(view, /\bPotions? of (\*Healing\*|Life)/i) >= Math.ceil(15 * policy.scale), `${String(Math.ceil(15 * policy.scale))} *Healing* or Life potions`);
    need("protection", namedCount(view, /\bPotions? of Speed\b/i) >= Math.ceil(10 * policy.scale), `${String(Math.ceil(10 * policy.scale))} Speed potions`);
    if (player.maxSp > 100) need("healing", namedCount(view, /\bPotions? of Restore Mana\b/i) >= Math.ceil(15 * policy.scale), `${String(Math.ceil(15 * policy.scale))} Restore Mana potions`);
  }
  return out;
}

export interface PreparationIdentification {
  readonly target: ItemView;
  readonly source: { readonly code: "read"; readonly handle: number; readonly name: string } | { readonly code: "cast"; readonly sidx: number; readonly name: string };
}

/** Unlearned worn runes can explain a protection gap without proving any protection. */
export function identifyPreparation(view: AgentView, persona: Persona | null): PreparationIdentification | null {
  if (persona === null || persona.sliders.curiosity + persona.sliders.paranoia < 100 || !canRead(view) ||
    !missingPreparation(view, view.player().depth + 1, persona).some((gap) => gap.kind === "protection")) return null;
  const target = view.equipment().find((item) => item !== null && /\{\?\?\}/.test(shownName(item) ?? ""));
  if (target === undefined || target === null) return null;
  const scroll = view.inventory().find((item) => item.number > 0 && /\bScrolls? of Identify(?: Rune)?\b/i.test(shownName(item) ?? ""));
  if (scroll !== undefined) return { target, source: { code: "read", handle: scroll.handle, name: shownName(scroll)! } };
  for (const book of view.spellbooks()) {
    for (const spell of book.spells) {
      const info = view.spellInfo?.(spell.sidx);
      if (/^Identify(?: Rune)?$/i.test(spell.name) && spell.learned && !spell.forgotten &&
        (info?.mana ?? spell.mana) <= view.player().sp && (info?.failChance ?? spell.fail) <= 50 && info?.canCastNow !== false) {
        return { target, source: { code: "cast", sidx: spell.sidx, name: spell.name } };
      }
    }
  }
  return null;
}

/** Food and light remain mandatory when pacing lowers early preparation floors. */
const HARD_GAPS: ReadonlySet<Requirement["kind"]> = new Set(["light", "food"]);

/**
 * The preparation a level asks for, split into gaps that always forbid the trip and gaps the
 * model weighs against the persona's readiness threshold.
 */
export function descentGaps(view: AgentView, depth: number, persona: Persona | null = null, depthMinutes = 0, earlyStair = false, stairEscape = false): { readonly hard: Requirement[]; readonly soft: Requirement[] } {
  const all = missingPreparation(view, depth, persona, depthMinutes, earlyStair, stairEscape);
  const hard = (gap: Requirement) => HARD_GAPS.has(gap.kind) || gap.severe === true;
  return { hard: all.filter(hard), soft: all.filter((gap) => !hard(gap)) };
}

/**
 * How sure the model must be that the character is ready before it goes down with soft gaps.
 * Early stagnation lowers the bar while the survival checks still apply.
 */
export function readinessThreshold(persona: Persona | null, depth = 5, turnsWithoutExperience = 0): number {
  const urgency = descentPolicy(persona).appetite;
  const base = Math.min(0.85, Math.max(0.3, 0.8 - 0.6 * urgency));
  if (depth >= 5) return base;
  const minimum = 0.2 + 0.1 * (1 - urgency);
  return Math.max(minimum, base - 0.1 * urgency - turnsWithoutExperience / (2000 * (2 - urgency)));
}

/** One sentence on what the next level down still asks for, for the purpose layer. */
export function gapFacts(view: AgentView, persona: Persona | null = null, depthMinutes = 0, earlyStair = false, stairEscape = false): string | undefined {
  const depth = view.player().depth + 1;
  const gaps = missingPreparation(view, depth, persona, depthMinutes, earlyStair, stairEscape);
  if (depth <= 1) return undefined;
  const phase = persona !== null && depth < 6 && supplies(view).phase === 0
    ? ` Optional escape warning: this persona wants ${String(Math.max(1, Math.ceil(persona.sliders.escapes / 50)))} Phase Door scrolls, but carries none.` : "";
  if (gaps.length === 0) return `The character is prepared for dungeon level ${String(depth)} (${depthBand(depth)}).${phase}`;
  return `For dungeon level ${String(depth)} (${depthBand(depth)}) the character still lacks: ${gaps.map((gap) => gap.reason).join("; ")}.${phase}`;
}

/** Readiness and purchasing count the same usable supplies against the same targets. */
export function essentialNeeds(view: AgentView, persona: Persona | null = null): SupplyNeed[] {
  const stock = supplies(view);
  const wants = basketWants(persona);
  const lantern = view.equipment().some((item) => item !== null && /\bLantern\b/i.test(shownName(item) ?? ""));
  const opening = view.player().depth === 0 && Math.max(view.player().maxDepth + 1, 1) <= 5 && view.player().level <= 5;
  const kit = opening ? supplyNeeds(view, readPack(view), persona) : [];
  const attack = opening ? null : offensiveShortfall(view, persona);
  return [
    { kind: "healing", name: "Cure Light Wounds", have: stock.cures, want: kit.find((need) => need.kind === "healing")?.want ?? wants.healing, essential: true },
    { kind: "phase", name: "Phase Door", have: canRead(view) ? stock.phase + stock.escapes : 0, want: kit.find((need) => need.kind === "phase")?.want ?? escapeReserve(view, Math.max(1, view.player().depth), persona, wants.phase), essential: true },
    ...kit.filter((need) => need.kind === "oil" || need.kind === "ammo"),
    ...(attack === null ? [] : [attack]),
    { kind: "food", name: "Ration of Food", have: stock.food, want: wants.food, essential: true },
    ...(Math.max(view.player().depth + 1, view.player().maxDepth + 1) >= descentPolicy(persona).poisonDepth
      ? [{ kind: "poison" as const, name: "Neutralize Poison", have: stock.poison, want: descentPolicy(persona).reserve, essential: true }] : []),
    ...(!stock.lastingLight ? [{ kind: "light" as const, name: supplyName("light", view.player().level, lantern, null),
      have: stock.workingLight ? stock.fuel : -1, want: kit.find((need) => need.kind === "light")?.want ?? wants.light, essential: true }] : []),
  ];
}

/** Town preparation keeps the persona's reserve preference when the trip begins. */
export function missingEssentials(view: AgentView, persona: Persona | null = null): Requirement[] {
  return essentialNeeds(view, persona).filter((need) => need.have < need.want).map((need) => ({
    kind: need.kind === "oil" || need.kind === "ammo" ? "protection" : need.kind as Requirement["kind"],
    reason: need.kind === "healing" ? `${countWord(need.want)} healing potion${need.want === 1 ? "" : "s"}` :
      need.kind === "phase" ? `${countWord(need.want)} usable Phase Door${need.want === 1 ? "" : "s"}` :
      need.kind === "food" ? `${countWord(need.want)} food units` : need.kind === "oil" || need.kind === "ammo" ? `${String(need.want)} ${need.name} for ranged attacks` : need.kind === "poison" ? "a poison cure" : `working light and ${countWord(need.want)} fuel unit${need.want === 1 ? "" : "s"}`,
  }));
}

/** The default town basket asks for two of each essential; careless personas can leave with less. */
export function basketWants(persona: Persona | null): { readonly healing: number; readonly phase: number; readonly food: number; readonly light: number } {
  const policy = descentPolicy(persona);
  const count = Math.ceil(3 * (1 - policy.appetite));
  return { healing: count, phase: count, food: Math.max(count, policy.food), light: count };
}

function countWord(n: number): string {
  return ["no", "one", "two", "three", "four"][n] ?? String(n);
}

/**
 * The return starts above the lower stay-on-level floor, leaving supplies for the route.
 *
 * The first two levels tolerate spending individual potions or scrolls.
 * A persona that requires a reserve turns back before its next unsupported fight.
 */
export function supplyMargin(view: AgentView, persona: Persona | null = null): string | null {
  const player = view.player();
  if (player.depth === 0) return null;
  const stock = supplies(view);
  const policy = descentPolicy(persona);
  if (player.depth <= 10) {
    if (stock.food < policy.food || hungry(view)) return "food";
    if (player.depth >= policy.poisonDepth && stock.poison < policy.reserve) return "a poison cure";
    if (!tripLight(view, persona)) return "light and fuel";
    if (player.depth <= 2) return stock.cures < policy.reserve || stock.phase + stock.escapes < escapeReserve(view, player.depth, persona, policy.reserve) ? "healing and Phase Door" : null;
    if (stock.cures < policy.reserve) return "healing";
    return stock.phase + stock.escapes < policy.reserve ? "Phase Door" : null;
  }
  if (stock.food <= Math.round((player.depth === 1 ? 1 : 3) * policy.scale) || hungry(view)) return "food";
  if (!stock.lastingLight && (!stock.workingLight || stock.fuel <= policy.reserve)) return "light and fuel";
  if (player.depth <= 2) {
    const reserve = policy.reserve;
    return stock.cures < reserve || stock.phase + stock.escapes < reserve ? "healing and Phase Door" : null;
  }
  if (stock.cures < Math.round((player.depth >= 10 ? 3 : player.depth >= 6 ? 2 : 1) * policy.scale)) return "healing";
  if (player.depth >= 6 && stock.phase < policy.reserve) return "Phase Door";
  if (player.depth >= 10 && stock.escapes < Math.round(2 * policy.scale)) return "long escapes";
  return null;
}
