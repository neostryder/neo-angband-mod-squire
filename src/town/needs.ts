/** Supplies for the next descent, counted only from names shown in the pack. */

import type { AgentView, ItemView } from "../host-adapter.js";
import { attackSpellsOutOfMana, carriedStacks, firesMissile, hungry, type Pack } from "../brain/pack.js";
import type { Persona } from "../persona/persona.js";
import { descentPolicy, lightBudget, supplies } from "../strategy/readiness.js";

export type SupplyKind = "healing" | "poison" | "phase" | "escape" | "recall" | "oil" | "food" | "light" | "ammo";

export interface SupplyNeed {
  readonly kind: SupplyKind;
  readonly want: number;
  readonly have: number;
  readonly essential?: boolean;
  /** The food emergency applies only while the character is hungry. */
  readonly hungry?: boolean;
  /** Which visible ware satisfies this need. */
  readonly name: string;
}

export function shownName(item: ItemView): string | null {
  const name = (item as { readonly name?: unknown }).name;
  return typeof name === "string" && name.length > 0 ? name : null;
}

export const POISON_CURE = /\bPotions? of (Neutralize Poison|Resist Poison|Cure Critical Wounds|\*?Healing\*?|Life)\b/i;

export function poisonCures(view: AgentView): number {
  return view.inventory().reduce((total, item) => total + (POISON_CURE.test(shownName(item) ?? "") ? item.number : 0), 0);
}

/** A stack may pluralize the visible item name. */
export function matchesSupplyName(shown: string, wanted: string): boolean {
  if (wanted === "Neutralize Poison") return POISON_CURE.test(shown);
  if (wanted === "Cure Light Wounds") return /\bPotions? of Cure (Light|Serious|Critical) Wounds\b/i.test(shown);
  if (wanted === "Flask of Oil") return /\bFlasks? of Oil\b/i.test(shown);
  if (wanted === "Ration of Food") return /\bRations? of Food\b/i.test(shown);
  if (wanted === "Wooden Torch") return /\bWooden (Torch|Torches)\b/i.test(shown);
  return shown.toLowerCase().includes(wanted.toLowerCase());
}

export function supplyName(kind: SupplyKind, level: number, lantern: boolean, launcher: string | null): string {
  switch (kind) {
    case "healing": return level >= 15 ? "Cure Serious Wounds" : "Cure Light Wounds";
    case "poison": return "Neutralize Poison";
    case "phase": return "Phase Door";
    case "escape": return "Teleportation";
    case "recall": return "Word of Recall";
    case "oil": return "Flask of Oil";
    case "food": return "Ration of Food";
    case "light": return lantern ? "Flask of Oil" : "Wooden Torch";
    case "ammo": return /\bSling\b/i.test(launcher ?? "") ? "Iron Shot" : /\bCrossbow\b/i.test(launcher ?? "") ? "Bolt" : "Arrow";
  }
}

function count(items: readonly ItemView[], needle: string): number {
  return items.reduce((sum, item) => {
    const name = shownName(item);
    const matches = /Cure (Light|Serious) Wounds/.test(needle) ? /\bPotions? of Cure (Light|Serious|Critical) Wounds\b/i.test(name ?? "") : name !== null && matchesSupplyName(name, needle);
    return sum + (matches ? item.number : 0);
  }, 0);
}

/** The deepest level reached, in levels, before a recall scroll is worth buying. */
export const RECALL_FROM_DEPTH = 5;

function scale(base: number, slider: number, minimum: number): number {
  return Math.max(minimum, Math.round(base * (0.5 + slider / 100)));
}

/** Targets change with level, equipped light and launcher, and persona habits. */
export function supplyNeeds(view: AgentView, pack: Pack, persona: Persona | null, darkLesson = false): SupplyNeed[] {
  const items = carriedStacks(view);
  const worn = view.equipment().map((item) => item === null ? null : shownName(item));
  const lantern = worn.some((name) => name !== null && /\bLantern\b/i.test(name));
  const launcher = worn.find((name) => name !== null && /\b(Sling|Short Bow|Long Bow|Light Crossbow|Heavy Crossbow)\b/i.test(name)) ?? null;
  const level = view.player().level;
  const destination = Math.max(view.player().depth + 1, view.player().maxDepth + 1);
  const consumables = persona?.sliders.consumables ?? 50;
  const escapes = persona?.sliders.escapes ?? 50;
  const healAt = persona?.sliders.healat ?? 50;
  const opening = view.player().depth === 0 && destination <= 5 && level <= 5;
  const offensiveScale = 0.5 + ((persona?.sliders.range ?? 50) + consumables) / 200;
  const caster = ["Mage", "Necromancer", "Priest", "Druid"].includes(view.player().cls);
  const make = (kind: SupplyKind, want: number, extra: Pick<SupplyNeed, "hungry" | "essential"> = {}): SupplyNeed => {
    const name = kind === "healing" && destination >= 10 ? "Cure Critical Wounds" : supplyName(kind, level, lantern, launcher);
    const have = kind === "ammo" && launcher !== null
      ? items.reduce((sum, item) => sum + (firesMissile(launcher, shownName(item) ?? "") ? item.number : 0), 0)
      : count(items, name);
    return { kind, want, have, name, ...extra };
  };
  const healingBase = view.player().cls === "Warrior" ? 6 : pack.healSpell.length > 0 ? 3 : 5;
  const healing = opening ? Math.max(1, Math.round(3 * (0.5 + (healAt + (persona?.sliders.selfpreservation ?? 55)) / 200))) :
    Math.max(2, scale(healingBase, consumables, 2) + Math.max(0, Math.round((healAt - 50) / 25)));
  const spareFuel = darkLesson && persona?.toggles.darkLessons === true;
  /* Lantern fuel shares the oil stack, so the spare must exceed its usual target. */
  const stock = supplies(view);
  const tripFuel = stock.workingLight && stock.lightTurns >= lightBudget(persona) ? 0 : 1;
  const lightTarget = Math.max(opening ? tripFuel : scale(2, consumables, 2), spareFuel && lantern && level < 20 ? 15 : 0) + (spareFuel ? 1 : 0);
  const offensiveOil = Math.max(1, Math.round((caster ? 8 : view.player().cls === "Ranger" && pack.launcher ? 4 : 6) * offensiveScale));
  /* Near the surface the stairs are close, and a recall scroll costs most of a
   * new character's gold, which healing potions need more. */
  const recall = destination >= RECALL_FROM_DEPTH ? scale(1, escapes, 1) : 0;
  return [
    make("healing", healing),
    make("phase", scale(opening ? 3 : 5, escapes, opening ? 1 : 2)),
    ...(destination >= descentPolicy(persona).poisonDepth ? [make("poison", descentPolicy(persona).reserve)] : []),
    ...(destination >= 10 ? [make("escape", destination > 25 ? 6 : 2)] : []),
    make("recall", recall),
    ...(opening || caster && pack.attackSpell.length === 0 && !attackSpellsOutOfMana(view) && pack.attackWand.length === 0 && pack.ammo.length === 0
      ? [make("oil", offensiveOil + (lantern ? lightTarget : 0), { essential: true })] : []),
    make("food", opening ? Math.max(1, descentPolicy(persona).food) : scale(5, consumables, 5), { hungry: hungry(view) }),
    ...(!view.player().objectFlags.includes("NO_FUEL") && !view.player().classFlags.includes("UNLIGHT") ? [make("light", lightTarget)] : []),
    ...(pack.launcher && launcher !== null ? [make("ammo", Math.max(1, Math.round((opening ? 20 : 40) * offensiveScale)), opening ? { essential: true } : {})] : []),
  ];
}

/** The cheapest price a shop asks for one of each supply, in gold, so a trip home is never made with too little to buy anything. */
export const PRICE_FLOOR: Readonly<Record<SupplyKind, number>> = { healing: 20, poison: 75, phase: 15, escape: 40, recall: 125, oil: 3, food: 3, light: 4, ammo: 1 };

/** A recall trip is useful only if a visible recall scroll can start it. */
export function lowOnSupplies(needs: readonly SupplyNeed[]): boolean {
  if ((needs.find((n) => n.kind === "recall")?.have ?? 0) < 1) return false;
  return (needs.find((n) => n.kind === "healing")?.have ?? 0) < 2 ||
    (needs.find((n) => n.kind === "phase")?.have ?? 0) < 1 ||
    needs.some((n) => n.kind === "food" && n.have === 0 && n.hungry === true);
}

/** A named scroll in inventory; unidentified scrolls are never guessed. */
export function recallItem(view: AgentView): ItemView | null {
  return view.inventory().find((item) => /\bScrolls? of Word of Recall\b/i.test(shownName(item) ?? "")) ?? null;
}
