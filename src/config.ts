/**
 * Squire's saved settings: which model server to ask, spend caps, telemetry
 * consent, the persona library and roll-on after death.
 *
 * They live in `ctx.prefs`, which belongs to the player's install rather than
 * to one character, in the Neo Angband JSON envelope. The Mods screen's
 * switches stay the manifest rules; this holds what a switch cannot say, such
 * as a server address or a persona.
 *
 * `readConfig` never throws. A missing, damaged or older value comes back as
 * the defaults with whatever parts could be read.
 */

import { JEV, selfHosted, type Backend } from "./brain/backend.js";
import type { ConsentLevel } from "./telemetry/consent.js";
import { readExperience } from "./learning/experience.js";
import { DEFAULT_ENDPOINT } from "./telemetry/sender.js";
import { neutralPersona, normalize, type Persona } from "./persona/persona.js";
import type { Lineage } from "./learning/lineage.js";
import { readFeelings, readKillers } from "./learning/grudges.js";
import { readFlourishes } from "./learning/flourishes.js";
import { readFamilyFlourishes, readWays } from "./learning/family-ways.js";
import type { InheritedAim } from "./strategy/heirs.js";
import { readInstructions } from "./orders/read.js";
import { LAYA_STATE_TOKENS, STATE_TOKEN_CAP } from "./brain/context.js";
import { CHAOS_METHODS, type ChaosMethod } from "./brain/chaos.js";
import { GOAL_GATE_MODES, type GoalGateMode } from "./brain/regret.js";
import { CONFIDENCE_FLOOR } from "./brain/tactics.js";
import { DEFAULT_ERRAND_KEY, ERRAND_KEYS, type ErrandKey } from "./errands/keys.js";

export const CONFIG_FORMAT = "neo-angband/squire/prefs";
export const CONFIG_SCHEMA = 1;

export type BackendChoice = "jev" | "laya" | "custom" | "none";

/** What happens when a character Squire is playing dies. */
export type RollOn = "wait" | "random" | "like" | "constrained";

export const BIRTH_STATS = ["STR", "INT", "WIS", "DEX", "CON"] as const;
export type BirthStat = typeof BIRTH_STATS[number];

export interface BirthConstraints {
  readonly races: readonly string[];
  readonly classes: readonly string[];
  readonly minimums: Partial<Record<BirthStat, number>>;
  readonly options: Readonly<Record<string, boolean>>;
}

export interface SquireConfig {
  readonly backend: BackendChoice;
  /** The server address for Laya or another System One server. */
  readonly serverUrl: string;
  /** More addresses for the same server, tried in order when the first is busy or not answering. */
  readonly serverFallbacks: readonly string[];
  /** The model name to send, for servers that want one. Empty sends none, except to Laya, which then gets the trained Squire model. */
  readonly serverModel: string;
  /** Send Jev's decisions to a local Laya server for training rows. */
  readonly layaShadow: { readonly enabled: boolean; readonly url: string; readonly fallbacks: readonly string[] };
  /** The most tokens of context a server takes, for trimming the backstory. */
  readonly contextTokens: number;
  readonly caps: { readonly perSessionUsd: number; readonly perDayUsd: number };
  readonly telemetry: {
    readonly level: ConsentLevel;
    readonly backstoryConsent: boolean;
    readonly endpoint: string;
    /** The consent question has been answered once. */
    readonly asked: boolean;
  };
  readonly personas: readonly Persona[];
  /** Index into `personas` for new characters, or -1 to play without a persona. */
  readonly activePersona: number;
  readonly rollOn: RollOn;
  readonly birthConstraints: BirthConstraints;
  readonly knightsLessons: { readonly enabled: boolean; readonly ghost: boolean };
  /** The setup wizard has been finished once. */
  readonly setupDone: boolean;
  /** Today's spend on metered servers, so a day cap survives a reload. */
  readonly spend: { readonly day: string; readonly usd: number };
  /** How many orders and standing instructions the squire holds before it drops one. */
  readonly instructionsKept: number;
  /** Where to collect viewers' orders from chat, such as Squire Link's /v1/orders. Empty collects none. */
  readonly channelUrl: string;
  /** Family lines, by name, so an heir inherits across characters. */
  readonly lineages: Readonly<Record<string, Lineage>>;
  /** Set when a Squire character died and roll-on is starting its heir. */
  readonly pendingHeir: { readonly lineage: string; readonly parent: Persona; readonly name?: string } | null;
  /** How Law to Chaos draws a pick: smooth sampling, or the bounded d20 and d4 roll. Stored only; no panel control sets it. */
  readonly chaosMethod: ChaosMethod;
  /** How the goal gate treats a pick that risks more than a safer option of its class: off, shadow (price and log only), or acting. Stored only; no panel control sets it. */
  readonly goalGate: GoalGateMode;
  /** The key that opens the errand menu while Squire drives. One no game command uses in either keyset. */
  readonly errandKey: ErrandKey;
}

/** The Instructions kept setting: how many the squire holds, and the bounds the setup box allows. */
export const DEFAULT_INSTRUCTIONS_KEPT = 8;
export const MIN_INSTRUCTIONS_KEPT = 1;
export const MAX_INSTRUCTIONS_KEPT = 50;

export const LAYA_DEFAULT_URL = "http://localhost:8010/v1/systemone";

export function defaultConfig(): SquireConfig {
  return {
    backend: "jev",
    serverUrl: LAYA_DEFAULT_URL,
    serverFallbacks: [],
    serverModel: "",
    layaShadow: { enabled: false, url: LAYA_DEFAULT_URL, fallbacks: [] },
    contextTokens: 4096,
    caps: { perSessionUsd: 0, perDayUsd: 0 },
    telemetry: { level: "off", backstoryConsent: false, endpoint: DEFAULT_ENDPOINT, asked: false },
    /* A character the player makes plays as the active entry, so a new install starts it neutral. */
    personas: [neutralPersona("Squire")],
    activePersona: 0,
    rollOn: "wait",
    birthConstraints: { races: [], classes: [], minimums: {}, options: {} },
    knightsLessons: { enabled: true, ghost: false },
    setupDone: false,
    spend: { day: "", usd: 0 },
    instructionsKept: DEFAULT_INSTRUCTIONS_KEPT,
    channelUrl: "",
    lineages: {},
    pendingHeir: null,
    chaosMethod: "sampling",
    goalGate: "shadow",
    errandKey: DEFAULT_ERRAND_KEY,
  };
}

function lineagesOf(value: unknown): Record<string, Lineage> {
  const out: Record<string, Lineage> = {};
  const r = rec(value);
  if (r === null) return out;
  for (const [name, raw] of Object.entries(r).slice(0, 30)) {
    const l = rec(raw);
    if (l === null || typeof l["name"] !== "string" || typeof l["generation"] !== "number") continue;
    out[name] = {
      name: l["name"],
      generation: l["generation"],
      ancestors: readAncestors(l["ancestors"]),
      lore: Array.isArray(l["lore"]) ? (l["lore"] as Lineage["lore"]).slice(-60) : [],
      grudges: Array.isArray(l["grudges"]) ? (l["grudges"] as Lineage["grudges"]).slice(-30) : [],
      creeds: readInstructions(l["creeds"]).filter((i) => i.kind === "standing" && i.familyCreed),
      aims: readAims(l["aims"]),
      killers: readKillers(l["killers"]),
      feelings: readFeelings(l["feelings"]),
      ...(l["experience"] === undefined ? {} : { experience: readExperience(l["experience"]) }),
      ...readFlourishes(l),
      ...(typeof l["race"] === "string" ? { race: l["race"] } : {}),
      ...(typeof l["cls"] === "string" ? { cls: l["cls"] } : {}),
      ...(rec(l["died"]) === null ? {} : { died: readDeath(l["died"]) }),
      flourishRecord: readFamilyFlourishes(l["flourishRecord"]),
      flourishes: readWays(l["flourishes"]),
    };
  }
  return out;
}

function readDeath(value: unknown): NonNullable<Lineage["died"]> | null {
  const death = rec(value);
  if (death === null || typeof death["cause"] !== "string") return null;
  return { cause: death["cause"].slice(0, 160), depth: Math.round(numberIn(death["depth"], 0, 127, 0)), turn: Math.round(numberIn(death["turn"], 0, Number.MAX_SAFE_INTEGER, 0)) };
}

function readAncestors(value: unknown): Lineage["ancestors"] {
  if (!Array.isArray(value)) return [];
  return value.slice(-50).flatMap((raw): Lineage["ancestors"] => {
    const ancestor = rec(raw);
    if (ancestor === null || typeof ancestor["name"] !== "string") return [];
    return [{
      name: ancestor["name"].slice(0, 100), race: str(ancestor["race"], "unknown", 80), cls: str(ancestor["cls"], "unknown", 80),
      generation: Math.round(numberIn(ancestor["generation"], 1, Number.MAX_SAFE_INTEGER, 1)), died: readDeath(ancestor["died"]),
      ...(typeof ancestor["deepest"] === "number" ? { deepest: numberIn(ancestor["deepest"], 0, 127, 0) } : {}),
      ...(typeof ancestor["turns"] === "number" ? { turns: numberIn(ancestor["turns"], 0, Number.MAX_SAFE_INTEGER, 0) } : {}),
    }];
  });
}

function readAims(value: unknown): InheritedAim[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 2).flatMap((raw): InheritedAim[] => {
    const a = rec(raw);
    if (a === null) return [];
    if (a["kind"] === "weapon") return [{ kind: "weapon", depth: null }];
    return a["kind"] === "depth" && typeof a["depth"] === "number" && Number.isFinite(a["depth"]) ? [{ kind: "depth", depth: Math.max(1, Math.min(127, Math.round(a["depth"]))) }] : [];
  });
}

function rec(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function pickOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function numberIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function str(value: unknown, fallback: string, max = 500): string {
  return typeof value === "string" ? value.slice(0, max) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** Up to eight server addresses, in order, from a stored list. */
export function addresses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter((v) => v !== "" && v.length <= 300).slice(0, 8);
}

/** Split typed addresses on commas, spaces or new lines. */
export function parseAddresses(text: string): string[] {
  return addresses(text.split(/[\s,]+/));
}

function readBirthConstraints(value: unknown): BirthConstraints {
  const data = rec(value) ?? {};
  const names = (list: unknown): string[] => Array.isArray(list)
    ? [...new Set(list.filter((name): name is string => typeof name === "string" && name.trim() !== ""))]
    : [];
  const minimums: Partial<Record<BirthStat, number>> = {};
  const rawMinimums = rec(data["minimums"]) ?? {};
  for (const stat of BIRTH_STATS) {
    const minimum = rawMinimums[stat];
    if (typeof minimum === "number" && Number.isInteger(minimum) && minimum >= 10 && minimum <= 18) minimums[stat] = minimum;
  }
  const options = Object.fromEntries(Object.entries(rec(data["options"]) ?? {}).filter(
    (entry): entry is [string, boolean] => entry[0].startsWith("birth_") && typeof entry[1] === "boolean",
  ));
  return { races: names(data["races"]), classes: names(data["classes"]), minimums, options };
}

/** Read the stored value, or the defaults. */
export function readConfig(stored: unknown): SquireConfig {
  const base = defaultConfig();
  const envelope = rec(stored);
  if (envelope === null || envelope["format"] !== CONFIG_FORMAT) return base;
  const data = rec(envelope["data"]);
  if (data === null) return base;
  const caps = rec(data["caps"]) ?? {};
  const telemetry = rec(data["telemetry"]) ?? {};
  const knights = rec(data["knightsLessons"]) ?? {};
  const spend = rec(data["spend"]) ?? {};
  const layaShadow = rec(data["layaShadow"]) ?? {};
  const personas = Array.isArray(data["personas"]) ? data["personas"].slice(0, 50).map((p) => normalize(p)) : base.personas;
  return {
    backend: pickOf(data["backend"], ["jev", "laya", "custom", "none"], base.backend),
    serverUrl: str(data["serverUrl"], base.serverUrl),
    serverFallbacks: addresses(data["serverFallbacks"]),
    serverModel: str(data["serverModel"], base.serverModel, 100),
    layaShadow: { enabled: bool(layaShadow["enabled"], false), url: str(layaShadow["url"], LAYA_DEFAULT_URL), fallbacks: addresses(layaShadow["fallbacks"]) },
    contextTokens: numberIn(data["contextTokens"], 512, 200_000, base.contextTokens),
    caps: {
      perSessionUsd: numberIn(caps["perSessionUsd"], 0, 1000, 0),
      perDayUsd: numberIn(caps["perDayUsd"], 0, 1000, 0),
    },
    telemetry: {
      level: pickOf(telemetry["level"], ["off", "summary", "decisions", "full"], "off"),
      backstoryConsent: bool(telemetry["backstoryConsent"], false),
      endpoint: str(telemetry["endpoint"], base.telemetry.endpoint),
      asked: bool(telemetry["asked"], false),
    },
    personas: personas.length > 0 ? personas : base.personas,
    activePersona: Math.round(numberIn(data["activePersona"], -1, Math.max(0, personas.length - 1), 0)),
    rollOn: pickOf(data["rollOn"], ["wait", "random", "like", "constrained"], "wait"),
    birthConstraints: readBirthConstraints(data["birthConstraints"]),
    knightsLessons: { enabled: bool(knights["enabled"], true), ghost: bool(knights["ghost"], false) },
    setupDone: bool(data["setupDone"], false),
    spend: { day: str(spend["day"], "", 10), usd: numberIn(spend["usd"], 0, 1_000_000, 0) },
    instructionsKept: Math.round(numberIn(data["instructionsKept"], MIN_INSTRUCTIONS_KEPT, MAX_INSTRUCTIONS_KEPT, DEFAULT_INSTRUCTIONS_KEPT)),
    channelUrl: str(data["channelUrl"], "", 300).trim(),
    lineages: lineagesOf(data["lineages"]),
    pendingHeir: (() => {
      const heir = rec(data["pendingHeir"]);
      return heir !== null && typeof heir["lineage"] === "string" ? { lineage: heir["lineage"], parent: normalize(heir["parent"]), ...(typeof heir["name"] === "string" ? { name: heir["name"].slice(0, 100) } : {}) } : null;
    })(),
    chaosMethod: pickOf(data["chaosMethod"], CHAOS_METHODS, base.chaosMethod),
    goalGate: pickOf(data["goalGate"], GOAL_GATE_MODES, base.goalGate),
    errandKey: pickOf(data["errandKey"], ERRAND_KEYS, base.errandKey),
  };
}

/** The value to store. */
export function writeConfig(config: SquireConfig): unknown {
  return { format: CONFIG_FORMAT, schemaVersion: CONFIG_SCHEMA, data: config };
}

/** Laya serves Squire's trained adapter under this name. A Laya server that has no such adapter answers with its base model. */
export const LAYA_DEFAULT_MODEL = "laya:squire_goal";

/** The server a config names, or null for no model. */
export function backendFor(config: SquireConfig): Backend | null {
  switch (config.backend) {
    case "jev":
      return JEV;
    case "laya":
      return selfHosted("laya", "Laya", config.serverUrl, config.serverModel === "" ? LAYA_DEFAULT_MODEL : config.serverModel, config.serverFallbacks);
    case "custom":
      return selfHosted("custom", "your System One server", config.serverUrl, config.serverModel === "" ? undefined : config.serverModel, config.serverFallbacks);
    case "none":
      return null;
  }
}

/** How many backstory tokens one decision may carry on this server. */
export function backstoryBudget(config: SquireConfig): number {
  if (config.backend === "jev") return 2000;
  /* A small context has to hold the rules, the situation and every option too. */
  return Math.max(0, Math.floor(config.contextTokens * 0.15));
}

/** How many tokens one decision's state may carry on this backend. */
export function stateBudget(config: SquireConfig): number {
  return config.backend === "laya" ? LAYA_STATE_TOKENS : STATE_TOKEN_CAP;
}

/**
 * The confidence under which an option answer is not followed on its own.
 * Jev's confidence does not predict a right pick on the reviewed goal
 * decisions, so it has no floor; a trained Laya adapter's does, and its
 * answers under 0.7 are right far less often than those above. It follows the
 * backend the brain was started with, so it always matches the server answering.
 */
export function confidenceFloor(backend: Backend): number {
  switch (backend.kind) {
    case "jev":
      return 0;
    case "laya":
      return 0.7;
    default:
      return CONFIDENCE_FLOOR;
  }
}

/** The persona for a new character, or null. */
export function activePersona(config: SquireConfig): Persona | null {
  return config.activePersona < 0 ? null : (config.personas[config.activePersona] ?? null);
}
