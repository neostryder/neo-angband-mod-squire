import type { AgentView } from "@rpgm-tools/neo-angband-core";
import { describe, expect, it } from "vitest";
import { suppliedWorld, world } from "../harness.js";
import { candidateAims } from "./aims.js";
import { deepDescentDepth, deepDescentReady, unknownScrollReady, assessDescent, assessShallowTravel, basketWants, descentPolicy, descentGaps, descentWait, gapFacts, identifyPreparation, inventoryFacts, missingEssentials, missingPreparation, readinessThreshold, supplies, supplyMargin, shallowDiveReady, tripLight } from "./readiness.js";
import { archetype, defaultPersona } from "../persona/persona.js";
import { supplyNeeds } from "../town/needs.js";
import { readPack } from "../brain/pack.js";

const ROOM = ["#####", "#<@>#", "#####"];

it("records character progress and executable stock without counting unusable escape allowances", () => {
  const w = world({ map: ROOM, player: { cls: "Druid", level: 2, hp: 14, maxHp: 18, exp: 12, maxExp: 15, sp: 1, status: { blind: 5 } }, pack: ["6 Flasks of Oil", "3 Scrolls of Phase Door"], spells: [{ name: "Phase Door", sidx: 0, mana: 2 }] });
  expect(inventoryFacts(w.view, 4)).toMatchObject({ class: "Druid", clev: 2, hp: 14, maxHp: 18, xp: 12, maxXp: 15, kills: 4, offense: { oil: 6 }, actualEscapes: { scrolls: 0, spells: [] } });
  w.setPlayer({ sp: 4, status: { blind: 0 } });
  expect(inventoryFacts(w.view, 4).actualEscapes).toMatchObject({ scrolls: 3, spells: [{ casts: 2, fail: 20 }] });
});

describe("one shallow travel assessment", () => {
  const context = { route: 1, recover: false, fight: null, explore: true, resupply: null, committed: false, stairPermission: true, recalling: false, minutes: 5 };

  it("ranks the Jev DL3 escape debt and prices recovery by the deficit it can restore", () => {
    const w = world({ map: ROOM, player: { cls: "Warrior", depth: 3, level: 6, maxLevel: 6, hp: 56, maxHp: 58 },
      worn: ["a Wooden Torch (2261 turns)"], pack: ["2 Rations of Food", "a Potion of Cure Light Wounds"] });
    const choose = (route: number | null, explore: boolean, recover: boolean) =>
      assessShallowTravel(w.view, defaultPersona(), { ...context, route, explore, recover, minutes: 20 });
    const checked = choose(76, true, true);
    expect(checked.debt.escapes).toBe(1);
    expect(checked.candidates.find((row) => row.action === "descend")?.cost).toBeGreaterThan(0.4);
    expect(checked.candidates.find((row) => row.action === "explore")?.cost).toBe(-0.625);
    expect(checked.chosen).toBe("explore");
    expect(choose(76, false, false).chosen).toBe("descend");
    expect(choose(null, false, false).chosen).toBe("reassess");
  });

  it("prices the time spent training against the next unexplored ground", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 2, level: 2, maxLevel: 2, hp: 30, maxHp: 30 } });
    const persona = defaultPersona();
    const choose = (actions: number) => assessShallowTravel(w.view, persona, { ...context, fight: { loss: 0, actions } }).chosen;
    expect(choose(1)).toBe("fight");
    expect(choose(20)).toBe("explore");
    persona.sliders.patience = 100;
    expect(choose(20)).toBe("fight");
  });

  it.each([0, 30, 3000])("keeps the persona training minimum above impatience at minute %i", (minutes) => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, level: 1, maxLevel: 1 }, pack: ["6 Flasks of Oil"] });
    const result = assessShallowTravel(w.view, defaultPersona(), { ...context, minutes });
    expect(result.chosen).toBe("explore");
    expect(result.candidates.find((row) => row.action === "descend")?.cost).toBe(Infinity);
    expect(result.training).toEqual({ name: "training-minimum", level: 1, minimum: 2, met: false });
    w.setPlayer({ depth: 2, level: 3, maxLevel: 3 });
    expect(assessShallowTravel(w.view, defaultPersona(), context).training.minimum).toBe(3);
  });

  it("permits a trained character to use the same checked DL3 route according to persona", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 2, level: 3, maxLevel: 3, hp: 26, maxHp: 26 }, pack: ["6 Flasks of Oil"] });
    const careless = defaultPersona();
    Object.assign(careless.sliders, { ambition: 100, boldness: 100, impulsiveness: 100, selfpreservation: 0 });
    const results = [archetype("coward"), defaultPersona(), archetype("diver"), careless].map((persona) => assessShallowTravel(w.view, persona, context));
    expect(results.map((result) => result.training.minimum)).toEqual([4, 3, 3, 2]);
    expect(results.map((result) => result.chosen)).toEqual(["explore", "descend", "descend", "descend"]);
    expect(results[1]!.debt.level).toBeGreaterThan(results[2]!.debt.level);
    expect(results[2]!.debt.level).toBeGreaterThan(results[3]!.debt.level);
  });

  it.each(["Warrior", "Priest", "Druid", "Ranger"])("counts only carried executable ranged stock for %s offense", (cls) => {
    const w = suppliedWorld({ map: ROOM, player: { cls, depth: 1, sp: 0 }, pack: [], worn: ["a Short Bow", "a Wooden Torch (5000 turns)"], spells: [{ name: "Magic Missile", sidx: 0, mana: 1 }] });
    const debt = () => assessShallowTravel(w.view, defaultPersona(), context).debt.offense;
    expect(debt()).toBe(1);
    w.setPack(["a Flask of Oil"]);
    expect(debt()).toBe(0);
    w.setPack(["3 Bolts"]);
    expect(debt()).toBe(1);
    w.setPack(["3 Arrows"]);
    expect(debt()).toBe(0);
  });

  it("keeps novice preparation debt below the training cost wall", () => {
    const w = world({ map: ROOM, player: { cls: "Mage", depth: 4, level: 1, maxLevel: 1, hp: 12, maxHp: 12 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["2 Rations of Food"] });
    const result = assessShallowTravel(w.view, defaultPersona(), { ...context, minutes: 20 });
    expect(result.debt.offense).toBe(1);
    expect(result.debt.healing).toBeGreaterThan(0);
    expect(result.candidates.find((row) => row.action === "descend")?.removed).toBe("offensive-stock");
    expect(result.chosen).toBe("explore");
  });

  it("scales costs continuously across the former integer training boundary", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 4, level: 10, maxLevel: 10, hp: 12, maxHp: 12 } });
    const persona = defaultPersona();
    const cost = () => assessShallowTravel(w.view, persona, context).candidates.find((row) => row.action === "descend")!.cost;
    const first = cost();
    persona.sliders.boldness -= 0.01;
    expect(Math.abs(cost() - first)).toBeLessThan(0.01);
    expect(cost()).not.toBe(first);
  });

  it.each(["route", "light", "starving", "reversal", "recall"])("names the exact %s removal", (reason) => {
    const w = suppliedWorld({ map: ROOM });
    if (reason === "light") { Object.assign(w.view, { equipment: () => [] }); w.setPlayer({ light: 0 }); }
    if (reason === "starving") { w.setPack([]); w.setPlayer({ status: { food: 100 } }); }
    const result = assessShallowTravel(w.view, defaultPersona(), { ...context, route: reason === "route" ? null : 1, stairPermission: reason !== "reversal", recalling: reason === "recall" });
    expect(result.candidates.find((row) => row.action === "descend")?.removed).toBe({ route: "no-checked-down-route", light: "no-light", starving: "starving", reversal: "stair-reversal", recall: "recall-pending" }[reason]);
  });
});

describe("depth and poison survival contracts", () => {
  it.each([["Warrior", 1, 1, 17], ["Mage", 6, 5, 49]] as const)("retains the %s training debt from DL%i at level %i after an overdue schedule", (cls, depth, level, hp) => {
    const persona = defaultPersona();
    const w = suppliedWorld({ map: ROOM, player: { cls, depth, level, maxLevel: level, hp, maxHp: hp }, pack: ["3 Flasks of Oil"] });
    const result = assessDescent(w.view, depth + 1, persona, { minutes: 60, turns: 36000, overdue: true, sources: {} });
    expect(result.soft.map((gap) => gap.kind)).toContain("level");
    expect(result.override).toBe(false);
    expect(shallowDiveReady(w.view, depth + 1, persona)).toBe(false);
  });

  it("assesses the requested destination rather than the next level beside the player", () => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Mage", depth: 1, level: 5, maxLevel: 5, hp: 100, maxHp: 100 }, pack: ["3 Flasks of Oil"] });
    const result = assessDescent(w.view, 7, defaultPersona(), { minutes: 60, turns: 0, overdue: true, sources: {} });
    expect(result.soft.map((gap) => gap.kind)).toContain("level");
  });

  it("requires a real poison cure at the persona's preparation depth", () => {
    const persona = defaultPersona();
    const depth = descentPolicy(persona).poisonDepth;
    const w = world({ map: ROOM, player: { cls: "Warrior", depth: depth - 1, level: 20, maxLevel: 20, hp: 100, maxHp: 100 },
      pack: ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "5 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    expect(missingPreparation(w.view, depth, persona).map((gap) => gap.kind)).toEqual(["poison"]);
    w.setPack([...w.view.inventory().map((item) => item.label), "a Potion of Neutralize Poison"]);
    expect(missingPreparation(w.view, depth, persona)).toEqual([]);
    expect(descentPolicy(archetype("coward")).poisonDepth).toBeLessThan(descentPolicy(archetype("diver")).poisonDepth);
  });
});

describe("round 13 preparation evidence", () => {
  it.each(["a Wooden Torch (5000 turns)", "a Lantern (7500 turns)"])("accepts current fuel in %s without spare fuel on DL1 to DL4", (light) => {
    for (let depth = 1; depth <= 4; depth++) {
      const w = world({ map: ROOM, player: { depth }, worn: [light] });
      expect(tripLight(w.view)).toBe(true);
      expect(supplyMargin(w.view)).not.toBe("light and fuel");
    }
  });

  it("keeps a timid persona's fuel margin larger and accepts innate light", () => {
    const w = world({ map: ROOM, worn: ["a Wooden Torch (600 turns)"] });
    expect(tripLight(w.view, archetype("coward"))).toBe(false);
    expect(tripLight(w.view, archetype("berserker"))).toBe(true);
    w.setPlayer({ classFlags: ["UNLIGHT"] });
    expect(tripLight(w.view, archetype("coward"))).toBe(true);
    const innate = world({ map: ROOM, player: { light: 2, objectFlags: ["LIGHT_2"] }, worn: [] });
    expect(tripLight(innate.view, archetype("coward"))).toBe(true);
  });

  it.each([archetype("coward"), defaultPersona(), archetype("diver"), archetype("berserker")])("retains survival preparation after any deadline for $name", (persona) => {
    const w = world({ map: ROOM, player: { depth: 1, level: 1, maxLevel: 1, hp: 12, maxHp: 12 },
      pack: ["2 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const result = assessDescent(w.view, 2, persona, { minutes: 60, turns: 36000, overdue: true, sources: {} });
    expect([...result.hard, ...result.soft].map((gap) => gap.kind)).toEqual(expect.arrayContaining(["healing", "phase"]));
    expect(result.override).toBe(false);
    expect(result.requirements.filter((row) => row.name === "healing" || row.name === "escapes").every((row) => "effective" in row && typeof row.effective === "number" && row.effective >= 1)).toBe(true);
  });

  it("softens surplus reserves only after health, experience and usable supplies support the trip", () => {
    const w = world({ map: ROOM, player: { depth: 1, level: 10, maxLevel: 10, hp: 100, maxHp: 100 }, worn: ["a Wooden Torch (5000 turns)"],
      pack: ["4 Rations of Food", "5 Flasks of Oil", "a Potion of Cure Light Wounds", "a Scroll of Phase Door"] });
    const assess = (persona = archetype("coward"), minutes = 0) => assessDescent(w.view, 2, persona, { minutes, turns: 0, overdue: false, sources: {} });
    expect(assess().soft.map((gap) => gap.kind)).toContain("healing");
    expect(assess(archetype("diver")).soft).toEqual([]);
    expect(assess(archetype("coward"), 20).soft).toEqual([]);
    w.setPlayer({ hp: 10 });
    expect(assess(archetype("coward"), 20).soft.map((gap) => gap.kind)).toContain("healing");
  });
});

describe("arrival supply consistency", () => {
  it.each(["Warrior", "Blackguard", "Rogue", "Priest", "Druid", "Paladin", "Ranger", "Mage", "Necromancer"])("lets a prepared %s stay on DL6 and DL10", (cls) => {
    for (const depth of [6, 10]) {
      const w = suppliedWorld({ map: ROOM, player: { cls, depth: depth - 1, level: 30, maxLevel: 30, hp: 100, maxHp: 100, light: 2, objectFlags: ["SEE_INVIS"] }, pack: ["3 Potions of Cure Critical Wounds", "2 Scrolls of Teleportation", "a Scroll of Word of Recall"] });
      expect(missingPreparation(w.view, depth)).toEqual([]);
      w.setPlayer({ depth });
      expect(supplyMargin(w.view)).toBeNull();
      w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)", "3 Potions of Cure Critical Wounds", "3 Scrolls of Phase Door", "a Scroll of Teleportation"]);
      expect(supplyMargin(w.view)).toBeNull();
    }
  });

  it.each(["Warrior", "Necromancer"])("keeps a shallow %s above the DL5 return floors", (cls) => {
    const w = world({ map: ROOM, player: { cls, classFlags: cls === "Necromancer" ? ["UNLIGHT"] : [], depth: 4, level: 5, maxLevel: 5, hp: 40, maxHp: 40 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Flasks of Oil", "4 Rations of Food", "2 Wooden Torches (5000 turns)", "2 Potions of Cure Light Wounds", "a Scroll of Phase Door", "a Potion of Neutralize Poison"] });
    expect(missingPreparation(w.view, 5, null, 0, true)).toEqual([]);
    w.setPlayer({ depth: 5 });
    expect(supplyMargin(w.view)).toBeNull();
    w.setPlayer({ depth: 4 });
    w.setPack(["5 Flasks of Oil", "4 Rations of Food", "2 Wooden Torches (5000 turns)", "2 Potions of Cure Light Wounds"]);
    expect(shallowDiveReady(w.view)).toBe(false);
    w.setPack(["5 Flasks of Oil", "3 Rations of Food", "2 Wooden Torches (5000 turns)", "2 Potions of Cure Light Wounds"]);
    expect(missingPreparation(w.view, 5, null, 0, true).length).toBeGreaterThan(0);
    w.setPack(["5 Flasks of Oil", "4 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    expect(missingPreparation(w.view, 5, null, 0, true).length).toBeGreaterThan(0);
  });
});

describe("descent pace", () => {
  it.each([
    [2, 10, 10, 2, 2], [3, 16, 15, 2, 3], [4, 22, 20, 3, 4],
    [5, 28, 25, 4, 5], [6, 34, 30, 5, 6], [7, 40, 35, 6, 7],
    [8, 46, 40, 6, 8], [9, 52, 45, 7, 9], [10, 58, 50, 8, 10],
  ])("applies growing kit-based HP and level floors for DL%i", (depth, warriorHp, mageHp, warriorLevel, mageLevel) => {
    const persona = defaultPersona();
    for (const [cls, hp, normal] of [["Warrior", warriorHp, warriorLevel], ["Mage", mageHp, mageLevel]] as const) {
      const w = suppliedWorld({ map: ROOM, player: { cls, depth: depth - 1, level: normal, maxLevel: normal, hp, maxHp: hp, light: 2, objectFlags: ["SEE_INVIS"] }, pack: ["5 Flasks of Oil", "a Scroll of Word of Recall", "3 Potions of Cure Critical Wounds", "2 Scrolls of Teleportation"] });
      const wait = descentWait(persona);
      expect(missingPreparation(w.view, depth, persona, wait)).toEqual([]);
      const before = missingPreparation(w.view, depth, persona, wait - 0.01).filter((gap) => gap.kind === "level");
      expect(before.map((gap) => gap.reason)).toEqual([]);
      w.setPlayer({ hp: hp - 1, maxHp: hp - 1 });
      expect(descentGaps(w.view, depth, persona, wait).hard.some((gap) => gap.kind === "hp")).toBe(true);
      w.setPlayer({ hp, maxHp: hp, maxLevel: normal - 1 });
      expect(descentGaps(w.view, depth, persona, wait).hard.map((gap) => gap.kind)).toContain("level");
    }
  });

  it("uses ambition to shorten the wait without changing the HP floor", () => {
    expect(descentWait(archetype("diver"))).toBeLessThan(descentWait(archetype("coward")));
    expect(descentWait(defaultPersona())).toBeCloseTo(1);
  });

  it.each(["poison", "cut", "escapes", "ranged"])("retains %s preparation when a shallow caster waits", (gap) => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Mage", depth: 1, level: 1, maxLevel: 1, hp: 13, maxHp: 13 }, pack: ["5 Flasks of Oil"] });
    if (gap === "poison") w.setPlayer({ status: { poisoned: 1 } });
    if (gap === "cut") w.setPlayer({ status: { cut: 1 } });
    if (gap === "escapes") w.setPack(["5 Flasks of Oil", "3 Potions of Cure Light Wounds", "5 Rations of Food"]);
    if (gap === "ranged") w.setPack(["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "5 Rations of Food"]);
    expect(missingPreparation(w.view, 2, null, 30).length).toBeGreaterThan(0);
  });

  it("requires level 2 despite oil, cures and escapes on DL1", () => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", depth: 1, level: 1, maxLevel: 1, hp: 13, maxHp: 13 }, pack: ["5 Flasks of Oil"] });
    expect(missingPreparation(w.view, 2).map((gap) => gap.kind)).toContain("level");
    w.setPlayer({ level: 2, maxLevel: 2 });
    expect(missingPreparation(w.view, 2)).toEqual([]);
  });
});

describe("prepared depths", () => {
  it("lowers the early readiness bar during an XP drought and retains a survival minimum", () => {
    const bold = archetype("berserker");
    const cautious = archetype("coward");
    expect(readinessThreshold(null, 2, 500)).toBeLessThan(readinessThreshold(null, 2));
    expect(readinessThreshold(bold, 2, 100000)).toBeGreaterThanOrEqual(0.2);
    expect(readinessThreshold(cautious, 2, 100000)).toBeGreaterThan(readinessThreshold(bold, 2, 100000));
    expect(readinessThreshold(null, 5, 100000)).toBe(readinessThreshold(null, 5));
  });

  it("scales depth 3 class floors with drive and admits a healthy level 4 Rogue", () => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Rogue", depth: 2, level: 4, maxLevel: 4, hp: 65, maxHp: 65 } });
    expect(missingPreparation(w.view, 3)).toEqual([]);
    expect(missingPreparation(w.view, 3, archetype("berserker"))).toEqual([]);
    expect(missingPreparation(w.view, 3, archetype("coward")).some((gap) => gap.kind === "level")).toBe(true);
  });

  it.each([2, 3])("keeps a level floor for the level 1 Warrior at depth %i", (depth) => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", level: 1, maxLevel: 1, hp: 20, maxHp: 20 } });
    expect(missingPreparation(w.view, depth).map((need) => need.kind)).toEqual(["level"]);
  });

  it("opens depth 2 at the survival floor, maximum level 3, light and five food units", () => {
    const w = suppliedWorld({ map: ROOM, player: { level: 3, maxLevel: 3, hp: 30, maxHp: 30, light: 1 } });
    expect(missingPreparation(w.view, 2)).toEqual([]);
    w.setPack(["a Ration of Food"]);
    expect(missingPreparation(w.view, 2).map((need) => need.kind)).toContain("food");
  });

  it.each([
    ["Warrior", 10], ["Blackguard", 10], ["Rogue", 10], ["Priest", 10],
    ["Druid", 10], ["Paladin", 10], ["Ranger", 10], ["Mage", 10], ["Necromancer", 10],
  ] as const)("opens depth 2 for %s at its attainable early HP floor", (cls, maxHp) => {
    const w = suppliedWorld({ map: ROOM, player: { cls, level: 3, maxLevel: 3, hp: maxHp, maxHp }, pack: ["5 Flasks of Oil"] });
    expect(missingPreparation(w.view, 2)).toEqual([]);
    w.setPlayer({ maxHp: maxHp - 1 });
    expect(missingPreparation(w.view, 2).map((gap) => gap.kind)).toEqual(["hp"]);
  });

  it("scales the early HP floor with persona drive while keeping food and light mandatory", () => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Mage", level: 3, maxLevel: 3, hp: 20, maxHp: 20 }, pack: ["5 Flasks of Oil"] });
    expect(missingPreparation(w.view, 2, archetype("berserker"))).toEqual([]);
    expect(missingPreparation(w.view, 2, archetype("coward")).map((gap) => gap.kind)).toEqual(["hp"]);
    w.setPack([]);
    expect(descentGaps(w.view, 2, archetype("berserker")).hard.map((gap) => gap.kind)).toContain("food");
  });

  it.each([
    ["Warrior", 16, 2], ["Blackguard", 16, 2], ["Rogue", 15, 2],
    ["Priest", 15, 2], ["Druid", 15, 2], ["Paladin", 16, 2],
    ["Ranger", 16, 2], ["Mage", 15, 3], ["Necromancer", 15, 3],
  ] as const)("uses the depth 3 class floor for %s", (cls, maxHp, maxLevel) => {
    const w = suppliedWorld({ map: ROOM, player: { cls, level: 1, maxLevel, maxHp, hp: maxHp }, pack: ["5 Flasks of Oil"] });
    expect(missingPreparation(w.view, 3)).toEqual([]);
    w.setPlayer({ maxHp: maxHp - 1 });
    expect(missingPreparation(w.view, 3).map((need) => need.kind)).toContain("hp");
    w.setPlayer({ maxHp, maxLevel: maxLevel - 1 });
    expect(missingPreparation(w.view, 3).map((need) => need.kind)).toContain("level");
  });

  it.each([
    ["Warrior", 28, 4], ["Blackguard", 28, 4], ["Rogue", 25, 4],
    ["Priest", 25, 4], ["Druid", 25, 4], ["Paladin", 28, 4],
    ["Ranger", 28, 4], ["Mage", 25, 5], ["Necromancer", 25, 5],
  ] as const)("uses the dungeon depth 5 class floor for %s", (cls, maxHp, maxLevel) => {
    const w = suppliedWorld({ map: ROOM, player: { cls, depth: 4, maxLevel, maxHp, hp: maxHp }, pack: ["a Scroll of Word of Recall", "5 Flasks of Oil"] });
    expect(missingPreparation(w.view, 5)).toEqual([]);
    w.setPlayer({ maxHp: maxHp - 1 });
    expect(missingPreparation(w.view, 5).map((need) => need.kind)).toContain("hp");
    w.setPlayer({ maxHp, maxLevel: maxLevel - 1 });
    expect(missingPreparation(w.view, 5).map((need) => need.kind)).toContain("level");
  });

  it("uses usable cures and escapes through DL10 without demanding deep equipment", () => {
    const w = suppliedWorld({ map: ROOM, player: { level: 8, maxLevel: 8, depth: 9, hp: 60, maxHp: 60 }, pack: ["5 Flasks of Oil"] });
    expect(missingPreparation(w.view, 10)).toEqual([]);
    w.setPack(["5 Flasks of Oil", "5 Rations of Food", "3 Potions of Cure Light Wounds"]);
    expect(missingPreparation(w.view, 10).map((gap) => gap.kind)).toContain("phase");
  });

  it("never treats mapping or detection of objects as invisible detection at deeper destinations", () => {
    const w = suppliedWorld({ map: ROOM, player: { maxLevel: 20 }, pack: ["a Scroll of Magic Mapping", "a Rod of Treasure Location"] });
    expect(missingPreparation(w.view, 11).map((need) => need.kind)).toContain("protection");
  });

  it("requires Free Action at depth 20 and refuses unknown later protections", () => {
    const w = suppliedWorld({ map: ROOM, player: { maxLevel: 30, objectFlags: ["SEE_INVIS"] }, pack: ["a Scroll of Word of Recall", "2 Scrolls of Teleportation"] });
    expect(missingPreparation(w.view, 20).map((need) => need.reason)).toContain("Free Action");
    w.setPlayer({ objectFlags: ["SEE_INVIS", "FREE_ACT"] });
    expect(missingPreparation(w.view, 20)).toEqual([]);
    expect(missingPreparation(w.view, 21).map((need) => need.reason)).toContain("fire resistance and two other basic resistances");
  });

  it("offers identification for unknown worn runes without crediting hidden protection", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 19, maxLevel: 30, objectFlags: ["SEE_INVIS"] }, worn: ["a Ring {??}"], pack: ["a Scroll of Identify Rune"] });
    const persona = defaultPersona();
    persona.sliders.curiosity = 100;
    persona.sliders.paranoia = 100;
    expect(missingPreparation(w.view, 20, persona).map((need) => need.reason)).toContain("Free Action");
    expect(identifyPreparation(w.view, persona)).toMatchObject({ target: { handle: 100 }, source: { code: "read", handle: 1 } });
    persona.sliders.curiosity = 0;
    persona.sliders.paranoia = 0;
    expect(identifyPreparation(w.view, persona)).toBeNull();
    persona.sliders.paranoia = 100;
    expect(identifyPreparation(w.view, persona)).not.toBeNull();
    w.setPlayer({ status: { blind: 1 } });
    expect(identifyPreparation(w.view, persona)).toBeNull();
    w.setPlayer({ depth: 1, status: { blind: 0 }, objectFlags: ["SEE_INVIS", "FREE_ACT"] });
    expect(missingPreparation(w.view, 2, persona).filter((need) => need.kind === "protection")).toEqual([]);
    expect(identifyPreparation(w.view, persona)).toBeNull();
  });

  it("uses only an affordable learned identification spell when no scroll is carried", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 19, maxLevel: 30, sp: 5, maxSp: 5 }, worn: ["a Ring {??}"], spells: [{ name: "Identify Rune", sidx: 2, mana: 2 }] });
    const persona = defaultPersona();
    persona.sliders.curiosity = 100;
    persona.sliders.paranoia = 100;
    expect(identifyPreparation(w.view, persona)).toMatchObject({ target: { handle: 100 }, source: { code: "cast", sidx: 2 } });
    w.setPlayer({ sp: 1 });
    expect(identifyPreparation(w.view, persona)).toBeNull();
  });

  it("reads a list of inspected elemental resistances and keeps missing inspection conservative", () => {
    const w = suppliedWorld({ map: ROOM, player: { maxLevel: 30, objectFlags: ["SEE_INVIS", "FREE_ACT"] }, pack: ["a Scroll of Word of Recall", "2 Scrolls of Teleportation"], inspect: () => "Provides resistance to acid, lightning, fire and cold." });
    expect(missingPreparation(w.view, 21)).toEqual([]);
    const missing: AgentView = { ...w.view };
    delete missing.inspectItem;
    expect(missingPreparation(missing, 21).map((need) => need.reason)).toContain("fire resistance and two other basic resistances");
  });

  it("makes the missing HP and supplies an acquisition aim", () => {
    const w = world({ map: ROOM, player: { level: 1, maxLevel: 1, maxHp: 18 } });
    const aim = candidateAims(w.view).find((entry) => entry.kind === "preparation");
    expect(aim?.detail).toContain("maximum character level 3");
    expect(aim?.detail).toContain("2 food units");
  });

  const deepPack = ["a Scroll of Word of Recall", "6 Scrolls of Teleportation", "2 Potions of Healing"];
  const deepPlayer = { cls: "Warrior", depth: 44, maxLevel: 50, maxHp: 500, light: 2, speed: 130, stats: [18, 18, 18, 18, 18, 18], objectFlags: ["SEE_INVIS", "FREE_ACT", "TELEPATHY"] };
  const basicResists = "Provides resistance to acid, lightning, fire, cold and poison. Provides protection from confusion.";
  const deepResists = "Provides resistance to acid, lightning, fire, cold, poison, chaos and disenchantment. Provides protection from blindness and confusion.";

  it.each([45, 47, 98])("allows a prepared character to descend to depth %i", (depth) => {
    const w = suppliedWorld({ map: ROOM, player: deepPlayer, pack: deepPack, inspect: () => deepResists });
    expect(missingPreparation(w.view, depth)).toEqual([]);
  });

  it("starts the HP, speed and large-healing floor after depth 45", () => {
    const w = suppliedWorld({ map: ROOM, player: { ...deepPlayer, maxHp: 499, speed: 114 }, pack: deepPack.slice(0, 2), inspect: () => basicResists });
    expect(missingPreparation(w.view, 45)).toEqual([]);
    expect(missingPreparation(w.view, 47).map((need) => need.reason)).toEqual(["500 maximum hit points", "+5 speed", "large healing"]);
    w.setPlayer({ maxHp: 500, speed: 115 });
    w.setPack([...deepPack, "5 Rations of Food", "a Scroll of Phase Door"]);
    expect(missingPreparation(w.view, 47)).toEqual([]);
  });

  it("counts race and class protection from blindness and confusion beside worn items", () => {
    const resists = "Provides resistance to acid, lightning, fire, cold, poison, chaos and disenchantment.";
    const w = suppliedWorld({ map: ROOM, player: deepPlayer, pack: deepPack, inspect: () => resists });
    expect(missingPreparation(w.view, 60).map((need) => need.reason)).toEqual(["poison and confusion resistance", "blindness resistance"]);
    w.setPlayer({ objectFlags: [...deepPlayer.objectFlags, "PROT_BLIND", "PROT_CONF"] });
    expect(missingPreparation(w.view, 60)).toEqual([]);
  });

  it("requires known deep protections, telepathy, healing and speed at depth 98", () => {
    const w = suppliedWorld({ map: ROOM, player: { ...deepPlayer, speed: 129, objectFlags: ["SEE_INVIS", "FREE_ACT"] }, pack: [...deepPack.slice(0, 2), "a Potion of Healing"], inspect: () => basicResists });
    expect(missingPreparation(w.view, 98).map((need) => need.reason)).toEqual(expect.arrayContaining(["blindness resistance", "chaos and disenchantment resistance", "telepathy", "+20 speed", "two Healing potions or one *Healing* or Life potion"]));
    const unknown: AgentView = { ...w.view };
    delete unknown.inspectItem;
    expect(missingPreparation(unknown, 98).map((need) => need.reason)).toContain("chaos and disenchantment resistance");
  });

  it("requires inspection to report blindness and confusion protection", () => {
    const w = suppliedWorld({ map: ROOM, player: deepPlayer, pack: deepPack, inspect: () => "Provides resistance to acid, lightning, fire, cold, poison, chaos and disenchantment." });
    expect(missingPreparation(w.view, 98).map((need) => need.reason)).toEqual(["poison and confusion resistance", "blindness resistance"]);
  });

  it.each([[55, 115], [56, 115], [59, 115], [60, 120], [80, 120], [81, 130]] as const)("uses attainable cumulative preparation at depth %i", (depth, speed) => {
    const w = suppliedWorld({ map: ROOM, player: { ...deepPlayer, speed }, pack: [...deepPack.slice(0, 2), "a Potion of *Healing*"], inspect: () => deepResists });
    expect(missingPreparation(w.view, depth)).toEqual([]);
    w.setPlayer({ speed: speed - 1 });
    expect(missingPreparation(w.view, depth).map((need) => need.reason)).toContain(`+${String(speed - 110)} speed`);
  });

  it("requires a reachable final-depth stockpile and mana only for large mana pools", () => {
    const w = suppliedWorld({ map: ROOM, player: deepPlayer, pack: deepPack, inspect: () => deepResists });
    expect(missingPreparation(w.view, 100).map((need) => need.reason)).toEqual(["5 Healing potions", "15 *Healing* or Life potions", "10 Speed potions"]);
    w.setPack(["5 Rations of Food", "a Scroll of Phase Door", ...deepPack.slice(0, 2), "5 Potions of Healing", "15 Potions of *Healing*", "10 Potions of Speed"]);
    expect(missingPreparation(w.view, 100)).toEqual([]);
    w.setPlayer({ maxSp: 101 });
    expect(missingPreparation(w.view, 100).map((need) => need.reason)).toEqual(["15 Restore Mana potions"]);
    w.setPack([...w.view.inventory().map((item) => item.label), "15 Potions of Restore Mana"]);
    expect(missingPreparation(w.view, 100)).toEqual([]);
  });
});

describe("supply evidence and margins", () => {
  it("counts all cure grades and ignores unidentified items and exhausted torches", () => {
    const w = world({ map: ROOM, pack: ["a Potion of Cure Light Wounds", "a Potion of Cure Serious Wounds", "a Light Blue Potion", "2 Wooden Torches (0 turns)"] });
    expect(supplies(w.view)).toMatchObject({ cures: 2, fuel: 0 });
    expect(missingEssentials(w.view).map((need) => need.kind)).not.toContain("healing");
  });

  it("uses equipped light and real fuel when town reports radius zero", () => {
    const w = world({ map: ROOM, player: { depth: 0, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["2 Wooden Torches (5000 turns)", "a Flask of Oil"] });
    expect(supplies(w.view)).toMatchObject({ workingLight: true, fuel: 2 });
    expect(missingEssentials(w.view).map((need) => need.kind)).not.toContain("light");
    expect(supplyMargin(w.view)).toBeNull();
  });

  it("counts only the fuel the wielded light can use", () => {
    const torch = world({ map: ROOM, player: { depth: 0, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["2 Flasks of Oil"] });
    expect(supplies(torch.view).fuel).toBe(0);
    expect(missingEssentials(torch.view).map((need) => need.kind)).not.toContain("light");
    const lantern = world({ map: ROOM, player: { depth: 0, light: 0 }, worn: ["a Lantern (7500 turns)"], pack: ["2 Flasks of Oil", "a Wooden Torch (5000 turns)"] });
    expect(supplies(lantern.view)).toMatchObject({ workingLight: true, fuel: 2 });
  });

  it("does not count a burnt-out torch as working light", () => {
    const w = world({ map: ROOM, player: { depth: 0, light: 0 }, worn: ["a Wooden Torch (0 turns)"], pack: ["2 Wooden Torches (5000 turns)"] });
    expect(supplies(w.view).workingLight).toBe(false);
    expect(missingEssentials(w.view).map((need) => need.kind)).toContain("light");
  });

  it("accepts a permanent equipped light without fuel", () => {
    const w = world({ map: ROOM, player: { depth: 0, light: 0 }, worn: ["the Phial"] });
    expect(supplies(w.view)).toMatchObject({ workingLight: true, lastingLight: true, fuel: 0 });
    expect(missingEssentials(w.view).map((need) => need.kind)).not.toContain("light");
  });

  it("counts known staff charges but never guesses the charges of an unnamed or uncharged staff", () => {
    const w = world({ map: ROOM, pack: ["a Staff of Teleportation (2 charges)", "a Staff of Teleportation", "a Staff of Teleportation (0 charges)"] });
    expect(supplies(w.view).escapes).toBe(2);
  });

  it("counts reliable short escape spells separately from long escapes", () => {
    const w = world({ map: ROOM, player: { sp: 10, maxSp: 10 }, spells: [{ name: "Phase Door", sidx: 0, mana: 2, fail: 10 }, { name: "Teleport Self", sidx: 1, mana: 5, fail: 30 }] });
    expect(supplies(w.view)).toMatchObject({ phase: 2, escapes: 0 });
    w.setPlayer({ sp: 0 });
    expect(supplies(w.view).phase).toBe(0);
  });

  it("never sends a character home from level 1 with the basket the town just filled, whatever the persona", () => {
    for (const persona of [archetype("berserker"), null, archetype("tourist")]) {
      const w = world({ map: ROOM, player: { depth: 0, light: 1 }, worn: ["a Wooden Torch (5000 turns)"] });
      const kit = supplyNeeds(w.view, readPack(w.view), persona);
      const want = { ...basketWants(persona), healing: kit.find((need) => need.kind === "healing")!.want, phase: kit.find((need) => need.kind === "phase")!.want };
      w.setPack([`${String(want.healing)} Potions of Cure Light Wounds`, `${String(want.phase)} Scrolls of Phase Door`, `${String(want.food)} Rations of Food`, `${String(want.light)} Wooden Torches (5000 turns)`, `${String(kit.find((need) => need.kind === "oil")!.want)} Flasks of Oil`]);
      expect(missingEssentials(w.view, persona)).toEqual([]);
      w.setPlayer({ depth: 1 });
      expect(supplyMargin(w.view, persona)).toBeNull();
    }
  });

  it("keeps one cure, escape and spare fuel, and returns when food falls below the persona floor", () => {
    const stock = ["2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "2 Rations of Food", "2 Wooden Torches (5000 turns)"];
    const w = world({ map: ROOM, player: { depth: 1 }, worn: ["a Wooden Torch (5000 turns)"], pack: stock });
    expect(supplyMargin(w.view)).toBeNull();
    for (let index = 0; index < stock.length; index += 1) {
      w.setPack(stock.map((name, at) => at === index ? name.replace(/^2 /, "1 ") : name));
      if (index === 2) expect(supplyMargin(w.view)).not.toBeNull();
      else expect(supplyMargin(w.view)).toBeNull();
    }
  });

  /* The soak's Ranger read one Phase Door on level 1 at full health and was
   * sent home by Recall, then waited for it 21 times in a row. */
  it("returns the shallow Ranger before its last Phase Door is its only defence", () => {
    const w = world({ map: ROOM, player: { cls: "Ranger", depth: 1, hp: 26, maxHp: 26 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["a Scroll of Phase Door", "5 Rations of Food", "2 Wooden Torches (5000 turns)", "a Scroll of Word of Recall"] });
    expect(supplyMargin(w.view)).toBe("healing and Phase Door");
    w.setPlayer({ depth: 2 });
    expect(supplyMargin(w.view)).toBe("healing and Phase Door");
  });

  it.each([[3, 0, 0], [5, 0, 0], [6, 0, 0], [10, 0, 0]] as const)("starts the return at depth %i with %i cures or %i Phase Doors", (depth, cures, phase) => {
    const rest = ["5 Rations of Food", "3 Wooden Torches (5000 turns)", "4 Scrolls of Teleportation", "a Potion of Neutralize Poison"];
    const w = world({ map: ROOM, player: { depth }, worn: ["a Wooden Torch (5000 turns)"], pack: [`${String(cures + 1)} Potions of Cure Light Wounds`, `${String(phase + 1)} Scrolls of Phase Door`, ...rest] });
    expect(supplyMargin(w.view)).toBeNull();
    w.setPack([...(cures > 0 ? [`${String(cures)} Potions of Cure Light Wounds`] : []), `${String(phase + 1)} Scrolls of Phase Door`, ...rest]);
    expect(supplyMargin(w.view)).toBe("healing");
    w.setPack([`${String(cures + 1)} Potions of Cure Light Wounds`, ...(phase > 0 ? [`${String(phase)} Scrolls of Phase Door`] : []), ...rest]);
    expect(supplyMargin(w.view)).toBeNull();
  });
});

describe("descent gaps", () => {
  it.each(["Mage", "Necromancer"])("requires an affordable ranged attack for a fragile %s", (cls) => {
    const w = suppliedWorld({ map: ROOM, player: { cls, depth: 1, level: 2, maxLevel: 2, hp: 13, maxHp: 13 } });
    expect(descentGaps(w.view, 2).hard.map((gap) => gap.kind)).toContain("protection");
    w.setPack(["5 Flasks of Oil", "5 Rations of Food", "3 Potions of Cure Light Wounds", "a Scroll of Phase Door"]);
    expect(descentGaps(w.view, 2).hard).toEqual([]);
  });

  it("raises capacity with destination depth while admitting DL2 immediately", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, level: 2, maxLevel: 2, hp: 13, maxHp: 13 }, pack: ["5 Flasks of Oil"] });
    expect(descentGaps(w.view, 2).hard).toEqual([]);
    expect(descentGaps(w.view, 4).hard.map((gap) => gap.kind)).toContain("level");
    expect(descentGaps(w.view, 4).hard.map((gap) => gap.kind)).toContain("hp");
  });

  it("keeps light and food outside the readiness answer", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, light: 0 } });
    w.setPack(["5 Flasks of Oil"]);
    expect(descentGaps(w.view, 2).hard.map((gap) => gap.kind)).toEqual(["light", "food"]);
  });

  it("states the next depth's preparation and its improvement", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, level: 2, maxLevel: 2, hp: 30, maxHp: 30 } });
    expect(gapFacts(w.view)).toContain("maximum character level 3");
    w.setPack(["5 Flasks of Oil", "5 Rations of Food", "a Potion of Cure Light Wounds", "a Scroll of Phase Door"]);
    expect(gapFacts(w.view)).toBe("The character is prepared for dungeon level 2 (shallow).");
    w.setPlayer({ depth: 0 });
    expect(gapFacts(w.view)).toBeUndefined();
  });

  it("asks a cautious persona to be surer than a driven one, within bounds", () => {
    const [coward, plain, berserker] = [readinessThreshold(archetype("coward")), readinessThreshold(null), readinessThreshold(archetype("berserker"))];
    expect(coward).toBeGreaterThan(plain);
    expect(plain).toBeGreaterThan(berserker);
    expect(Math.min(coward, plain, berserker)).toBeGreaterThanOrEqual(0.3);
    expect(Math.max(coward, plain, berserker)).toBeLessThanOrEqual(0.85);
  });
});

describe("persona descent preparation", () => {
  it.each(["Warrior", "Blackguard", "Rogue", "Priest", "Druid", "Paladin", "Ranger", "Mage", "Necromancer"])("uses the same situation to distinguish timid, default, bold and careless %s characters", (cls) => {
    const w = suppliedWorld({ map: ROOM, player: { cls, depth: 1, level: 2, maxLevel: 2, hp: 13, maxHp: 13 }, pack: ["5 Flasks of Oil"] });
    const timid = archetype("coward");
    const normal = defaultPersona();
    const bold = archetype("diver");
    const careless = defaultPersona();
    careless.sliders.impulsiveness = 100;
    careless.sliders.selfpreservation = 0;
    careless.sliders.patience = 0;
    careless.quirks.forgetful = { on: true, strength: 100 };
    expect(shallowDiveReady(w.view, 2, timid)).toBe(false);
    expect(shallowDiveReady(w.view, 2, normal)).toBe(true);
    expect(shallowDiveReady(w.view, 2, bold)).toBe(true);
    expect(shallowDiveReady(w.view, 2, careless)).toBe(true);
    expect(descentPolicy(timid).risk).toBeLessThan(descentPolicy(normal).risk);
    expect(descentPolicy(normal).risk).toBeLessThan(descentPolicy(bold).risk);
    expect(descentPolicy(bold).risk).toBeLessThan(descentPolicy(careless).risk);
    w.setPack(["5 Flasks of Oil", "2 Rations of Food", "a Wooden Torch (5000 turns)"]);
    expect(missingPreparation(w.view, 2, normal).length).toBeGreaterThan(0);
    expect(missingPreparation(w.view, 2, careless).map((gap) => gap.kind)).toEqual(["healing", "phase"]);
  });

  it.each(["poison", "cut", "blind", "confused", "afraid"])("keeps %s out of planned descent for every persona", (status) => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, status: { [status === "poison" ? "poisoned" : status]: 1 } }, pack: ["5 Flasks of Oil"] });
    for (const persona of [null, archetype("coward"), archetype("diver")]) expect(shallowDiveReady(w.view, 2, persona)).toBe(false);
  });
});

describe("shallow dives without gold", () => {
  it.each([1, 2, 3])("requires training and reserves at a seen staircase on DL%i", (depth) => {
    const w = world({ map: ROOM, player: { cls: "Warrior", depth, level: 1, maxLevel: 1, hp: 36, maxHp: 36 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Flasks of Oil", "5 Rations of Food", "a Wooden Torch (5000 turns)"] });
    expect(missingPreparation(w.view, depth + 1, null, 0, true).some((gap) => gap.kind === "level")).toBe(true);
    w.setPlayer({ level: 4, maxLevel: 4 });
    expect(shallowDiveReady(w.view)).toBe(false);
    w.setPack(["5 Flasks of Oil", "5 Rations of Food", "a Wooden Torch (5000 turns)", "2 Potions of Cure Light Wounds", "a Scroll of Phase Door"]);
    expect(missingPreparation(w.view, depth + 1, null, 0, true)).toEqual([]);
    w.setPlayer({ hp: 28 });
    expect(shallowDiveReady(w.view)).toBe(false);
  });

  it.each(["oil", "spell", "launcher"])("accepts a usable %s attack", (attack) => {
    const w = world({ map: ROOM, player: { cls: "Mage", depth: 1, level: 4, maxLevel: 4, hp: 12, maxHp: 12, sp: 1, maxSp: 1 }, worn: ["a Wooden Torch (5000 turns)", ...(attack === "launcher" ? ["a Short Bow"] : [])], spells: attack === "spell" ? [{ name: "Magic Missile", sidx: 0, mana: 1 }] : [], pack: ["2 Potions of Cure Light Wounds", "a Scroll of Phase Door", "5 Rations of Food", "a Wooden Torch (5000 turns)", ...(attack === "oil" ? ["5 Flasks of Oil"] : attack === "launcher" ? ["5 Arrows"] : [])] });
    expect(missingPreparation(w.view, 2, null, 0, true)).toEqual([]);
    if (attack === "spell") w.setPlayer({ sp: 0 });
    else w.setPack(["2 Potions of Cure Light Wounds", "5 Rations of Food", "a Wooden Torch (5000 turns)", attack === "oil" ? "a Flask of Oil" : "5 Bolts"]);
    expect(missingPreparation(w.view, 2, null, 0, true).length).toBeGreaterThan(0);
  });

  it.each(["hp", "food", "fuel", "poison", "deep"])("retains the %s limit", (gap) => {
    const w = world({ map: ROOM, player: { cls: "Mage", depth: gap === "deep" ? 5 : 1, level: 4, maxLevel: 4, hp: gap === "hp" ? 11 : 12, maxHp: gap === "hp" ? 11 : 12, status: { poisoned: gap === "poison" ? 1 : 0 } }, worn: ["a Wooden Torch (5000 turns)"], pack: ["2 Potions of Cure Light Wounds", "5 Flasks of Oil", gap === "food" ? "a Ration of Food" : "5 Rations of Food", ...(gap === "fuel" ? [] : ["a Wooden Torch (5000 turns)"])] });
    expect(missingPreparation(w.view, w.view.player().depth + 1, null, 0, true).length).toBeGreaterThan(0);
  });
});

it.each([["Warrior", 10], ["Rogue", 10], ["Priest", 10], ["Mage", 10]] as const)("keeps the relaxed DL2 HP floor for %s", (cls, hp) => {
  const w = world({ map: ROOM, player: { cls, depth: 1, level: 4, maxLevel: 4, hp, maxHp: hp }, worn: ["a Wooden Torch (5000 turns)"], pack: ["2 Potions of Cure Light Wounds", "a Scroll of Phase Door", "5 Flasks of Oil", "5 Rations of Food", "a Wooden Torch (5000 turns)"] });
  expect(missingPreparation(w.view, 2, null, 0, true)).toEqual([]);
  w.setPlayer({ hp: hp - 1, maxHp: hp - 1 });
  expect(missingPreparation(w.view, 2, null, 0, true).length).toBeGreaterThan(0);
});

describe("shallow Necromancer preparation", () => {
  it.each([1, 2, 3])("accepts UNLIGHT, Nether Bolt, two rations and 80 percent HP on DL%i", (depth) => {
    const w = world({ map: ROOM, player: { cls: "Necromancer", classFlags: ["UNLIGHT"], light: 0, depth, level: 4, maxLevel: 4, hp: 32, maxHp: 40, sp: 1, maxSp: 1 }, spells: [{ name: "Nether Bolt", sidx: 0, mana: 1 }, { name: "Phase Door", sidx: 1, mana: 0, fail: 0 }], pack: ["2 Rations of Food", "2 Potions of Cure Light Wounds"] });
    expect(supplies(w.view)).toMatchObject({ lastingLight: true, workingLight: false, food: 2 });
    expect(missingPreparation(w.view, depth + 1, null, 0, true)).toEqual([]);
    expect(missingPreparation(w.view, depth + 1).some((gap) => gap.kind === "light")).toBe(false);
    w.setPlayer({ hp: 31 });
    expect(shallowDiveReady(w.view)).toBe(false);
  });

  it.each(["mana", "food", "hunger", "light"])("retains the %s guard for a shallow caster", (gap) => {
    const w = world({ map: ROOM, player: { cls: "Necromancer", classFlags: gap === "light" ? [] : ["UNLIGHT"], light: 0, depth: 1, level: 4, maxLevel: 4, hp: 20, maxHp: 20, sp: gap === "mana" ? 0 : 1, maxSp: 1, status: { food: gap === "hunger" ? 1 : 5000 } }, spells: [{ name: "Nether Bolt", sidx: 0, mana: 1 }, { name: "Phase Door", sidx: 1, mana: 0, fail: 0 }], pack: ["2 Potions of Cure Light Wounds", gap === "food" ? "a Ration of Food" : "2 Rations of Food"] });
    expect(missingPreparation(w.view, 2, null, 0, true).length).toBeGreaterThan(0);
  });
});


describe("scroll experimentation contracts", () => {
  it("checks the deepest known destination and keeps unknown testing persona-driven", () => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 15, maxLevel: 15, hp: 100, maxHp: 100 } });
    const base = defaultPersona();
    expect(deepDescentDepth(w.view)).toBe(6);
    expect(deepDescentReady(w.view, base)).toBe(true);
    expect(unknownScrollReady(w.view, base)).toBe(true);
    expect(unknownScrollReady(w.view, { ...base, sliders: { ...base.sliders, curiosity: 0, paranoia: 100 } })).toBe(false);
    w.setPlayer({ maxDepth: 10 });
    expect(deepDescentDepth(w.view)).toBe(15);
    expect(deepDescentReady(w.view, base)).toBe(false);
  });

  it("requires more curiosity at greater depth even with the same prepared kit", () => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 50, maxLevel: 50, hp: 500, maxHp: 500, objectFlags: ["SEE_INVIS"] },
      pack: ["3 Scrolls of Teleportation", "a Scroll of Word of Recall"] });
    const base = defaultPersona();
    expect(unknownScrollReady(w.view, base)).toBe(true);
    w.setPlayer({ depth: 6, maxDepth: 6 });
    expect(deepDescentReady(w.view, base)).toBe(true);
    expect(unknownScrollReady(w.view, base)).toBe(false);
    expect(unknownScrollReady(w.view, { ...base, sliders: { ...base.sliders, curiosity: 100, paranoia: 0 } })).toBe(true);
  });
});


describe("readiness-backed training relaxation", () => {
  it.each([[3, 5], [3, 0], [16, 5]])("retains training debt after waiting at %i HP with fear %i", (hp, afraid) => {
    const persona = defaultPersona();
    const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", depth: 2, level: 3, maxLevel: 3, hp, maxHp: 16, status: { afraid } } });
    expect(missingPreparation(w.view, 3, persona, 60)).toEqual(missingPreparation(w.view, 3, persona, 0));
    const result = assessDescent(w.view, 3, persona, { minutes: 60, turns: 36000, overdue: true, sources: {} });
    expect(result.soft.some((gap) => gap.kind === "hp")).toBe(true);
    expect(result.override).toBe(false);
    expect(result.relaxed).toBe(false);
  });

  it("relaxes training only after the same melee character recovers", () => {
    const persona = defaultPersona();
    const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", depth: 2, level: 3, maxLevel: 3, hp: 3, maxHp: 16, status: { afraid: 5 } } });
    expect(missingPreparation(w.view, 3, persona, 60).some((gap) => gap.kind === "hp")).toBe(true);
    w.setPlayer({ hp: 16, status: { afraid: 0 } });
    expect(missingPreparation(w.view, 3, persona, 60)).toEqual([]);
  });
});


it("uses spare shallow capacity for median reserves without waiving a novice's kit", () => {
  const w = world({ map: ROOM, player: { cls: "Mage", depth: 2, level: 6, maxLevel: 6, hp: 60, maxHp: 60 },
    pack: ["5 Rations of Food", "3 Flasks of Oil"], worn: ["a Wooden Torch (5000 turns)"] });
  expect(missingPreparation(w.view, 3, defaultPersona())).toEqual([]);
  expect(missingPreparation(w.view, 3, archetype("coward")).map((gap) => gap.kind)).toContain("healing");
  w.setPlayer({ level: 2, maxLevel: 2, hp: 15, maxHp: 15 });
  expect(missingPreparation(w.view, 3, defaultPersona()).map((gap) => gap.kind)).toEqual(expect.arrayContaining(["healing", "phase"]));
});


it("lets shallow cures replace median escape reserves while cautious personas retain them", () => {
  const w = world({ map: ROOM, player: { cls: "Warrior", depth: 1, level: 2, maxLevel: 2, hp: 36, maxHp: 36 },
    pack: ["5 Potions of Cure Light Wounds", "5 Rations of Food", "3 Wooden Torches"], worn: ["a Wooden Torch (5000 turns)"] });
  const persona = defaultPersona();
  persona.sliders.boldness = 63;
  persona.sliders.paranoia = 52;
  expect(missingEssentials(w.view, persona).map((gap) => gap.kind)).not.toContain("phase");
  expect(missingPreparation(w.view, 2, persona).map((gap) => gap.kind)).not.toContain("phase");
  expect(supplyMargin(w.view, persona)).toBeNull();
  const assessment = assessDescent(w.view, 2, persona, { minutes: 10, turns: 6000, overdue: true, sources: {} });
  expect(assessment.requirements.find((row) => row.name === "escapes")).toMatchObject({ threshold: 0, effective: 0, accepted: true });
  expect(missingEssentials(w.view, archetype("coward")).map((gap) => gap.kind)).toContain("phase");
  w.setPack(["5 Rations of Food", "3 Wooden Torches"]);
  expect(missingPreparation(w.view, 2, persona).map((gap) => gap.kind)).toContain("phase");
});
