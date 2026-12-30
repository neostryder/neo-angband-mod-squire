import { describe, expect, it } from "vitest";
import type { AgentView, StoreView } from "@rpgm-tools/neo-angband-core";
import { FEAT, itemNamed, suppliedWorld, world } from "../harness.js";
import { defaultCfg } from "../settings.js";
import { newProgress } from "../progress.js";
import { readPack } from "../brain/pack.js";
import { createGoalPlanner, type Goal, type Offer } from "../brain/goals.js";
import { candidateAims } from "./aims.js";
import { restockPlan } from "./judgment.js";
import { createJourney, fastPackOverwhelms } from "./journey.js";
import { invalidateHazards } from "../map.js";
import { stuckThresholds } from "../brain/decision-memory.js";
import { archetype, defaultPersona } from "../persona/persona.js";
import { offensiveShortfall } from "./readiness.js";
import { supplyNeeds } from "../town/needs.js";

const ROOM = ["########", "#<@...>#", "########"];
const RESERVES = ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "5 Rations of Food", "2 Wooden Torches"];

describe("round 13 town and descent progress", () => {
  it("executes the shallow owner's recovery choice instead of its available descent", () => {
    const w = suppliedWorld({ map: ["######", "#<@>.#", "######"], player: { depth: 1, level: 3, maxLevel: 3, hp: 20, maxHp: 40 }, pack: ["6 Flasks of Oil"] });
    const journey = createJourney(w.terrain);
    expect(journey.dive(w.view, defaultPersona()).allowed).toBe(true);
    expect(journey.dive(w.view, defaultPersona()).take).toBe(false);
    expect(journey.apply(offers("descend", "rest"), w.view, defaultPersona(), new Set(), false).map((offer) => offer.goal)).not.toContain("descend");
    w.moveTo({ x: 3, y: 1 });
    expect(journey.guarded("descend", { label: "down", step: (_view, act) => act.descend() }).step(w.view, w.act)).toBeNull();
    expect(journey.stairCommand(w.view, w.act.descend())?.code).toBe("descend");
  });
  it.each(["hungry", "restock", "fuel", "earning"])("keeps an executable frontier for a %s town wish without stairs", (reason) => {
    const w = world({ map: ["#########", "#.@....,#", "#########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0 },
      worn: ["a Wooden Torch (5000 turns)"], pack: reason === "hungry" ? [] : ["3 Rations of Food"] });
    if (reason === "hungry") w.setPlayer({ status: { food: 500 } });
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("explore", "fetch", "descend"), w.view, defaultPersona(), new Set(), false, false, reason);
    expect(out.some((offer) => offer.goal === "explore")).toBe(true);
    expect(journey.guarded("explore", { label: "search", step: (view, act) => journey.explore({ view, act } as Parameters<typeof journey.explore>[0]) }).step(w.view, w.act)?.code).toBe("walk");
    expect(journey.blocked(w.view) ?? "").not.toContain("no checked return");
  });

  it.each(["healing", "escape", "food", "light", "level", "hp", "ranged"])("prices an unattainable %s preparation gap after the schedule expires", (gap) => {
    let time = 0;
    const w = world({ map: ["######", "#.@>.#", "######"], player: { cls: gap === "ranged" ? "Mage" : "Warrior", depth: 3, level: 5, maxLevel: 5, hp: 40, maxHp: 40, gold: 0 },
      pack: ["3 Rations of Food", "a Potion of Cure Light Wounds", "a Scroll of Phase Door", ...(gap === "ranged" ? [] : ["5 Flasks of Oil"])].filter((name) =>
        !(gap === "food" && name.includes("Food") || gap === "healing" && name.includes("Potion") || gap === "escape" && name.includes("Scroll"))), worn: gap === "light" ? [] : ["a Wooden Torch (5000 turns)"] });
    if (gap === "level") w.setPlayer({ level: 1, maxLevel: 1 });
    if (gap === "hp") w.setPlayer({ hp: 8, maxHp: 8 });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.dive(w.view);
    time = 10 * 60000;
    w.advance(10);
    expect(journey.dive(w.view).take).toBe(!["light", "level", "ranged"].includes(gap));
    w.moveTo({ x: 3, y: 1 });
    expect(journey.guarded("descend", { label: "down", step: (_view, act) => act.descend() }).step(w.view, w.act)?.code ?? null).toBe(["light", "level", "ranged"].includes(gap) ? null : "descend");
  });

  it("does not delay a bold prepared descent longer than a cautious one", () => {
    const times = [archetype("coward"), defaultPersona(), archetype("diver")].map((persona) => {
      let time = 0;
      const w = world({ map: ["######", "#.@>.#", "######"], player: { depth: 1, level: 10, maxLevel: 10, hp: 100, maxHp: 100, gold: 0 }, pack: ["4 Rations of Food", "5 Flasks of Oil", "a Potion of Cure Light Wounds", "a Scroll of Phase Door"], worn: ["a Wooden Torch (5000 turns)"] });
      const journey = createJourney(w.terrain, undefined, undefined, () => time);
      journey.dive(w.view, persona);
      for (; time <= 20 * 60000; time += 15000) if (journey.dive(w.view, persona).take) return time;
      return Infinity;
    });
    expect(times.every(Number.isFinite)).toBe(true);
    expect(times[0]).toBeGreaterThanOrEqual(times[1]!);
    expect(times[1]).toBeGreaterThanOrEqual(times[2]!);
  });

  it.each(["empty", "wait", "fetch"])("lifts a preference that leaves no travel offer from %s", (goal) => {
    const w = world({ map: ["#########", "#.@....,#", "#########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0 }, worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    const out = journey.apply(goal === "empty" ? [] : offers(goal as Goal), w.view, defaultPersona(), new Set(), false);
    expect(out.some((offer) => ["explore", "descend", "leave_level"].includes(offer.goal))).toBe(true);
    expect(journey.guarded("explore", { label: "search", step: (view, act) => journey.explore({ view, act } as Parameters<typeof journey.explore>[0]) }).step(w.view, w.act)?.code).toBe("walk");
  });

  it("reaches DL10 by minute 30 in a synthetic sequence with earned capacity and usable reserves", () => {
    let time = 0;
    const w = world({ map: ["######", "#.@>.#", "######"], player: { depth: 1, maxDepth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0 }, pack: ["3 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    for (let depth = 1; depth < 10; depth++) {
      w.setPlayer({ depth, maxDepth: depth, level: Math.ceil(1 + depth * 1.15), maxLevel: Math.ceil(1 + depth * 1.15), hp: 30 + depth * 6, maxHp: 30 + depth * 6 });
      w.setPack(["3 Rations of Food", "5 Flasks of Oil", "a Potion of Cure Light Wounds", "a Scroll of Phase Door", "a Potion of Neutralize Poison"]);
      w.moveTo({ x: 2, y: 1 });
      let dive = journey.dive(w.view);
      while (!dive.take && time < 30 * 60000) {
        time += 15000;
        w.advance(10);
        dive = journey.dive(w.view);
      }
      expect(dive.take).toBe(true);
      w.moveTo({ x: 3, y: 1 });
      expect(journey.guarded("descend", { label: "down", step: (_view, act) => act.descend() }).step(w.view, w.act)?.code).toBe("descend");
    }
    expect(time).toBeLessThanOrEqual(30 * 60000);
  });

  it("suppresses shallow evaluations while turns and preparation costs drift", () => {
    let time = 0;
    const logs: string[] = [];
    const w = world({ map: ["######", "#.@>.#", "######"], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0 }, pack: ["3 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time, (line) => logs.push(line));
    for (let index = 0; index < 20; index++) {
      time = index * 100;
      w.advance(10);
      journey.dive(w.view, defaultPersona());
    }
    const events = logs.filter((line) => line.includes('"event":"descent-decision"')).map((line) => JSON.parse(line));
    expect(events.filter((event) => event.part === 0)).toHaveLength(1);
  });

  it("logs structured requirements, rate limits repeats and records inventory minutes", () => {
    let time = 0;
    const logs: string[] = [];
    const w = world({ map: ["######", "#.@>.#", "######"], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0 }, pack: ["3 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time, (line) => logs.push(line));
    for (let i = 0; i < 10; i++) journey.dive(w.view, defaultPersona());
    const events = () => {
      const joined = new Map<string, ReturnType<typeof JSON.parse>>();
      for (const line of logs.filter((line) => line.startsWith("{"))) {
        const row = JSON.parse(line);
        const key = String(row.event) + ":" + String(row.id);
        const before = joined.get(key) ?? {};
        for (const [name, value] of Object.entries(row)) before[name] = Array.isArray(value) && Array.isArray(before[name]) ? [...before[name], ...value] : value;
        joined.set(key, before);
      }
      return [...joined.values()];
    };
    expect(events().filter((event) => event.event === "descent-decision")).toHaveLength(1);
    expect(events().find((event) => event.event === "level-arrival").requirements).toBeUndefined();
    expect(events().find((event) => event.event === "descent-decision").unmet).toEqual(expect.arrayContaining([["healing", 0, 1, false, expect.any(String)]]));
    for (const event of ["descent-decision"]) {
      const line = logs.find((entry) => entry.includes(`"event":"${event}"`));
      expect(line).toBeDefined();
      expect(line!.length).toBeLessThan(1900);
      const data = events().find((entry) => entry.event === event);
      expect(data.unmet).toEqual(expect.arrayContaining([expect.arrayContaining(["healing", 0, 1])]));
      expect(line!.indexOf('"unmet"')).toBeGreaterThan(0);
      expect(logs.filter((entry) => entry.startsWith("{")).every((entry) => entry.length <= 1800)).toBe(true);
    }
    time = 60000;
    w.advance(600);
    journey.dive(w.view, defaultPersona());
    expect(events().filter((event) => event.event === "descent-decision").at(-1).repeats).toBe(9);
    expect(events().filter((event) => event.event === "inventory-minute")).toHaveLength(2);
    expect(events().filter((event) => event.event === "inventory-minute").at(-1)).toMatchObject({ food: 3, cures: 0, escapes: 0, lightTurns: 5000, flasks: 0, gold: 0 });
    expect(events().filter((event) => event.event === "inventory-minute").at(-1).decisionEvents["descent-decision"]).toEqual({ emitted: 1, suppressed: 9 });
  });

  it("records minute counters when game turns stop advancing", () => {
    let time = 0;
    const logs: string[] = [];
    const w = suppliedWorld({ map: ["######", "#.@>.#", "######"], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => time, (line) => logs.push(line));
    for (let index = 0; index < 10; index++) journey.dive(w.view, defaultPersona());
    time = 60000;
    journey.dive(w.view, defaultPersona());
    const minutes = logs.filter((line) => line.includes('"event":"inventory-minute"')).map((line) => JSON.parse(line));
    expect(minutes).toHaveLength(2);
    expect(minutes[1].turn).toBe(minutes[0].turn);
    expect(minutes[1].decisionEvents["descent-decision"]).toEqual({ emitted: 1, suppressed: 9 });
  });

  it("puts unmet town requirements first and resolves session source IDs", () => {
    const logs: string[] = [];
    const w = world({ map: ROOM, player: { depth: 2, level: 3, maxLevel: 3, hp: 30, maxHp: 30, gold: 300 },
      pack: ["5 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => 0, (line) => logs.push(line));
    journey.apply(offers("explore"), w.view, defaultPersona(), new Set(), false);
    const line = logs.find((entry) => entry.includes('"event":"town-decision"'))!;
    expect(line.length).toBeLessThan(1900);
    const data = JSON.parse(line);
    expect(data.unmet).toEqual(expect.arrayContaining([expect.arrayContaining(["healing", 0, 1])]));
    const source = data.unmet.find((row: unknown[]) => row[0] === "healing")[4];
    expect(logs.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).find((row) => row.id === source).text).toContain("town route");
    expect(data.requirements).toBeUndefined();
    expect(line.indexOf('"unmet"')).toBeLessThan(line.indexOf('"decision"'));
  });

  it("retains exploration when the final arrival-stair check removes the only stair offer", () => {
    const w = suppliedWorld({ map: ["#########", "#<@..>.,#", "#########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31 } });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 5, y: 1 });
    journey.stairCommand(w.view, w.act.descend());
    w.setPlayer({ depth: 2 });
    w.moveTo({ x: 1, y: 1 });
    w.setPack([]);
    w.advance(10);
    const out = journey.apply(offers("leave_level"), w.view, defaultPersona(), new Set(), false);
    expect(out.map((offer) => offer.goal)).toContain("explore");
    expect(out.map((offer) => offer.goal)).not.toContain("leave_level");
    expect(journey.guarded("explore", { label: "search", step: (view, act) => journey.explore({ view, act } as Parameters<typeof journey.explore>[0]) }).step(w.view, w.act)?.code).toBe("walk");
  });
});

describe("round 10 plain recovery", () => {
  it("escapes an adjacent attacker instead of repeatedly walking within reach", () => {
    const w = suppliedWorld({ map: ["########", "#.@...,#", "#......#", "########"], player: { depth: 0, hp: 10, maxHp: 10, level: 1 },
      monsters: [{ grid: { x: 3, y: 1 }, hp: 100, maxHp: 100 }], monsterRecall: () => "It can hit to hurt (1d6)." });
    expect(createJourney(w.terrain).emergency(w.view, w.act).code).toBe("read");
  });

  it("fights an adjacent attacker when no escape exists", () => {
    const w = world({ map: ["########", "#.@...,#", "#......#", "########"], player: { depth: 0, hp: 10, maxHp: 10, level: 1 },
      monsters: [{ grid: { x: 3, y: 1 }, hp: 100, maxHp: 100 }], monsterRecall: () => "It can hit to hurt (1d6)." });
    expect(createJourney(w.terrain).emergency(w.view, w.act)).toEqual({ code: "melee", dir: 6 });
  });

  it("uses a survivable stair route before spending an escape", () => {
    const w = suppliedWorld({ map: ["########", "#<@...,#", "########"], player: { hp: 30, maxHp: 30 },
      monsters: [{ grid: { x: 3, y: 1 }, hp: 100, maxHp: 100 }], monsterRecall: () => "It can hit to hurt (1d1)." });
    expect(createJourney(w.terrain).emergency(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });

  it("keeps a chosen recovery destination when a nearer frontier appears behind it", () => {
    const w = suppliedWorld({ map: ["##########", "#.@....,.#", "#........#", "##########"], player: { depth: 0 } });
    const logs: string[] = [];
    const journey = createJourney(w.terrain, undefined, undefined, () => 0, (line) => logs.push(line));
    expect(journey.emergency(w.view, w.act).code).toBe("walk");
    w.moveTo({ x: 3, y: 1 });
    w.advance(10);
    const cell = w.view.cell;
    Object.assign(w.view, { cell: (x: number, y: number) => x === 1 && y === 2 ? { ...cell(x, y)!, known: false } : cell(x, y) });
    invalidateHazards();
    expect(journey.emergency(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    expect(logs.filter((line) => line.includes("recovery commits to"))).toHaveLength(1);
  });

  it("abandons a destination after repeated visits and retries it after a short game-time pause", () => {
    const w = suppliedWorld({ map: ["##########", "#.@....,.#", "##########"], player: { depth: 0 } });
    const logs: string[] = [];
    const journey = createJourney(w.terrain, undefined, undefined, () => 0, (line) => logs.push(line));
    const repeat = stuckThresholds(null).repeat;
    for (let tick = 0; tick < repeat + 2; tick++) { journey.emergency(w.view, w.act); w.advance(10); }
    expect(logs.some((line) => line.includes("recovery abandons"))).toBe(true);
    w.advance(10 * repeat);
    expect(journey.emergency(w.view, w.act).code).toBe("walk");
    expect(logs.filter((line) => line.includes("recovery commits to"))).toHaveLength(2);
  });

  it("learns a refused first step and chooses another approach to the frontier", () => {
    const w = suppliedWorld({ map: ["##########", "#.@....,.#", "#........#", "##########"], player: { depth: 2, level: 3, hp: 30, maxHp: 30 } });
    const logs: string[] = [];
    const journey = createJourney(w.terrain, undefined, undefined, () => 0, (line) => logs.push(line));
    const first = journey.emergency(w.view, w.act);
    const second = journey.emergency(w.view, w.act);
    expect(first.code).toBe("walk");
    expect(second.code).toBe("walk");
    expect(second.dir).not.toBe(first.dir);
    expect(logs.some((line) => line.includes("this route is excluded"))).toBe(true);
  });

  it.each([["#####", "#@%,#", "#####"], ["#####", "#@+,#", "#####"]])("works through an obstacle instead of returning no command in %j", (...map) => {
    const w = suppliedWorld({ map });
    const journey = createJourney(w.terrain);
    expect(journey.emergency(w.view, w.act).code).toBe(map[1]!.includes("%") ? "tunnel" : "open");
  });

  it("uses Deep Descent when no route or target exists", () => {
    const w = suppliedWorld({ map: ["###", "#@#", "###"], player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 15, maxLevel: 15 }, pack: ["a Scroll of Deep Descent"] });
    expect(createJourney(w.terrain).emergency(w.view, w.act).code).toBe("read");
  });

  it("keeps a ranged attack executable against distant breeders during departure", () => {
    const w = suppliedWorld({ map: ["##########", "#<@......#", "##########"], player: { hp: 13, maxHp: 13 },
      pack: ["20 Arrows (1d4) (+0,+0)"], worn: ["a Short Bow (x2) (+0,+0)"],
      monsters: [5, 6, 7].map((x) => ({ grid: { x, y: 1 }, raceFlags: ["MULTIPLY"] })) });
    const journey = createJourney(w.terrain);
    expect(journey.breederExit(w.view)).toBe(true);
    const offers: Offer[] = [{ goal: "shoot", criteria: "Use the clear shot.", risk: 0.1 }];
    expect(journey.apply(offers, w.view, null, new Set(), false).some((offer) => offer.goal === "shoot")).toBe(true);
    const ammo = w.view.inventory().find((item) => item.name?.includes("Arrows"))!;
    expect(journey.guarded("shoot", { label: "shoot", step: (_view, act) => act.fire(ammo.handle) }).step(w.view, w.act)?.code).toBe("fire");
  });

  it("spends time in a sealed room without repeating a zero-count rest", () => {
    const w = world({ map: ["###", "#@#", "###"] });
    const command = createJourney(w.terrain).emergency(w.view, w.act);
    expect(command).toEqual(w.act.rest(2));
  });
});

describe("stair reversal guards", () => {
  it.each([2, 3])("permits tactical DL2 commands at the persona capacity floor at level %i", (level) => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, level, maxLevel: level, hp: 13, maxHp: 13 },
      monsters: [{ grid: { x: 5, y: 1 }, race: "Grip, Farmer Maggot's Dog", speed: 120, raceFlags: ["UNIQUE"] }] });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 6, y: 1 });
    expect(journey.stairCommand(w.view, w.act.descend())?.code).toBe("descend");
    w.moveTo({ x: 1, y: 1 });
    expect(journey.stairCommand(w.view, w.act.ascend())?.code).toBe("ascend");
  });

  it("allows tactical descent despite an early maximum-HP deficit", () => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Mage", depth: 1, level: 3, maxLevel: 3, hp: 8, maxHp: 8 } });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 6, y: 1 });
    expect(journey.stairCommand(w.view, w.act.descend())?.code).toBe("descend");
    w.setPlayer({ hp: 20, maxHp: 20 });
    expect(journey.stairCommand(w.view, w.act.descend())?.code).toBe("descend");
  });

  it("blocks the arrival stair even when a supply return is the only offer", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, level: 5, maxLevel: 5 } });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 6, y: 1 });
    expect(journey.stairCommand(w.view, w.act.descend())?.code).toBe("descend");
    w.setPlayer({ depth: 2 });
    w.moveTo({ x: 1, y: 1 });
    w.setPack([]);
    w.advance(10);
    expect(goals(w, journey, false, offers("leave_level"))).not.toContain("leave_level");
    expect(journey.guarded("leave_level", { label: "return", step: (_view, act) => act.ascend() }).step(w.view, w.act)).toBeNull();
    w.advance(10);
    expect(journey.stairCommand(w.view, w.act.ascend())?.code).toBe("ascend");
  });

  it("keeps an immediate escape executable after the quiet reversal allowance is spent", () => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player: { depth: 1 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    w.moveTo({ x: 6, y: 1 });
    expect(journey.stairCommand(w.view, w.act.descend())?.code).toBe("descend");
    for (let flip = 0; flip < 4; flip += 1) {
      const depth = flip % 2 === 0 ? 2 : 1;
      w.setPlayer({ depth });
      w.moveTo({ x: depth === 2 ? 1 : 6, y: 1 });
      w.setMonsters([{ grid: { x: depth === 2 ? 2 : 5, y: 1 }, race: "soldier", level: 6 }]);
      w.advance(10);
      const command = depth === 2 ? w.act.ascend() : w.act.descend();
      expect(journey.stairCommand(w.view, command)?.code).toBe(command.code);
    }
    w.setMonsters([]);
    expect(journey.stairCommand(w.view, w.act.descend())).toBeNull();
    time = 60001;
    w.advance(10);
    expect(journey.stairCommand(w.view, w.act.descend())?.code).toBe("descend");
  });

  it("does not mistake remembered or stationary distant creatures for arrival danger", () => {
    const w = suppliedWorld({ map: ROOM, monsters: [{ grid: { x: 3, y: 1 }, race: "soldier" }] });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 6, y: 1 });
    journey.stairCommand(w.view, w.act.descend());
    w.setPlayer({ depth: 2 });
    w.moveTo({ x: 1, y: 1 });
    w.setMonsters([{ grid: { x: 4, y: 1 }, race: "floating eye" }]);
    w.advance(10);
    expect(journey.stairCommand(w.view, w.act.ascend())).toBeNull();
    expect(journey.safeDelay(w.view)).toBe(true);
    w.setMonsters([]);
    expect(journey.stairCommand(w.view, w.act.ascend())).toBeNull();
  });
});

describe("encounter completion", () => {
  it("takes the checked DL4 staircase after safe separation with no escape stock", () => {
    let time = 0;
    const w = world({ map: ["#########", "#.@....>#", "#########"],
      player: { cls: "Warrior", depth: 3, level: 6, maxLevel: 6, hp: 56, maxHp: 58, gold: 1232 },
      worn: ["a Wooden Torch (2261 turns)"], pack: ["2 Rations of Food", "a Potion of Cure Light Wounds"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    const persona = defaultPersona();
    journey.noteCommand("phase", w.act.read(1), w.view);
    journey.apply(offers("descend", "rest", "explore"), w.view, persona, new Set(), false);
    expect(journey.dive(w.view, persona).take).toBe(false);
    w.setPlayer({ hp: 58 });
    w.advance(100);
    time = 600000;
    expect(journey.apply(offers("descend", "explore"), w.view, persona, new Set(), false).map((offer) => offer.goal)).toEqual(["descend"]);
    const plan = journey.guarded("descend", { label: "down", step: () => null }, w.view);
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 7, y: 1 });
    expect(plan.step(w.view, w.act)?.code).toBe("descend");
  });

  it("takes a checked ascent to reassess when the frontier and descent are both blocked", () => {
    const w = world({ map: ["#########", "#<@.#>.?#", "#########"],
      player: { cls: "Warrior", depth: 3, level: 6, maxLevel: 6, hp: 58, maxHp: 58, gold: 0 },
      worn: ["a Wooden Torch (2261 turns)"], pack: ["2 Rations of Food", "a Potion of Cure Light Wounds", "a Scroll of Phase Door"] });
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("explore", "descend", "wait"), w.view, defaultPersona(), new Set(), false);
    expect(out.map((offer) => offer.goal)).toEqual(["leave_level"]);
    const plan = journey.guarded("leave_level", { label: "reassess", step: () => null }, w.view);
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });

  it.each([archetype("coward"), defaultPersona(), archetype("diver"), archetype("berserker")])("waits for pending Recall on an up staircase unless contact makes staying dangerous ($name)", (persona) => {
    const w = suppliedWorld({ map: ["#####", "#<@.#", "#####"], player: { depth: 1, level: 1, maxLevel: 1, recall: 20 } as never });
    w.moveTo({ x: 1, y: 1 });
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("leave_level", "wait"), w.view, persona, new Set(), true);
    expect(out.map((offer) => offer.goal)).not.toContain("leave_level");
    expect(out.map((offer) => offer.goal)).toContain("wait");
    expect(journey.emergency(w.view, w.act).code).not.toBe("ascend");
    w.setMonsters([{ grid: { x: 2, y: 1 }, race: "wild cat", level: 3 }]);
    w.advance(10);
    expect(journey.emergency(w.view, w.act).code).toBe("ascend");
  });

  it("includes a visible sleeper in the full Recall waiting plan", () => {
    const w = suppliedWorld({ map: ["#########", "#<@.....#", "#########"], player: { depth: 1, hp: 40, maxHp: 40 }, pack: ["a Scroll of Word of Recall"],
      monsters: [{ grid: { x: 5, y: 1 }, asleep: true, level: 10 }], monsterRecall: () => "It can hit to hurt (4d8)." });
    const journey = createJourney(w.terrain);
    journey.apply([], w.view, defaultPersona(), new Set(), false);
    const plan = journey.guarded("recall_town", { label: "recall", step: (_view, act) => act.read(w.view.inventory()[0]!.handle) });
    expect(plan.step(w.view, w.act)).toBeNull();
    expect(plan.refusal?.()).toContain("countdown");
  });
  it("keeps recovery escalation on the Phase exit instead of reopening exploration", () => {
    let time = 0;
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player: { depth: 1, level: 3, maxLevel: 3, hp: 20, maxHp: 40 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.apply([], w.view, defaultPersona(), new Set(), false);
    expect(journey.watchdog(w.view, true)).toBeNull();
    journey.noteCommand("phase", w.act.read(1), w.view);
    w.advance(10);
    time = 90000;
    const command = journey.watchdog(w.view, true)?.step(w.view, w.act);
    expect(command?.code).toBe("rest");
  });

  it.each([archetype("coward"), defaultPersona(), archetype("diver"), archetype("berserker")])("keeps a stranded novice on the current depth until a stair is a tactical escape ($name)", (persona) => {
    const w = suppliedWorld({ map: ["#####", "#.#>#", "#####"], player: { depth: 2, level: 1, maxLevel: 1, hp: 20, maxHp: 20 } });
    const journey = createJourney(w.terrain);
    journey.setPersona(persona);
    w.moveTo({ x: 3, y: 1 });
    expect(journey.emergency(w.view, w.act).code).not.toBe("descend");
    journey.noteCommand("phase", w.act.read(1), w.view);
    w.advance(10);
    expect(journey.emergency(w.view, w.act).code).not.toBe("descend");
    w.setMonsters([{ grid: { x: 2, y: 1 }, race: "wild cat", level: 2 }]);
    expect(journey.emergency(w.view, w.act).code).toBe("descend");
  });

  it("keeps quiet recovery stairs behind the shallow owner's training minimum", () => {
    const w = suppliedWorld({ map: ["#####", "#<@>#", "#####"], player: { depth: 1, level: 1, maxLevel: 1 }, pack: ["6 Flasks of Oil"] });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 3, y: 1 });
    expect(journey.emergency(w.view, w.act).code).not.toBe("descend");
    w.setMonsters([{ grid: { x: 2, y: 1 }, level: 3 }]);
    expect(journey.emergency(w.view, w.act).code).toBe("descend");
  });
  it.each([2, 20])("refuses an exposed Recall countdown at %i HP", (hp) => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, hp, maxHp: 40 }, pack: ["a Scroll of Word of Recall"],
      monsters: [{ grid: { x: 3, y: 1 }, race: "soldier", level: 6 }] });
    const journey = createJourney(w.terrain);
    journey.apply([], w.view, defaultPersona(), new Set(), false);
    const plan = journey.guarded("recall_town", { label: "recall", step: (_view, act) => act.read(w.view.inventory()[0]!.handle) });
    expect(plan.step(w.view, w.act)).toBeNull();
    expect(plan.refusal?.()).toContain("countdown");
  });

  it("retains recovery after Phase until observed separation and rejects a damaged retreat", () => {
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player: { depth: 1, hp: 20, maxHp: 40 } });
    const journey = createJourney(w.terrain);
    journey.apply([], w.view, defaultPersona(), new Set(), false);
    journey.noteCommand("phase", w.act.read(1), w.view);
    w.advance(10);
    const out = journey.apply(offers("explore", "fetch", "descend", "rest"), w.view, defaultPersona(), new Set(), false);
    expect(out.map((offer) => offer.goal)).not.toContain("fetch");
    expect(out.map((offer) => offer.goal)).not.toContain("descend");
    expect(out.map((offer) => offer.goal)).toContain("rest");
    journey.noteCommand("retreat", w.act.move(6), w.view);
    w.advance(10);
    w.setPlayer({ hp: 18 });
    w.setMonsters([{ grid: { x: 3, y: 1 }, race: "soldier", level: 6 }]);
    const renewed = journey.apply([{ goal: "retreat", criteria: "back away", risk: 0.2, forecast: { meanLoss: 1, scenarioLoss: 2, after: 16, actions: 1, viable: false, complete: false, unknown: ["pursuit"] } }], w.view, defaultPersona(), new Set(), false);
    expect(renewed.some((offer) => offer.goal === "retreat")).toBe(false);
  });
});

describe("round 3 progress watchdog", () => {
  const player = { cls: "Warrior", depth: 1, maxDepth: 1, level: 5, maxLevel: 5, hp: 38, maxHp: 38, gold: 0 };
  const pack = ["5 Flasks of Oil", "4 Rations of Food", "2 Wooden Torches (5000 turns)"];

  it("keeps reserve deficits as costs when time expires", () => {
    let time = 0;
    const w = world({ map: ROOM, player, pack, worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    expect(journey.dive(w.view).allowed).toBe(true);
    time = 60000;
    expect(journey.dive(w.view).take).toBe(true);
    w.setPlayer({ hp: 37 });
    expect(journey.dive(w.view).take).toBe(false);
    w.setPlayer({ hp: 38, level: 1, maxLevel: 1 });
    expect(createJourney(w.terrain).dive(w.view).allowed).toBe(true);
  });

  it.each(["food", "light", "status", "hp", "level", "route"])("keeps the %s survival floor during forced descent", (missing) => {
    let time = 0;
    const w = world({ map: missing === "route" ? ["########", "#<@.#.>#", "########"] : ROOM, player, pack, worn: missing === "light" ? [] : ["a Wooden Torch (5000 turns)"] });
    if (missing === "food") w.setPack(pack.filter((name) => !name.includes("Food")));
    if (missing === "status") w.setPlayer({ status: { poisoned: 5 } });
    if (missing === "hp") w.setPlayer({ hp: 30 });
    if (missing === "level") w.setPlayer({ depth: 4, level: 1, maxLevel: 1 });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 60000;
    w.advance(10);
    const plan = journey.watchdog(w.view, true);
    expect(plan).not.toBeNull();
    w.moveTo({ x: 6, y: 1 });
    if (missing === "route") w.moveTo({ x: 2, y: 1 });
    expect(plan?.step(w.view, w.act)?.code).not.toBe("descend");
  });

  it("re-plans at 45 seconds and takes a reachable down stair at 60 seconds with zero reserves", () => {
    let time = 0;
    const w = world({ map: ROOM, player, pack, worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    expect(journey.watchdog(w.view, true)).toBeNull();
    time = 45000;
    w.advance(10);
    expect(journey.watchdog(w.view, true)?.label).toBe("watchdog: re-plan");
    time = 60000;
    w.advance(10);
    const plan = journey.watchdog(w.view, true);
    expect(plan?.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 6, y: 1 });
    w.advance(10);
    expect(plan?.step(w.view, w.act)).toEqual({ code: "descend" });
    w.setPlayer({ depth: 2 });
    expect(plan?.step(w.view, w.act)).toBeNull();
  });

  it("takes any checked stair at 75 seconds when no down stair is known", () => {
    let time = 0;
    const w = suppliedWorld({ map: ["#######", "#<@...#", "#######"], player });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 75000;
    w.advance(10);
    const plan = journey.watchdog(w.view, true);
    w.moveTo({ x: 1, y: 1 });
    expect(plan?.step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it.each(["Warrior", "Mage"])("keeps the %s attack requirement during reserve-free recovery", (cls) => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player: { ...player, cls } });
    w.setPack(pack.filter((name) => !name.includes("Oil")));
    w.moveTo({ x: 6, y: 1 });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 60000;
    w.advance(10);
    const command = journey.watchdog(w.view, true)?.step(w.view, w.act);
    expect(command?.code === "descend").toBe(cls === "Warrior");
  });

  it("takes a checked recovery step despite a distant creature outside attack range", () => {
    let time = 0;
    const row = "#<@.....>..........#";
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player, monsters: [{ grid: { x: 17, y: 1 }, race: "kobold" }] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    journey.apply(offers("descend"), w.view, null, new Set(), false);
    expect(journey.checkedRoute(w.view, [{ x: 8, y: 1 }])).toHaveLength(6);
    time = 60000;
    w.advance(10);
    expect(journey.watchdog(w.view, true)?.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("leaves a stalled town with one ration and a working light on a bounded earning trip", () => {
    let time = 0;
    const w = world({ map: ["#####", "#@.>#", "#####"], player: { ...player, depth: 0, level: 1, maxLevel: 1 }, pack: ["a Ration of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 75000;
    w.advance(10);
    const plan = journey.watchdog(w.view, true);
    expect(plan?.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 3, y: 1 });
    w.advance(10);
    expect(plan?.step(w.view, w.act)).toEqual({ code: "descend" });
    w.setPlayer({ depth: 1 });
    w.advance(10);
    expect(journey.blocked(w.view) ?? "").not.toContain("needs town");
  });

  it("tries an unknown potion after an unknown scroll fails without consuming a turn", () => {
    let time = 0;
    const w = suppliedWorld({ map: ["###", "#@#", "###"], player: { ...player, level: 15, maxLevel: 15, hp: 100, maxHp: 100 }, pack: ['a Scroll titled "ABRA"', "a Blue Potion"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 90000;
    w.advance(10);
    expect(journey.watchdog(w.view, true)?.step(w.view, w.act)?.code).toBe("read");
    time += 5000;
    expect(journey.watchdog(w.view, true)?.step(w.view, w.act)?.code).toBe("quaff");
  });

  it("counts decisions across turn advances and stair reversals", () => {
    const w = suppliedWorld({ map: ROOM, player });
    const journey = createJourney(w.terrain, undefined, undefined, () => 0);
    journey.watchdog(w.view, true);
    w.setPlayer({ depth: 2 });
    journey.watchdog(w.view, true);
    let plan = null;
    for (let decision = 0; decision < 121; decision += 1) {
      w.advance(10);
      w.setPlayer({ depth: decision % 2 + 1 });
      plan = journey.watchdog(w.view, true) ?? plan;
    }
    expect(plan?.label).toContain("stage 2");
  });

  it.each(["experience", "item", "terrain", "depth"])("renews the watchdog on a meaningful %s gain", (gain) => {
    let time = 0;
    const row = `#@${",".repeat(12)}#`;
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 40000;
    if (gain !== "item") w.advance(10);
    if (gain === "experience") w.setPlayer({ exp: w.view.player().exp + 100 });
    if (gain === "item") w.setPack(["a Scroll of Magic Mapping", ...pack]);
    if (gain === "terrain") for (let x = 2; x < 10; x += 1) w.reveal({ x, y: 1 });
    if (gain === "depth") w.setPlayer({ depth: 2 });
    expect(journey.watchdog(w.view, true)).toBeNull();
    time = 60000;
    w.advance(10);
    expect(journey.watchdog(w.view, true)).toBeNull();
  });

  it("issues a different command after repeated decisions on a frozen turn", () => {
    const w = suppliedWorld({ map: ROOM, player });
    const journey = createJourney(w.terrain, undefined, undefined, () => 0);
    let plan = null;
    for (let decision = 0; decision < 6; decision += 1) plan = journey.watchdog(w.view, true) ?? plan;
    expect(plan?.step(w.view, w.act)?.code).toBe("walk");
  });

  it("does not retry a refused staircase while the game remains on the same turn", () => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player, pack: ["5 Flasks of Oil"] });
    w.moveTo({ x: 6, y: 1 });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 60000;
    expect(journey.watchdog(w.view, true)?.step(w.view, w.act)).toEqual({ code: "descend" });
    time = 75000;
    expect(journey.watchdog(w.view, true)?.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });

  it("does not turn a temporary blocked return route into a permanent earning-trip return", () => {
    const w = world({ map: ROOM, player: { ...player, depth: 0, level: 1, maxLevel: 1 }, pack, worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("descend"), w.view, null, new Set(), false, true);
    expect(journey.guarded("descend", { label: "down", step: (_view, act) => act.descend() }).step(w.view, w.act)?.code).toBe("descend");
    w.setPlayer({ depth: 1 });
    w.advance(10);
    w.setMonsters([{ grid: { x: 5, y: 1 }, race: "kobold" }]);
    journey.apply(offers("fight"), w.view, null, new Set(), false);
    w.setMonsters([]);
    w.advance(10);
    expect(journey.blocked(w.view) ?? "").not.toContain("needs town");
  });

  it("searches beyond a leashed frontier when its next probe cannot pass the leash", () => {
    const row = `#<>${".".repeat(10)}@,#`;
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player: { ...player, level: 1 }, pack: ["5 Flasks of Oil"] });
    const journey = createJourney(w.terrain);
    expect(journey.canExplore(w.view, false)).toBe(true);
    expect(journey.apply(offers("explore", "leave_level"), w.view, null, new Set(), false).map((offer) => offer.goal)).toEqual(["explore"]);
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0], false)).toEqual({ code: "walk", dir: 6 });
    expect(journey.apply(offers("explore"), w.view, null, new Set(), false, true).map((offer) => offer.goal)).toEqual(["explore"]);
  });
});

describe("round 4 unfinished level exploration", () => {
  const player = { cls: "Warrior", depth: 1, maxDepth: 1, level: 1, maxLevel: 1, hp: 38, maxHp: 38, gold: 0 };

  it.each(["turns", "time", "terrain"])("grows the stair leash with %s without a character level gain", (gain) => {
    let time = 0;
    const row = `#<@${".".repeat(50)}${",".repeat(50)}#`;
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    goals(w, journey, false, offers("rest"));
    expect(journey.leashed(w.view, { x: 14, y: 1 })).toBe(false);
    if (gain === "turns") w.advance(100);
    if (gain === "time") time = 5000;
    if (gain === "terrain") for (let x = 53; x < 93; x += 1) w.reveal({ x, y: 1 });
    goals(w, journey, false, offers("rest"));
    expect(journey.leashed(w.view, { x: 16, y: 1 })).toBe(true);
    expect(w.view.player().level).toBe(1);
    w.setPlayer({ hp: 12 });
    goals(w, journey, false, offers("rest"));
    expect(journey.leashed(w.view, { x: 14, y: 1 })).toBe(false);
  });

  it("grows the three-step arrival leash when no up staircase is known and resets it on arrival", () => {
    let time = 0;
    const w = suppliedWorld({ map: ["############", "#>@.......,#", "############"], player });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    goals(w, journey, false, offers("rest"));
    expect(journey.leashed(w.view, { x: 6, y: 1 })).toBe(false);
    time = 5000;
    goals(w, journey, false, offers("rest"));
    expect(journey.leashed(w.view, { x: 8, y: 1 })).toBe(true);
    w.setPlayer({ depth: 2 });
    goals(w, journey, false, offers("rest"));
    expect(journey.leashed(w.view, { x: 6, y: 1 })).toBe(false);
  });

  it.each(["poisoned", "cut", "blind", "confused", "afraid", "stun"])("keeps the initial leash with %s after the radius would grow", (status) => {
    let time = 0;
    const row = `#<@${".".repeat(30)},#`;
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    goals(w, journey, false, offers("rest"));
    time = 30000;
    w.setPlayer({ status: { [status]: 5 } });
    goals(w, journey, false, offers("rest"));
    expect(journey.leashed(w.view, { x: 14, y: 1 })).toBe(false);
  });

  it("explores an unfinished level after its budget expires and cancels a pending quiet refresh", () => {
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player });
    const journey = createJourney(w.terrain);
    goals(w, journey, false, offers("rest"));
    const stale = journey.guarded("leave_level", { label: "leave", step: (_view, act) => act.ascend() });
    w.advance(2000);
    expect(goals(w, journey, false, offers("explore", "leave_level"))).toEqual(["explore"]);
    expect(stale.step(w.view, w.act)).toBeNull();
    const plan = journey.guarded("explore", { label: "explore", step: (view, act) => journey.explore({ view, act } as Parameters<typeof journey.explore>[0]) });
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("keeps an exit from an unfinished level with a dangerous feeling after the message disappears", () => {
    const row = `#<@${".".repeat(30)},#`;
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player, messages: ["You feel anxious about this place."] });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("leave_level", "explore"))).toContain("leave_level");
    const plan = journey.guarded("leave_level", { label: "leave", step: () => null });
    w.setMessages([]);
    w.moveTo({ x: 1, y: 1 });
    w.advance(10);
    expect(plan.step(w.view, w.act)).toEqual({ code: "ascend" });
    w.setPlayer({ depth: 2 });
    w.advance(10);
    expect(goals(w, journey, false, offers("leave_level", "explore"))).not.toContain("leave_level");
  });

  it("walks past the initial boundary and considers the discovered down staircase", () => {
    const row = `#<${".".repeat(11)}@,,,,>#`;
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player });
    const stair = row.indexOf(">");
    const view: AgentView = { ...w.view, cell: (x, y) => {
      const cell = w.view.cell(x, y);
      return cell?.feat === FEAT.DOWN_STAIR && Math.abs(w.view.player().grid.x - x) > 1 ? { ...cell, known: false, feat: FEAT.FLOOR, passable: true } : cell;
    } };
    const journey = createJourney(w.terrain);
    const available = () => journey.apply(offers("explore", "descend", "leave_level"), view, null, new Set(), false).map((offer) => offer.goal);
    while (w.view.player().grid.x < stair - 1) {
      expect(available()).toContain("explore");
      expect(available()).not.toContain("leave_level");
      const plan = journey.guarded("explore", { label: "explore", step: (current, act) => journey.explore({ view: current, act } as Parameters<typeof journey.explore>[0]) });
      expect(plan.step(view, w.act)).toEqual({ code: "walk", dir: 6 });
      const next = { x: w.view.player().grid.x + 1, y: 1 };
      w.moveTo(next);
      w.reveal(next);
      w.advance(10);
    }
    expect(view.cell(stair, 1)?.known).toBe(true);
    expect(available()).not.toContain("descend");
    w.setPlayer({ level: 3, maxLevel: 3 });
    expect(available()).toEqual(["descend"]);
    w.moveTo({ x: stair, y: 1 });
    expect(journey.guarded("descend", { label: "down", step: (_current, act) => act.descend() }).step(view, w.act)).toEqual({ code: "descend" });
  });

  it.each([75000, 90000])("explores before a watchdog refresh or unknown consumable at %s ms", (deadline) => {
    let time = 0;
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player, pack: ["a Blue Potion"] });
    w.moveTo({ x: 1, y: 1 });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = deadline;
    w.advance(10);
    expect(journey.watchdog(w.view, true)?.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("renews the watchdog for new exploration on a smaller fresh visit without crediting the stair reversal", () => {
    let time = 0;
    const row = `#<@${".".repeat(20)}${",".repeat(20)}#`;
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player });
    let small = false;
    const view: AgentView = { ...w.view, cell: (x, y) => {
      const cell = w.view.cell(x, y);
      return small && cell !== null && x >= 10 && x < 23 ? { ...cell, known: false } : cell;
    } };
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(view, true);
    w.setPlayer({ depth: 0 });
    w.advance(10);
    time = 30000;
    journey.watchdog(view, true);
    small = true;
    w.setPlayer({ depth: 1 });
    w.advance(10);
    time = 40000;
    expect(journey.watchdog(view, true)).toBeNull();
    time = 45000;
    w.advance(10);
    expect(journey.watchdog(view, true)?.label).toBe("watchdog: re-plan");
    for (let x = 23; x < 31; x += 1) w.reveal({ x, y: 1 });
    time = 50000;
    w.advance(10);
    expect(journey.watchdog(view, true)).toBeNull();
    time = 80000;
    w.advance(10);
    expect(journey.watchdog(view, true)).toBeNull();
  });

  it("uses an escape instead of walking beside a lethal blocker", () => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player: { ...player, level: 5, maxLevel: 5 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 60000;
    w.advance(10);
    const plan = journey.watchdog(w.view, true);
    expect(plan).not.toBeNull();
    w.setMonsters([{ grid: { x: 3, y: 1 }, race: "ancient multi-hued dragon", level: 40 }]);
    expect(plan?.step(w.view, w.act)?.code).toBe("read");
  });
});

describe("corpus journey regressions", () => {
  it("keeps the DL5 shortcut's arrival pack above the actual journey return margin", () => {
    const pack = ["5 Flasks of Oil", "5 Rations of Food", "2 Wooden Torches (5000 turns)", "2 Potions of Cure Light Wounds", "a Potion of Neutralize Poison"];
    const w = world({ map: ROOM, player: { cls: "Necromancer", classFlags: ["UNLIGHT"], depth: 4, maxDepth: 4, level: 6, maxLevel: 6, hp: 29, maxHp: 29 }, pack });
    const journey = createJourney(w.terrain);
    expect(journey.dive(w.view).take).toBe(false);
    w.setPack([...pack, "a Scroll of Phase Door"]);
    expect(journey.dive(w.view).take).toBe(true);
    w.setPlayer({ depth: 5, maxDepth: 5 });
    w.advance(10);
    expect(journey.blocked(w.view)).not.toContain("needs town for Phase Door");
  });

  it("keeps a perceived pursuer in the travel guard until its existing timeout", () => {
    const w = suppliedWorld({ map: ROOM, monsters: [{ grid: { x: 4, y: 1 }, race: "soldier" }] });
    const journey = createJourney(w.terrain);
    journey.dive(w.view);
    w.setMonsters([]);
    w.advance(10);
    journey.dive(w.view);
    expect(journey.safeDelay(w.view)).toBe(false);
    w.advance(101);
    journey.dive(w.view);
    expect(journey.safeDelay(w.view)).toBe(true);
  });

  it("walks toward another frontier when a sleeping creature occupies the nearest frontier one step away", () => {
    const w = suppliedWorld({ map: ["########", "#,..@.,#", "########"], monsters: [{ grid: { x: 5, y: 1 }, asleep: true, race: "kobold" }] });
    const journey = createJourney(w.terrain);
    expect(journey.canExplore(w.view, true)).toBe(true);
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0], true)).toEqual({ code: "walk", dir: 4 });
  });

  it("replaces a retained frontier when a creature blocks it between plans", () => {
    const w = suppliedWorld({ map: ["########", "#,..@.,#", "########"] });
    const journey = createJourney(w.terrain);
    const ctx = { view: w.view, act: w.act } as Parameters<typeof journey.explore>[0];
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 6 });
    w.advance(10);
    w.setMonsters([{ grid: { x: 5, y: 1 }, asleep: true, race: "kobold" }]);
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 4 });
    w.moveTo({ x: 3, y: 1 });
    w.setMonsters([]);
    w.advance(10);
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 4 });
  });

  it("keeps its exploration frontier when another becomes closer between commands", () => {
    const w = suppliedWorld({ map: ["###########", "#,....@..,#", "###########"] });
    const journey = createJourney(w.terrain);
    const ctx = { view: w.view, act: w.act } as Parameters<typeof journey.explore>[0];
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 4, y: 1 });
    w.advance(10);
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 6 });
  });

  it("keeps a supply return through a shallower early-dive level", () => {
    const w = world({ map: ROOM, player: { cls: "Warrior", depth: 4, maxDepth: 4, hp: 60, maxHp: 60 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Flasks of Oil", "2 Rations of Food", "2 Wooden Torches (5000 turns)", "a Potion of Neutralize Poison"] });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 1, y: 1 });
    expect(goals(w, journey, false, offers("leave_level"))).toEqual(["leave_level"]);
    expect(journey.guarded("leave_level", { label: "return", step: () => null }).step(w.view, w.act)).toEqual({ code: "ascend" });
    w.advance(10);
    w.setPlayer({ depth: 3 });
    w.moveTo({ x: 6, y: 1 });
    expect(journey.refreshReturn(w.view)).toBe(false);
    expect(goals(w, journey, false, offers("descend", "leave_level", "explore"))).not.toContain("descend");
    expect(journey.guarded("descend", { label: "down", step: (_view, act) => act.descend() }).step(w.view, w.act)).toBeNull();
    expect(journey.blocked(w.view)).toContain("ranks town for healing");
  });

  it("exhausts a repeatedly visited frontier across plans and reopens it when terrain changes", () => {
    const w = suppliedWorld({ map: ["########", "#<.@.,,#", "########"] });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 4, y: 1 });
    for (let visit = 0; visit < 2; visit += 1) {
      const ctx = { view: w.view, act: w.act, progress: newProgress(1) } as Parameters<typeof journey.explore>[0];
      expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 6 });
      w.advance(10);
    }
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0], true)).toBeNull();
    expect(journey.canExplore(w.view, true)).toBe(false);
    w.reveal({ x: 5, y: 1 });
    expect(journey.canExplore(w.view, true)).toBe(true);
    w.setPlayer({ depth: 2 });
    expect(journey.canExplore(w.view, true)).toBe(true);
  });

  it("keeps transit through an exhausted frontier available for a checked stair route", () => {
    const w = suppliedWorld({ map: ["#########", "#<.@.,.>#", "#########"] });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 4, y: 1 });
    for (let visit = 0; visit < 3; visit += 1) {
      journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0], true);
      w.advance(10);
    }
    expect(journey.checkedRoute(w.view, [{ x: 1, y: 1 }])).not.toBeNull();
  });
});

function offers(...goals: Goal[]): Offer[] {
  return goals.map((goal) => ({ goal, criteria: goal, risk: 0.02 }));
}

function goals(w: ReturnType<typeof world>, journey = createJourney(w.terrain), recalling = false, base = offers("explore", "descend", "recall_town", "wait", "rest", "fight")) {
  return journey.apply(base, w.view, null, new Set(), recalling).map((offer) => offer.goal);
}

describe("journey descent clock", () => {
  it("keeps the overall schedule through new depths and town and resets it on a new character", () => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player: { depth: 1 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.schedule(w.view);
    time = 8 * 60000;
    w.advance(10);
    w.setPlayer({ depth: 2 });
    expect(journey.depthMinutes(w.view)).toBe(0);
    expect(journey.schedule(w.view)).toMatchObject({ minutes: 8, stage: 1 });
    w.setPlayer({ depth: 0 });
    expect(journey.schedule(w.view)).toMatchObject({ minutes: 8, stage: 2 });
    const fresh = suppliedWorld({ map: ROOM, player: { depth: 1 } });
    expect(journey.schedule(fresh.view)).toMatchObject({ minutes: 0, stage: 0 });
  });

  it("takes a stocked overdue dive at the recovery floor before the ordinary HP gate", () => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", depth: 5, maxDepth: 5, level: 7, maxLevel: 7, hp: 38, maxHp: 38 }, pack: ["6 Flasks of Oil"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    expect(journey.dive(w.view).allowed).toBe(true);
    time = 18 * 60000;
    w.advance(10);
    expect(journey.dive(w.view).take).toBe(true);
    expect(goals(w, journey, false, offers("descend", "explore", "leave_level"))).toEqual(["descend"]);
  });

  it("retains an affordable town reserve after the schedule exceeds persona slack", () => {
    let time = 0;
    const w = world({ map: ROOM, player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 5, maxLevel: 5, hp: 38, maxHp: 38, gold: 500 }, pack: ["4 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.dive(w.view);
    time = 4 * 60000;
    w.advance(10);
    expect(journey.dive(w.view).allowed).toBe(false);
    time = 7 * 60000;
    expect(journey.dive(w.view).take).toBe(false);
    w.setPack(["5 Potions of Cure Light Wounds", "5 Scrolls of Phase Door", "4 Rations of Food", "2 Wooden Torches (5000 turns)", "6 Flasks of Oil"]);
    expect(journey.dive(w.view).take).toBe(true);
    w.moveTo({ x: 6, y: 1 });
    expect(journey.guarded("descend", { label: "down", step: (_view, act) => act.descend() }).step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it("prefers recovery while an overdue character remains hurt", () => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player: { depth: 3, level: 6, maxLevel: 6, hp: 47, maxHp: 60 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.dive(w.view);
    time = 30 * 60000;
    w.advance(10);
    w.setPlayer({ hp: 47 });
    expect(journey.dive(w.view).due).toBe(false);
    time += 15001;
    expect(journey.dive(w.view).due).toBe(false);
    w.setPlayer({ hp: 60 });
    expect(journey.dive(w.view).take).toBe(true);
  });

  it.each(["status", "hurt", "route", "danger"])("keeps immediate %s safety when far behind schedule", (missing) => {
    let time = 0;
    const w = world({ map: missing === "route" ? ["########", "#<@.#.>#", "########"] : ROOM, player: { cls: "Warrior", depth: 1, level: 5, maxLevel: 5, hp: 38, maxHp: 38, gold: 500 }, pack: ["4 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    if (missing === "status") w.setPlayer({ status: { confused: 5 } });
    if (missing === "hurt") w.setPlayer({ hp: 10 });
    const journey = createJourney(w.terrain, missing === "danger" ? () => true : undefined, undefined, () => time);
    journey.dive(w.view);
    time = 30 * 60000;
    w.advance(10);
    expect(journey.dive(w.view).take).toBe(false);
    expect(goals(w, journey, false, offers("descend", "explore"))).not.toEqual(["descend"]);
  });

  it("walks back to a leashed frontier after a phase leaves the character outside the leash", () => {
    const row = `#<${".".repeat(28)}@.........#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, `#####,${"#".repeat(row.length - 6)}`, wall], player: { cls: "Warrior", depth: 3, maxDepth: 3, level: 4, maxLevel: 4, hp: 53, maxHp: 53 } });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("explore"))).toContain("explore");
    expect(journey.leashed(w.view, w.at())).toBe(false);
    expect(journey.searching(w.view)).toBe(false);
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0])).toEqual({ code: "walk", dir: 4 });
  });

  it("opens a closed door on the exploration route without depending on easy alter", () => {
    const w = suppliedWorld({ map: ["########", "#<.@+.,#", "########"] });
    const journey = createJourney(w.terrain);
    goals(w, journey, false, offers("explore"));
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0], true)).toEqual({ code: "open", dir: 6 });
  });

  it("tries another unknown square after a probe passes no game time and forgets probes on a new floor", () => {
    const w = suppliedWorld({ map: ["#######", "#<.@,,#", "###,###", "#######"] });
    const journey = createJourney(w.terrain);
    const ctx = { view: w.view, act: w.act } as Parameters<typeof journey.explore>[0];
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 2 });
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 6 });
    expect(journey.canExplore(w.view, true)).toBe(false);
    w.setPlayer({ depth: 2 });
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 2 });
  });

  it("keeps a stationary gaze excluded when it leaves sight and clears it when the square is seen empty", () => {
    const eye = { grid: { x: 5, y: 1 }, race: "floating eye", raceFlags: ["NEVER_MOVE"] };
    const w = suppliedWorld({ map: ["##########", "#<@.....,#", "##########"], monsters: [eye] });
    const journey = createJourney(w.terrain);
    const cell = w.view.cell;
    let hidden = false;
    const view: AgentView = { ...w.view, cell: (x, y) => {
      const at = cell(x, y);
      return at !== null && x === eye.grid.x && y === eye.grid.y ? { ...at, inView: !hidden } : at;
    } };
    expect(journey.canExplore(view, true)).toBe(false);
    w.setMonsters([]);
    hidden = true;
    w.advance(10);
    expect(journey.canExplore(view, true)).toBe(false);
    expect(journey.checkedRoute(view, [{ x: 8, y: 1 }])).toBeNull();
    hidden = false;
    invalidateHazards();
    expect(journey.canExplore(view, true)).toBe(true);
  });

  it("starts at first descent, survives refresh trips and resets only on a depth gain or new character", () => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player: { depth: 0 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    expect(journey.depthMinutes(w.view)).toBe(0);
    time = 600000;
    w.setPlayer({ depth: 1 });
    expect(journey.depthMinutes(w.view)).toBe(0);
    time += 120000;
    expect(journey.depthMinutes(w.view)).toBe(2);
    w.setPlayer({ depth: 0 });
    w.advance(10);
    journey.depthMinutes(w.view);
    w.setPlayer({ depth: 1 });
    expect(journey.depthMinutes(w.view)).toBe(2);
    w.setPlayer({ depth: 2 });
    expect(journey.depthMinutes(w.view)).toBe(0);
    time += 120000;
    expect(journey.depthMinutes(w.view)).toBe(2);
    const fresh = suppliedWorld({ map: ROOM, player: { depth: 1 } });
    expect(journey.depthMinutes(fresh.view)).toBe(0);
  });

  it("does not log a relaxation for capacity that is already met", () => {
    let time = 0;
    const logged: string[] = [];
    const w = suppliedWorld({ map: ROOM, player: { depth: 5, level: 7, maxLevel: 7 }, pack: ["a Scroll of Word of Recall", "6 Flasks of Oil"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time, (line) => logged.push(line));
    expect(goals(w, journey)).toEqual(["descend"]);
    time += 120000;
    expect(goals(w, journey)).toEqual(["descend"]);
    expect(goals(w, journey)).toEqual(["descend"]);
    expect(logged.filter((line) => line.startsWith("descent gate relaxed"))).toHaveLength(0);
  });
});

describe("depth-preserving refreshes", () => {
  it("offers up, returns down before combat and preserves depth and the clock through three refreshes", () => {
    let time = 0;
    const w = suppliedWorld({ map: ROOM, player: { depth: 3, maxDepth: 3, level: 3, maxLevel: 3 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.depthMinutes(w.view);
    for (let cycle = 0; cycle < 3; cycle += 1) {
      w.moveTo({ x: 1, y: 1 });
      expect(goals(w, journey, false, offers("leave_level"))).toContain("leave_level");
      expect(journey.exitWay(w.view)).toBe("up");
      const up = journey.guarded("leave_level", { label: "refresh", step: () => null });
      expect(up.step(w.view, w.act)).toEqual({ code: "ascend" });
      w.advance(10);
      w.setPlayer({ depth: 2 });
      w.moveTo({ x: 6, y: 1 });
      w.setMonsters([{ grid: { x: 5, y: 1 }, race: "kobold" }]);
      expect(goals(w, journey, false, offers("fight", "explore", "leave_level"))).toEqual(["descend"]);
      expect(journey.guarded("descend", { label: "return", step: () => null }).step(w.view, w.act)).toEqual({ code: "descend" });
      w.advance(10);
      w.setPlayer({ depth: 3 });
      w.setMonsters([]);
      goals(w, journey, false, offers("explore"));
      time += 60000;
      expect(journey.depthMinutes(w.view)).toBeCloseTo(cycle + 1);
    }
    w.moveTo({ x: 1, y: 1 });
    expect(goals(w, journey, false, offers("leave_level"))).not.toContain("leave_level");
    expect(journey.guarded("leave_level", { label: "refresh", step: () => null }).step(w.view, w.act)).toBeNull();
    expect(w.view.player().depth).toBe(3);
    expect(journey.depthMinutes(w.view)).toBe(3);
    w.setPlayer({ depth: 0 });
    time += 60000;
    expect(journey.depthMinutes(w.view)).toBe(4);
    w.setPlayer({ depth: 3 });
    expect(journey.depthMinutes(w.view)).toBe(4);
    w.setPlayer({ depth: 4 });
    expect(journey.depthMinutes(w.view)).toBe(0);
  });

  it.each(["hurt", "unprepared", "resupply"])("retains the existing %s retreat rules", (reason) => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 3, maxDepth: 3 } });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 1, y: 1 });
    goals(w, journey, false, offers("leave_level"));
    expect(journey.guarded("leave_level", { label: "refresh", step: () => null }).step(w.view, w.act)).toEqual({ code: "ascend" });
    w.advance(10);
    w.setPlayer({ depth: 2, ...(reason === "hurt" ? { hp: 59 } : reason === "unprepared" ? { level: 1, maxLevel: 1 } : {}) });
    if (reason === "resupply") w.setPack([]);
    w.moveTo({ x: 6, y: 1 });
    expect(journey.refreshReturn(w.view)).toBe(false);
  });

  it("does not offer a second refresh ascent when connected stairs are absent", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 3, maxDepth: 3 } });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 1, y: 1 });
    goals(w, journey, false, offers("leave_level"));
    journey.guarded("leave_level", { label: "refresh", step: () => null }).step(w.view, w.act);
    w.advance(10);
    w.setPlayer({ depth: 2 });
    w.moveTo({ x: 2, y: 1 });
    expect(journey.refreshReturn(w.view)).toBe(false);
    expect(goals(w, journey, false, offers("leave_level", "explore"))).not.toContain("leave_level");
    expect(journey.exitWay(w.view)).toBe("down");
  });

  it("makes the planner descend before detection, exploration or a visible opponent", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 3, maxDepth: 3 } });
    w.moveTo({ x: 1, y: 1 });
    const planner = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false });
    const q = planner.ask(w.view);
    if ("handBack" in q) throw new Error(q.handBack);
    const context = { ...q.context, offers: offers("leave_level") };
    const choice = planner.choose({ goal: { type: "choice", choice: "leave_level", confidence: 1, probabilities: { leave_level: 1 } } }, context, w.view);
    if (!("plan" in choice)) throw new Error(choice.handBack);
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "ascend" });
    w.advance(10);
    w.setPlayer({ depth: 2 });
    w.moveTo({ x: 6, y: 1 });
    w.setMonsters([{ grid: { x: 5, y: 1 }, race: "kobold" }]);
    const next = planner.ask(w.view);
    expect("reflex" in next && next.context.offers.map((offer) => offer.goal)).toEqual(["descend"]);
    if (!("reflex" in next)) throw new Error("The refresh did not return immediately.");
    expect(next.plan.step(w.view, w.act)).toEqual({ code: "descend" });
  });
});

describe("exploration obstacles", () => {
  it("approaches rubble from several squares away before tunnelling", () => {
    const w = suppliedWorld({ map: ["#########", "#<.@..%,#", "#########"] });
    const journey = createJourney(w.terrain);
    const ctx = { view: w.view, act: w.act } as Parameters<typeof journey.explore>[0];
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 5, y: 1 });
    w.advance(20);
    expect(journey.explore(ctx, true)).toEqual({ code: "tunnel", dir: 6 });
  });

  it("tunnels a known jammed door without first trying open", () => {
    const w = suppliedWorld({ map: ["########", "#<.@+.,#", "########"] });
    const journey = createJourney({ ...w.terrain, isJammedDoor: (feat) => feat === FEAT.DOOR_CLOSED });
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0], true)).toEqual({ code: "tunnel", dir: 6 });
  });
  it.each(["+", "%"])("blocks a refused %s for the level, explores elsewhere and forgets it on departure", (glyph) => {
    const w = suppliedWorld({ map: ["########", "#<.@" + glyph + ".,#", "########"] });
    const journey = createJourney(w.terrain);
    const ctx = { view: w.view, act: w.act } as Parameters<typeof journey.explore>[0];
    const code = glyph === "+" ? "open" : "tunnel";
    expect(journey.explore(ctx, true)).toEqual({ code, dir: 6 });
    expect(journey.explore(ctx, true)).toBeNull();
    w.setPlayer({ depth: 2 });
    w.advance(10);
    expect(journey.explore(ctx, true)).toEqual({ code, dir: 6 });
  });

  it("retries a locked door with open and stops after three failed batches", () => {
    const w = suppliedWorld({ map: ["########", "#<.@+.,#", "########"] });
    const journey = createJourney(w.terrain);
    const ctx = { view: w.view, act: w.act } as Parameters<typeof journey.explore>[0];
    for (let batch = 0; batch < 3; batch += 1) {
      expect(journey.explore(ctx, true)).toEqual({ code: "open", dir: 6 });
      w.advance(100);
      w.setMessages(["You failed to pick the lock."]);
    }
    expect(journey.explore(ctx, true)).toBeNull();
  });

  it("tunnels a door reported stuck instead of opening it again", () => {
    const w = suppliedWorld({ map: ["########", "#<.@+.,#", "########"] });
    const journey = createJourney(w.terrain);
    const ctx = { view: w.view, act: w.act } as Parameters<typeof journey.explore>[0];
    expect(journey.explore(ctx, true)?.code).toBe("open");
    w.setMessages(["The door appears to be stuck."]);
    expect(journey.explore(ctx, true)).toEqual({ code: "tunnel", dir: 6 });
    expect(journey.explore(ctx, true)).toBeNull();
  });

  it("opens a diagonal door with its diagonal direction", () => {
    const w = suppliedWorld({ map: ["#######", "#<.@###", "####+.#", "#####,#", "#######"] });
    const journey = createJourney(w.terrain);
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0], true)).toEqual({ code: "open", dir: 3 });
  });

  it("takes another frontier after a door refuses the command", () => {
    const w = suppliedWorld({ map: ["########", "#<.@+,##", "###.####", "###.####", "###,####", "########"] });
    const journey = createJourney(w.terrain);
    const ctx = { view: w.view, act: w.act } as Parameters<typeof journey.explore>[0];
    expect(journey.explore(ctx, true)).toEqual({ code: "open", dir: 6 });
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 2 });
    w.advance(10);
    expect(journey.explore(ctx, true)).toEqual({ code: "walk", dir: 2 });
  });
});

describe("journey offer and execution guards", () => {
  it("routes the weak Blackguard refresh up instead of taking a nearer down staircase", () => {
    const w = suppliedWorld({ map: ["##########", "#<....@>.#", "##########"], player: { cls: "Blackguard", depth: 1, maxDepth: 1, level: 1, maxLevel: 1, hp: 21, maxHp: 21 } });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("leave_level"))).toEqual(["leave_level"]);
    expect(journey.exitWay(w.view)).toBe("up");
    const plan = journey.guarded("leave_level", { label: "refresh", step: (_view, act) => act.descend() });
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
    w.moveTo({ x: 1, y: 1 });
    expect(plan.step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it("allows the weak Blackguard to descend from town without a shopping trip", () => {
    const w = suppliedWorld({ map: ["########", "#.@...>#", "########"], player: { cls: "Blackguard", depth: 0, maxDepth: 1, level: 1, maxLevel: 1, hp: 21, maxHp: 21, gold: 0 } });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("descend"))).toEqual(["descend"]);
    w.moveTo({ x: 6, y: 1 });
    const plan = journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() });
    expect(plan.step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it.each([false, true])("blocks poisoned town departures even with wider choices %s", (widen) => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 0, hp: 20, maxHp: 20, gold: 0 } });
    const journey = createJourney(w.terrain);
    expect(journey.apply(offers("descend"), w.view, null, new Set(), false, widen).map((offer) => offer.goal)).toContain("descend");
    const plan = journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() });
    w.setPlayer({ status: { poisoned: 10 } });
    expect(plan.step(w.view, w.act)).toBeNull();
    expect(journey.apply(offers("descend"), w.view, null, new Set(), false, widen).map((offer) => offer.goal)).not.toContain("descend");
  });

  it("starts another earning trip when wider choices permit an unready town departure", () => {
    const w = world({ map: ["###########", "#><@.....,#", "###########"], player: { depth: 0, maxDepth: 0, hp: 20, maxHp: 20, gold: 0 }, pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("descend"), w.view, null, new Set(), false);
    journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() }).step(w.view, w.act);
    w.setPlayer({ depth: 1, maxDepth: 1 });
    w.moveTo({ x: 2, y: 1 });
    journey.apply(offers("explore"), w.view, null, new Set(), false);
    w.setPlayer({ depth: 0 });
    w.moveTo({ x: 3, y: 1 });
    expect(journey.apply(offers("descend"), w.view, null, new Set(), false).map((o) => o.goal)).not.toContain("descend");
    expect(journey.apply(offers("descend"), w.view, null, new Set(), false, true).map((o) => o.goal)).toContain("descend");
    const down = journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() });
    expect(down.step(w.view, w.act)).toEqual({ code: "descend" });
    w.setPlayer({ depth: 1, maxDepth: 1 });
    w.moveTo({ x: 2, y: 1 });
    expect(journey.apply(offers("explore"), w.view, null, new Set(), false).map((o) => o.goal)).toContain("explore");
    expect(journey.blocked(w.view) ?? "").not.toContain("needs town");
  });
  const breeders = [5, 6, 7].map((x, index) => ({ grid: { x, y: 1 }, race: index === 2 ? "giant white mouse" : "white worm mass", raceFlags: ["MULTIPLY"] }));

  it("follows a breeder exit to the stairs across repeated decisions with the breeders still visible", () => {
    const w = suppliedWorld({ map: ["#############", "#<....@.....#", "#############"], player: { level: 4 }, monsters: [9, 10, 11].map((x) => ({ grid: { x, y: 1 }, raceFlags: ["MULTIPLY"] })) });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("leave_level", "explore"))).toContain("leave_level");
    const plan = journey.guarded("leave_level", { label: "leave", step: () => null });
    for (let x = 6; x > 1; x -= 1) {
      expect(journey.exitWay(w.view)).toBe("up");
      expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
      w.moveTo({ x: x - 1, y: 1 });
      w.advance(10);
      expect(goals(w, journey, false, offers("leave_level", "explore"))).toContain("leave_level");
    }
    expect(plan.step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it("offers only breeder exits that its command guard can execute", () => {
    const w = suppliedWorld({ map: ["##########", "#<@......#", "##########"], player: { level: 4, hp: 45, maxHp: 45 }, monsters: [...breeders, { grid: { x: 1, y: 1 }, race: "soldier", level: 10 }] });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("leave_level", "explore"))).not.toContain("leave_level");
    expect(journey.exitWay(w.view)).toBeNull();
    expect(journey.exitFailure()).toContain("blocked");
  });

  it("keeps the young Mage's aggregate breeder exit after sight and mana change", () => {
    const w = suppliedWorld({ map: ["##########", "#<@......#", "##########"], player: { cls: "Mage", level: 2, hp: 16, maxHp: 16, sp: 0, maxSp: 4 }, monsters: breeders });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey)).not.toEqual(expect.arrayContaining(["fight", "rest", "explore", "descend"]));
    expect(journey.breederExit(w.view)).toBe(true);
    w.setMonsters([]);
    w.setPlayer({ level: 6, sp: 4 });
    expect(goals(w, journey)).toContain("leave_level");
    expect(goals(w, journey)).not.toContain("rest");
    const rest = journey.guarded("rest", { label: "rest", step: (_view, act) => act.rest() });
    expect(rest.step(w.view, w.act)).toBeNull();
    w.setPlayer({ depth: 2 });
    expect(journey.breederExit(w.view)).toBe(false);
  });

  it("uses the clearing forecast at both level five and level six", () => {
    const w = suppliedWorld({ map: ["##########", "#<@......#", "##########"], player: { level: 5 }, monsters: breeders.map((monster, index) => ({ ...monster, asleep: index === 2 })) });
    const journey = createJourney(w.terrain);
    expect(journey.breederExit(w.view)).toBe(true);
    w.setPlayer({ level: 6 });
    w.setMonsters(breeders);
    expect(journey.breederExit(w.view)).toBe(true);
    w.setPlayer({ level: 5 });
    expect(journey.breederExit(w.view)).toBe(true);
  });

  it("routes guarded breeder exploration with the journey terrain when no staircase is known", () => {
    const w = suppliedWorld({ map: ["############", "#.@.....,,, #", "############"], player: { level: 2, hp: 36, maxHp: 36 }, monsters: breeders });
    const journey = createJourney(w.terrain);
    expect(journey.breederExit(w.view)).toBe(true);
    w.setMonsters([]);
    const plan = journey.guarded("explore", { label: "search", step: (view, act) => journey.explore({ view, act }) });
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("searches on foot for a staircase on a marked breeder level with none known", () => {
    /* Record shape: the breeders left sight, no down staircase was known, and explore was the only offer. */
    const w = suppliedWorld({ map: ["##########", "#.@,,,,,,#", "##########"], player: { level: 2, hp: 36, maxHp: 36 }, monsters: breeders });
    const journey = createJourney(w.terrain);
    expect(journey.breederExit(w.view)).toBe(true);
    w.setMonsters([]);
    expect(journey.searching(w.view)).toBe(true);
    const out = journey.apply(offers("explore"), w.view, null, new Set(), false);
    expect(out.map((offer) => offer.goal)).toEqual(["explore"]);
    expect(out[0]?.criteria).toContain("breeders behind");
  });

  it("searches past the leash for the way down once a ready level knows no down staircase", () => {
    const row = `#<@${".".repeat(27)}${",".repeat(7)}#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Warrior", level: 3, maxLevel: 3, hp: 54, maxHp: 54 } });
    const journey = createJourney(w.terrain);
    expect(journey.searching(w.view)).toBe(true);
    const out = journey.apply(offers("explore", "rest", "wait"), w.view, null, new Set(), false);
    expect(out.find((offer) => offer.goal === "explore")?.criteria).toContain("staircase onward");
  });

  it("explores past the leash instead of climbing when levels persist and the next depth is not yet earned", () => {
    /* Record shape: a Rogue on level 2, ready for it but not for level 3, with the up stairs out of the leash and leave_level as the only offer. */
    const row = `#<${".".repeat(27)}@...${",".repeat(5)}#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Rogue", depth: 3, maxDepth: 3, level: 3, maxLevel: 3, hp: 38, maxHp: 38 } });
    const persisting = createJourney(w.terrain, undefined, () => true);
    expect(persisting.searching(w.view)).toBe(true);
    const out = persisting.apply(offers("explore", "leave_level", "rest"), w.view, null, new Set(), false);
    expect(out.map((offer) => offer.goal)).toContain("explore");
    expect(out.map((offer) => offer.goal)).not.toContain("leave_level");
    expect(out.find((offer) => offer.goal === "explore")?.criteria).toContain("persistent levels");
    const fresh = createJourney(w.terrain);
    expect(fresh.searching(w.view)).toBe(true);
    expect(goals(w, fresh, false, offers("explore", "leave_level", "rest"))).not.toContain("leave_level");
  });

  it("still climbs from a persistent level when hurt", () => {
    const row = `#<${".".repeat(27)}@...${",".repeat(5)}#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Rogue", depth: 2, maxDepth: 2, level: 3, maxLevel: 3, hp: 10, maxHp: 38 } });
    const journey = createJourney(w.terrain, undefined, () => true);
    expect(journey.searching(w.view)).toBe(false);
    expect(goals(w, journey, false, offers("explore", "leave_level", "rest"))).toContain("leave_level");
  });

  it("trains on level 1 but stops after an unseen hit, when ready to go on, or for ground it cannot reach", () => {
    const row = `#<${".".repeat(27)}@...${",".repeat(5)}#`;
    const wall = "#".repeat(row.length);
    const player = { cls: "Rogue", depth: 3, maxDepth: 3, level: 3, maxLevel: 3, hp: 38, maxHp: 38 };
    const first = suppliedWorld({ map: [wall, row, wall], player: { ...player, depth: 1, maxDepth: 1, level: 1, maxLevel: 1 } });
    expect(createJourney(first.terrain, undefined, () => true).searching(first.view)).toBe(true);
    const hit = suppliedWorld({ map: [wall, row, wall], player });
    expect(createJourney(hit.terrain, () => true, () => true).searching(hit.view)).toBe(false);
    const long = `#<${".".repeat(40)}@...${",".repeat(5)}#`;
    const ready = suppliedWorld({ map: ["#".repeat(long.length), long, "#".repeat(long.length)], player: { ...player, level: 8, maxLevel: 8, hp: 60, maxHp: 60 } });
    const onward = createJourney(ready.terrain, undefined, () => true).apply(offers("explore", "rest"), ready.view, null, new Set(), false);
    expect(onward.find((offer) => offer.goal === "explore")?.criteria).toContain("staircase onward");
    const walled = `#<${".".repeat(27)}@..#.${",".repeat(4)}#`;
    const cut = suppliedWorld({ map: [wall, walled, wall], player });
    const journey = createJourney(cut.terrain, undefined, () => true);
    expect(journey.searching(cut.view)).toBe(false);
    expect(goals(cut, journey, false, offers("leave_level", "rest"))).toContain("leave_level");
  });

  it("reads persistent levels from the birth options", () => {
    const row = `#<${".".repeat(27)}@...${",".repeat(5)}#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Rogue", depth: 3, maxDepth: 3, level: 3, maxLevel: 3, hp: 38, maxHp: 38 } });
    const ask = (persist: boolean) => {
      const planner = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => undefined, birthOptions: () => [{ name: "birth_levels_persist", value: persist }] });
      const q = planner.ask(w.view);
      return "context" in q ? q.context.offers.find((offer) => offer.goal === "explore")?.criteria ?? "" : "";
    };
    expect(ask(true)).toContain("persistent levels");
    expect(ask(false)).not.toContain("persistent levels");
  });

  it("keeps the stair search to the leash when hurt or a dangerous creature is in sight", () => {
    const row = `#<@${".".repeat(27)}${",".repeat(7)}#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Warrior", level: 3, maxLevel: 3, hp: 54, maxHp: 54 } });
    const journey = createJourney(w.terrain);
    expect(journey.searching(w.view)).toBe(true);
    w.setMonsters([{ grid: { x: 27, y: 1 }, race: "ancient multi-hued dragon", level: 40 }]);
    expect(journey.searching(w.view)).toBe(false);
    w.setMonsters([]);
    w.setPlayer({ hp: 18 });
    expect(journey.searching(w.view)).toBe(false);
  });

  it("does not re-offer a far explore when a hurt character is already past the leash and the offers widen", () => {
    /* StairLeash at level 3 is 18; a long corridor puts the character 20 steps past it with the up
     * stairs at the far end and 30 percent HP. The widen path is the safety net when the model has
     * nothing else, but a hurt character past the leash should head back toward known stairs or
     * rest, not be sent further out. */
    const known = ".".repeat(37);
    const farFloor = ".".repeat(19);
    const row = "#<" + known + "@" + farFloor + ",".repeat(5) + "#";
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Warrior", level: 3, maxLevel: 3, hp: 18, maxHp: 60 } });
    const journey = createJourney(w.terrain);
    /* Sanity: the character is past the leash and not in search. */
    expect(journey.leashed(w.view, w.view.player().grid)).toBe(false);
    expect(journey.searching(w.view)).toBe(false);
    /* Simulate the widen path in goals.ts: same widen=true the planner uses when no offers are produced. */
    const out = journey.apply(offers("explore", "rest", "leave_level", "wait"), w.view, null, new Set(), false, true);
    expect(out.map((offer) => offer.goal)).not.toContain("explore");
    /* A hurt character should be steered toward rest (or a leave_level toward the known up stairs). */
    expect(out.map((offer) => offer.goal)).toEqual(expect.arrayContaining(["rest"]));
  });

  it("offers the descent and the exit once a ready level knows a down staircase", () => {
    const row = `#<@${".".repeat(27)}>#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Warrior", level: 3, maxLevel: 3, hp: 54, maxHp: 54 } });
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("explore", "descend", "leave_level"), w.view, null, new Set(), false);
    expect(out.map((offer) => offer.goal)).toEqual(["descend"]);
  });

  it("walks the stair search to a down staircase it had not seen, then offers the descent and the exit", () => {
    /* Up stairs left, down stairs right, and no leashed frontier. The down staircase is
     * outside the character's knowledge until the search reaches it, as on a fresh level. */
    const row = `#<@${".".repeat(20)}${",".repeat(6)}>#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Warrior", level: 3, maxLevel: 3, hp: 54, maxHp: 54 } });
    const stair = row.indexOf(">");
    const unseen: AgentView = { ...w.view, cell: (x, y) => {
      const cell = w.view.cell(x, y);
      if (cell === null || cell.feat !== FEAT.DOWN_STAIR) return cell;
      const near = Math.abs(w.view.player().grid.x - x) <= 1 && Math.abs(w.view.player().grid.y - y) <= 1;
      return near ? cell : { ...cell, known: false, feat: FEAT.FLOOR, passable: true };
    } };
    const journey = createJourney(w.terrain);
    const ctx = { view: unseen, act: w.act, terrain: w.terrain, cfg: defaultCfg(), progress: newProgress(1), log: () => {} };
    expect(journey.searching(unseen)).toBe(true);
    for (let step = 0; step < 60 && w.view.player().grid.x < stair - 1; step += 1) {
      const command = journey.explore(ctx);
      if (command === null || command.code !== "walk") break;
      const dir = KEYPAD[(command as { dir?: number }).dir ?? 0];
      if (dir === undefined) break;
      w.moveTo({ x: w.view.player().grid.x + dir[0], y: w.view.player().grid.y + dir[1] });
      const at = w.view.player().grid;
      for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) w.reveal({ x: at.x + dx, y: at.y + dy });
    }
    expect(w.view.player().grid.x).toBe(stair - 1);
    const out = journey.apply(offers("explore", "descend", "leave_level"), unseen, null, new Set(), false);
    expect(out.map((offer) => offer.goal)).toEqual(["descend"]);
  });

  it("keeps its chosen breeder staircase until arrival even when readiness changes", () => {
    const w = suppliedWorld({ map: ["###########", "#<.....@.>#", "###########"], player: { depth: 2, maxDepth: 2, level: 2, maxLevel: 2, hp: 26, maxHp: 26 }, monsters: breeders });
    const journey = createJourney(w.terrain);
    expect(journey.breederExit(w.view)).toBe(true);
    w.setMonsters([]);
    expect(journey.exitWay(w.view)).toBe("down");
    w.setPlayer({ level: 6, maxLevel: 6, hp: 60, maxHp: 60 });
    expect(journey.exitWay(w.view)).toBe("down");
    w.moveTo({ x: 9, y: 1 });
    const plan = journey.guarded("leave_level", { label: "leave", step: () => null });
    expect(plan.step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it("forgets a chosen trip home once the character stands in town", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 2, maxDepth: 2 } });
    const journey = createJourney(w.terrain);
    journey.apply(offers("explore"), w.view, null, new Set(), false, false, "the pack is short");
    w.setPlayer({ depth: 0 });
    expect(journey.apply(offers("explore", "wait"), w.view, null, new Set(), false).map((offer) => offer.goal)).toContain("explore");
  });

  it("keeps a stocked level 3 Blackguard free to descend after an early restock choice", () => {
    const w = suppliedWorld({ map: ["############", "#.@>....,,,#", "############"], player: { cls: "Blackguard", depth: 1, maxDepth: 1, level: 3, maxLevel: 3, hp: 38, maxHp: 38, sp: 0, maxSp: 4, gold: 71 } });
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("explore", "descend", "fight"), w.view, null, new Set(), false, false, "a restock it chose before supplies ran low");
    expect(out.map((offer) => offer.goal)).toContain("descend");
    expect(out.map((offer) => offer.goal)).toEqual(["descend"]);
    expect(journey.blocked(w.view)).toBeNull();
  });

  it.each([1, 6])("searches on foot at depth %i when a supply return has no known up staircase", (depth) => {
    const w = suppliedWorld({ map: ["############", "#.@>....,,,#", "############"], player: { cls: "Blackguard", depth, maxDepth: depth, level: 3, maxLevel: 3, hp: 38, maxHp: 38, sp: 0, maxSp: 4, gold: 71 } });
    w.setPack(["a Ration of Food", "2 Wooden Torches (5000 turns)", "a Scroll of Word of Recall"]);
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("explore", "descend", "fight"), w.view, null, new Set(), false, false, "a restock it chose before supplies ran low");
    expect(journey.searching(w.view)).toBe(true);
    expect(out.map((offer) => offer.goal)).toContain("explore");
    expect(out.find((offer) => offer.goal === "explore")?.criteria).toContain("up stairs");
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0])).toEqual({ code: "walk", dir: 6 });
  });

  it("searches for a return route when a known up staircase cannot be reached safely", () => {
    const w = suppliedWorld({ map: ["############", "#<+@....,,,#", "############"] });
    w.setPack(["a Ration of Food", "2 Wooden Torches (5000 turns)"]);
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("explore", "descend"), w.view, null, new Set(), false);
    expect(journey.searching(w.view)).toBe(true);
    expect(out.map((offer) => offer.goal)).toEqual(["explore"]);
  });

  it("stops an optional plan when the third breeder appears", () => {
    const w = suppliedWorld({ map: ["##########", "#<@......#", "##########"], player: { level: 2 }, monsters: breeders.slice(0, 2) });
    const journey = createJourney(w.terrain);
    goals(w, journey);
    const plan = journey.guarded("fetch", { label: "fetch", step: (_view, act) => act.move(6) });
    w.setMonsters(breeders);
    expect(plan.step(w.view, w.act)).toBeNull();
  });

  it("retains attacks that clear adjacent contact while suppressing distant pursuit", () => {
    const w = suppliedWorld({ map: ["##########", "#<@......#", "##########"], player: { level: 2 }, monsters: [{ ...breeders[0]!, grid: { x: 3, y: 1 } }, ...breeders.slice(1)] });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey)).toContain("fight");
    w.setMonsters(breeders);
    expect(goals(w, journey)).not.toContain("fight");
  });

  it("blocks both descent and dungeon Recall for the unsupplied town character", () => {
    const w = world({ map: ROOM, player: { depth: 0, maxDepth: 2, level: 1, maxLevel: 1, hp: 20, maxHp: 20 }, pack: ["a Scroll of Word of Recall"] });
    expect(goals(w, undefined, false, offers("descend", "recall_dungeon"))).toEqual([]);
  });

  it("checks the actual Recall landing depth, rather than a shallower fraction", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 0, maxDepth: 5, level: 3, maxLevel: 3, hp: 30, maxHp: 30 }, pack: ["a Scroll of Word of Recall", "6 Flasks of Oil"] });
    expect(goals(w, undefined, false, offers("descend", "recall_dungeon"))).toEqual(["descend"]);
    w.setPlayer({ maxDepth: 3 });
    expect(goals(w, undefined, false, offers("recall_dungeon"))).toEqual(["recall_dungeon"]);
  });

  it("rechecks maximum HP before a previously eligible descent command", () => {
    const w = suppliedWorld({ map: ROOM, player: { level: 3, maxLevel: 3, hp: 30, maxHp: 30 } });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey)).toContain("descend");
    const plan = journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() });
    w.setPlayer({ hp: 12, maxHp: 12 });
    expect(plan.step(w.view, w.act)).toBeNull();
    w.setPlayer({ maxHp: 9 });
    expect(plan.step(w.view, w.act)).toBeNull();
  });

  it("keeps the Ranger's dungeon activity available without restocking gold", () => {
    const w = world({ map: ROOM, player: { cls: "Ranger", level: 2, maxLevel: 2, hp: 24, maxHp: 24, gold: 0 }, pack: ["a Potion of Cure Light Wounds", ...RESERVES.slice(1)], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    const available = goals(w, journey);
    expect(available).not.toContain("leave_level");
    expect(available).toContain("descend");
    expect(journey.returning()).toBe(false);
  });

  it("keeps a return aimed at town across an ascent even if the shallower margin is better", () => {
    const w = world({ map: ROOM, player: { depth: 6, maxDepth: 6, maxLevel: 10, gold: 500 }, pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"] });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey)).toContain("leave_level");
    w.setPlayer({ depth: 5 });
    const available = goals(w, journey);
    expect(available).toContain("leave_level");
    expect(available).not.toContain("explore");
  });

  it("never forces the recorded Ranger to wait for Recall beside Grip", () => {
    const w = world({ map: ROOM, player: { cls: "Ranger", level: 1, maxLevel: 1, hp: 1, maxHp: 15 }, monsters: [{ grid: { x: 3, y: 1 }, race: "Grip, Farmer Maggot's Dog", speed: 120, raceFlags: ["UNIQUE"] }], pack: ["a Potion of Cure Light Wounds", "a Scroll of Phase Door"] });
    const journey = createJourney(w.terrain);
    const available = goals(w, journey, true, offers("wait", "rest", "heal", "phase", "fight"));
    expect(available).toEqual(["heal", "phase", "fight"]);
    const plan = journey.guarded("wait", { label: "wait", step: (_view, act) => act.hold() });
    expect(plan.step(w.view, w.act)).toBeNull();
  });

  it("keeps a calm pending Recall wait but cancels it when an attacker appears", () => {
    const w = suppliedWorld({ map: ROOM });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, true)).toContain("wait");
    const plan = journey.guarded("wait", { label: "wait", step: (_view, act) => act.hold() });
    w.setMonsters([{ grid: { x: 5, y: 1 }, race: "apprentice", spellFlags: ["BO_FIRE"] }]);
    expect(plan.step(w.view, w.act)).toBeNull();
  });

  it("rejects a pending Recall wait on harmful ground", () => {
    const w = suppliedWorld({ map: ["#####", "#@~>#", "#####"] });
    w.moveTo({ x: 2, y: 1 });
    expect(goals(w, undefined, true)).not.toContain("wait");
  });

  it("rejects pending-Recall rest near a sleeping breeder and after unexplained damage", () => {
    const w = suppliedWorld({ map: ROOM, monsters: [{ grid: { x: 5, y: 1 }, race: "white worm mass", asleep: true, raceFlags: ["MULTIPLY"] }] });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, true)).not.toContain("rest");
    w.setMonsters([]);
    goals(w, journey, true);
    w.setPlayer({ hp: 59 });
    expect(goals(w, journey, true)).not.toContain("wait");
    w.advance(101);
    expect(goals(w, journey, true)).toContain("wait");
  });

  it("retains a recently seen attacker that leaves sight during Recall", () => {
    const w = suppliedWorld({ map: ROOM, monsters: [{ grid: { x: 5, y: 1 }, race: "fruit bat" }] });
    const journey = createJourney(w.terrain);
    goals(w, journey, true);
    w.setMonsters([{ grid: { x: 5, y: 1 }, race: "fruit bat", visible: false }]);
    expect(goals(w, journey, true)).not.toContain("wait");
    w.advance(101);
    expect(goals(w, journey, true)).toContain("wait");
  });

  it.each(["door", "trap"])("rejects a walking return obstructed by a %s", (obstruction) => {
    const map = obstruction === "door" ? ["########", "#<+@..>#", "########"] : ROOM;
    const w = world({ map, pack: ["a Potion of Cure Light Wounds", ...RESERVES.slice(1)] });
    if (obstruction === "trap") w.setTraps([{ x: 1, y: 1 }]);
    expect(goals(w, undefined, false, offers("explore", "descend"))).not.toContain("leave_level");
  });

  it("accepts a checked stair return before a distant enemy can make contact", () => {
    const w = world({ map: ROOM, pack: ["a Potion of Cure Light Wounds", ...RESERVES.slice(1)], monsters: [{ grid: { x: 5, y: 1 }, race: "unknown attacker" }] });
    expect(goals(w, undefined, false, offers("explore", "descend"))).toContain("leave_level");
  });

  it("does not create an unsafe fallback wait when pending Recall's combat offers are stalled", () => {
    const w = world({ map: ROOM, player: { hp: 1, maxHp: 15, recall: 12 } as never, monsters: [{ grid: { x: 3, y: 1 }, race: "Grip", speed: 120, raceFlags: ["UNIQUE"] }] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const q = p.ask(w.view);
      if ("handBack" in q) break;
      expect(q.context.offers.map((offer) => offer.goal)).not.toContain("wait");
      const pick = q.context.offers[0]?.goal;
      if (pick === undefined) break;
      const choice = p.choose({ goal: { type: "choice", choice: pick, confidence: 1, probabilities: { [pick]: 1 } } }, q.context, w.view);
      if ("plan" in choice) {
        choice.plan.step(w.view, w.act);
        choice.plan.step(w.view, w.act);
      }
    }
  });
});

describe("bounded exploration and earning", () => {
  it("grows a novice's bounded earning route without requiring spare training capacity", () => {
    const row = "#<@" + ".".repeat(34) + ">..,#";
    const w = world({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player: { cls: "Warrior", depth: 0, level: 1, maxLevel: 1, hp: 12, maxHp: 12, gold: 0 },
      pack: ["2 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("descend"), w.view, defaultPersona(), new Set(), false);
    expect(journey.guarded("descend", { label: "earn", step: (_view, act) => act.descend() }).step(w.view, w.act)?.code).toBe("descend");
    w.setPlayer({ depth: 1 });
    w.advance(10);
    journey.apply(offers("explore"), w.view, defaultPersona(), new Set(), false);
    expect(journey.leashed(w.view, { x: 22, y: 1 })).toBe(false);
    w.advance(400);
    journey.apply(offers("explore"), w.view, defaultPersona(), new Set(), false);
    expect(journey.leashed(w.view, { x: 22, y: 1 })).toBe(true);
  });
  it("reassesses a spent floor without bypassing novice training", () => {
    const w = suppliedWorld({ map: ROOM, player: { level: 1, maxLevel: 1, hp: 20, maxHp: 20 } });
    const journey = createJourney(w.terrain);
    goals(w, journey);
    w.advance(500);
    const available = journey.apply(offers("explore", "descend", "recall_town", "wait", "rest", "fight"), w.view, null, new Set(), false);
    expect(available.map((offer) => offer.goal)).not.toContain("descend");
    expect(available.map((offer) => offer.goal)).not.toContain("explore");
    expect(available.map((offer) => offer.goal)).toContain("rest");
  });

  it("prices low maximum HP and refuses a starving foodless departure", () => {
    const base = { map: ROOM, player: { level: 3, maxLevel: 3, hp: 30, maxHp: 30 } };
    expect(goals(suppliedWorld(base))).toContain("descend");
    expect(goals(suppliedWorld({ ...base, player: { ...base.player, maxHp: 9, hp: 9 } }))).toContain("descend");
    const starving = suppliedWorld({ ...base, player: { ...base.player, status: { food: 100 } } });
    starving.setPack([]);
    expect(goals(starving)).not.toContain("descend");
  });

  it("keeps a prepared descent available when the level budget runs out", () => {
    const w = suppliedWorld({ map: ROOM, player: { level: 3, maxLevel: 3, hp: 30, maxHp: 30 } });
    const journey = createJourney(w.terrain);
    goals(w, journey);
    w.advance(1500);
    expect(goals(w, journey)).toEqual(["descend"]);
  });

  it("uses path steps rather than straight-line distance for the early leash", () => {
    const w = suppliedWorld({ map: ["################", "#<.............#", "##############.#", "#@.............#", "################"], player: { level: 1, maxLevel: 1 } });
    const journey = createJourney(w.terrain);
    journey.apply([], w.view, null, new Set(), false);
    expect(journey.leashed(w.view, { x: 1, y: 3 })).toBe(false);
    expect(journey.leashed(w.view, { x: 13, y: 1 })).toBe(true);
    expect(journey.leashed(w.view, { x: 14, y: 1 })).toBe(false);
  });

  it("withholds remote loot and stops an existing explore plan at the leash", () => {
    const w = suppliedWorld({ map: ["##################", "#<@............  #", "##################"], player: { level: 1, maxLevel: 1, hp: 40, maxHp: 60 }, floor: [{ x: 15, y: 1, name: "a Potion of Cure Light Wounds" }] });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("fetch", "explore"))).toEqual([]);
    w.moveTo({ x: 13, y: 1 });
    expect(journey.explore({ view: w.view, act: w.act, terrain: w.terrain, cfg: defaultCfg(), progress: newProgress(1), log: () => {} })).toBeNull();
  });

  it("earns on DL1 with level 4 and 54 HP, grows a reachable leash and descends after supplies arrive", () => {
    const persona = defaultPersona();
    const w = world({ map: ["#".repeat(42), "#<@.................................>....#", "#.....," + "#".repeat(35), "#".repeat(42)],
      player: { cls: "Paladin", depth: 1, level: 4, maxLevel: 4, hp: 54, maxHp: 54, gold: 0 },
      pack: ["a Ration of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"],
      floor: [{ x: 24, y: 1, name: "a Potion of Cure Light Wounds" }] });
    const journey = createJourney(w.terrain);
    const available = () => journey.apply(offers("explore", "fetch", "descend"), w.view, persona, new Set(), false).map((offer) => offer.goal);
    expect(available()).toContain("explore");
    expect(available()).not.toContain("leave_level");
    expect(journey.leashed(w.view, { x: 24, y: 1 })).toBe(false);
    w.advance(400);
    expect(available()).toContain("fetch");
    expect(journey.leashed(w.view, { x: 24, y: 1 })).toBe(true);
    w.setPack(["2 Rations of Food", "2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "2 Wooden Torches (5000 turns)", "6 Flasks of Oil"]);
    w.advance(10);
    expect(journey.dive(w.view, persona).take).toBe(true);
  });

  it("ends local earning when health falls below the persona's descent share", () => {
    const persona = defaultPersona();
    const w = world({ map: ROOM, player: { cls: "Paladin", depth: 1, level: 4, maxLevel: 4, hp: 54, maxHp: 54, gold: 0 },
      pack: ["a Ration of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, () => false);
    journey.apply(offers("explore"), w.view, persona, new Set(), false);
    w.setPlayer({ hp: 20 });
    w.advance(10);
    expect(journey.apply(offers("explore", "rest"), w.view, persona, new Set(), false).map((offer) => offer.goal)).toContain("rest");
  });

  it("routes a fetch back inside the leash after exploration walked beyond it", () => {
    const w = suppliedWorld({ map: ["#".repeat(22), "#<.............@.....#", "#".repeat(22)],
      player: { depth: 1, level: 1, maxLevel: 1, hp: 40, maxHp: 60 }, floor: [{ x: 10, y: 1, name: "a Potion of Cure Light Wounds" }] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("fetch"), w.view, null, new Set(), false);
    expect(journey.leashed(w.view, w.at())).toBe(false);
    const plan = journey.guarded("fetch", { label: "fetch", step: (view, act) => {
      expect(view.cell(16, 1)).toBeNull();
      expect(view.cell(14, 1)).not.toBeNull();
      return act.move(4);
    } });
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });

  it("offers a six-step depth 1 earning trip with food and fuel when gold cannot buy the missing basket", () => {
    const w = world({ map: ROOM, player: { depth: 0, gold: 0, level: 1, maxLevel: 1, hp: 20, maxHp: 20, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"] });
    const journey = createJourney(w.terrain);
    const available = journey.apply(offers("descend", "recall_dungeon"), w.view, null, new Set(), false);
    expect(available.map((offer) => offer.goal)).toEqual(["descend"]);
    expect(available[0]?.criteria).toContain("1000 game turns");
    const plan = journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() });
    expect(plan.step(w.view, w.act)?.code).toBe("descend");
    w.setPlayer({ depth: 1 });
    expect(goals(w, journey, false, offers("descend"))).not.toContain("descend");
    w.advance(1000);
    expect(goals(w, journey, false, offers("explore"))).toEqual(["leave_level"]);
  });

  /* The soak's Priest began the descent at turn 2900, was held in town by a
   * battle-scarred veteran, reached level 1 at turn 3330 and took the up
   * staircase it arrived on at turn 3420 with one command. */
  it("starts the earning trip's clock on arrival, not when the descent began in town", () => {
    const w = world({ map: ROOM, player: { cls: "Priest", depth: 0, gold: 0, level: 1, maxLevel: 1, hp: 13, maxHp: 13, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("descend"), w.view, null, new Set(), false);
    journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() }).step(w.view, w.act);
    w.advance(1020);
    goals(w, journey, false, offers("descend"));
    w.setPlayer({ depth: 1, maxDepth: 1 });
    w.moveTo({ x: 1, y: 1 });
    w.advance(90);
    expect(goals(w, journey, false, offers("explore"))).not.toContain("leave_level");
    w.advance(1000);
    expect(goals(w, journey, false, offers("explore"))).toEqual(["leave_level"]);
  });

  it("keeps a widened trip with no rations on level 1 until the character is hungry", () => {
    const w = world({ map: ROOM, player: { cls: "Rogue", depth: 0, gold: 2, level: 2, maxLevel: 2, hp: 25, maxHp: 25, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["2 Wooden Torches (5000 turns)"] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("descend"), w.view, null, new Set(), false, true);
    journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() }).step(w.view, w.act);
    w.setPlayer({ depth: 1, maxDepth: 1 });
    w.moveTo({ x: 1, y: 1 });
    w.advance(110);
    expect(goals(w, journey, false, offers("explore"))).not.toContain("leave_level");
    w.setPlayer({ status: { ...w.view.player().status, food: 1000 } });
    w.advance(10);
    expect(goals(w, journey, false, offers("explore"))).not.toContain("leave_level");
    expect(journey.returning()).toBe(false);
    expect(journey.preparation(w.view, 2).some((gap) => gap.kind === "food")).toBe(true);
  });
  /* The soak's Priest reached level 1 at turn 580 standing on a down staircase
   * with no up staircase known, read Word of Recall at turn 680 as the only
   * option, then waited 23 turns for it: the trip ended because a missing up
   * staircase counted as a missing return route. */
  it("keeps an earning trip that arrives with no up staircase known, and searches on foot instead of reading Recall", () => {
    const w = world({ map: ["############", "#.@>....,,,#", "############"], player: { cls: "Priest", depth: 0, gold: 0, level: 1, maxLevel: 1, hp: 13, maxHp: 13, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)", "a Scroll of Word of Recall"] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("descend"), w.view, null, new Set(), false);
    journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() }).step(w.view, w.act);
    w.setPlayer({ depth: 1, maxDepth: 1 });
    w.moveTo({ x: 3, y: 1 });
    w.advance(100);
    expect(goals(w, journey, false, offers("explore", "wait"))).toEqual(["explore", "wait"]);
    w.advance(1000);
    const late = journey.apply(offers("explore", "wait"), w.view, null, new Set(), false);
    expect(late.map((offer) => offer.goal)).not.toContain("recall_town");
    expect(late.find((offer) => offer.goal === "explore")?.criteria).toContain("up stairs");
  });

  /* A character that came up a staircase stands on a down staircase with no up staircase known. Wanting
   * town for healing, it used to have nothing to offer: exploring was held back as optional and
   * the route home had nowhere to go. */
  it("searches on foot for the up stairs when it wants town and none is known", () => {
    const w = world({ map: ["############", "#.@>....,,,#", "############"], player: { cls: "Priest", depth: 2, maxDepth: 3, gold: 100, level: 8, maxLevel: 8, hp: 50, maxHp: 50 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food"] });
    w.moveTo({ x: 4, y: 1 });
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("explore", "wait"), w.view, null, new Set(), false, false, "healing");
    expect(out.find((offer) => offer.goal === "explore")?.criteria).toContain("up stairs");
  });

  it("does not repeat an earning trip that returned with no gold gain", () => {
    const w = world({ map: ROOM, player: { depth: 0, level: 2, maxLevel: 2, gold: 0, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"] });
    const journey = createJourney(w.terrain);
    goals(w, journey, false, offers("descend"));
    journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() }).step(w.view, w.act);
    w.setPlayer({ depth: 1 });
    goals(w, journey);
    w.setPlayer({ depth: 0 });
    expect(goals(w, journey, false, offers("descend"))).toEqual([]);
    w.setPlayer({ gold: 1 });
    expect(goals(w, journey, false, offers("descend"))).toEqual(["descend"]);
  });

  /* The soak's Priest, at 13 gold, went down and back 22 times: each trip kept
   * within six steps of the stairs, found nothing and came back with 13 gold. */
  it("lets the trip after an empty one roam the ordinary stair leash", () => {
    const w = world({ map: ["##############", "#<@.........,#", "##############"], player: { cls: "Priest", depth: 0, gold: 13, level: 1, maxLevel: 1, hp: 13, maxHp: 13, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"] });
    const journey = createJourney(w.terrain);
    goals(w, journey, false, offers("descend"));
    journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() }).step(w.view, w.act);
    w.setPlayer({ depth: 1, maxDepth: 1 });
    expect(goals(w, journey, false, offers("explore"))).toContain("explore");
    w.setPlayer({ depth: 0 });
    expect(goals(w, journey, false, offers("descend"))).toEqual([]);
    const wide = journey.apply(offers("descend"), w.view, null, new Set(), false, true);
    expect(wide.find((offer) => offer.goal === "descend")?.criteria).toContain("within 12 path steps");
    journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() }).step(w.view, w.act);
    w.setPlayer({ depth: 1, maxDepth: 1 });
    expect(goals(w, journey, false, offers("explore"))).toContain("explore");
  });

  it("permits a bounded earning trip with enough current fuel and rejects a dying light", () => {
    const w = world({ map: ["###########", "#><@.....,#", "###########"], player: { depth: 0, maxDepth: 0, hp: 20, maxHp: 20, gold: 0 }, pack: ["5 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    expect(journey.apply(offers("descend"), w.view, null, new Set(), false, true).map((o) => o.goal)).toContain("descend");
    expect(journey.guarded("descend", { label: "descend", step: (_view, act) => act.descend() }).step(w.view, w.act)).toEqual({ code: "descend" });
    expect(journey.guarded(null, { label: "errand", step: (_view, act) => act.descend() }).step(w.view, w.act)).toBeNull();
    const dim = world({ map: ["#####", "#@.>#", "#####"], player: { depth: 0, gold: 0 }, pack: ["5 Rations of Food"], worn: ["a Wooden Torch (5 turns)"] });
    expect(goals(dim, undefined, true, offers("descend"))).not.toContain("descend");
    w.setPack(["5 Rations of Food", "a Wooden Torch (5000 turns)"]);
    expect(journey.apply(offers("descend"), w.view, null, new Set(), false, true).map((o) => o.goal)).toContain("descend");
  });

  it("blocks an earning departure when food or working light is missing", () => {
    const w = world({ map: ROOM, player: { depth: 0, gold: 0 }, pack: [] });
    expect(goals(w, undefined, false, offers("descend"))).toEqual([]);
  });

  it("does not read unseen shop stock while evaluating town departure", () => {
    const w = world({ map: ["######", "#@.A>#", "######"], player: { depth: 0, gold: 100 }, pack: ["5 Rations of Food", "2 Wooden Torches"] });
    const view: AgentView = { ...w.view, stores: () => { throw new Error("stock outside the entered shop"); } };
    const journey = createJourney(w.terrain);
    expect(journey.apply(offers("shop", "descend"), view, null, new Set(), false).map((offer) => offer.goal)).toEqual(["shop"]);
  });

  it("stops a fallback descent that would bypass the maximum-HP guard", () => {
    const w = world({ map: ROOM, player: { level: 1, maxLevel: 1, maxHp: 20 } });
    const journey = createJourney(w.terrain);
    goals(w, journey);
    expect(journey.guarded(null, { label: "fallback", step: (_view, act) => act.descend() }).step(w.view, w.act)).toBeNull();
  });
});

/* The soak's town: a known down staircase across ground the character has not seen yet, as the town is at night. */
const DARK_TOWN = ["############", "#G.A.,,,...#", "#..@.,,,.>.#", "#U.W.,,,...#", "############"];
/* A lit town with the staircase in reach but unexplored ground left elsewhere. */
const LIT_TOWN = ["############", "#G.A.....>.#", "#..@.......#", "#U.W.......#", "#,,,,......#", "############"];
const WARRIOR = { cls: "Warrior", depth: 0, maxDepth: 0, level: 1, maxLevel: 1, hp: 20, maxHp: 20, exp: 0 };
const WARRIOR_PACK = ["2 Rations of Food", "2 Potions of Cure Light Wounds", "a Potion of Berserk Strength", "2 Scrolls of Phase Door", "a Scroll of Word of Recall", "2 Wooden Torches (5000 turns)"];
const WORN = ["a Wooden Torch (5000 turns)", "a Tulwar (2d4)", "Soft Leather Armour [8]"];
const KEYPAD: Readonly<Record<number, readonly [number, number]>> = { 1: [-1, 1], 2: [0, 1], 3: [1, 1], 4: [-1, 0], 6: [1, 0], 7: [-1, -1], 8: [0, -1], 9: [1, -1] };

function aimedPlanner(w: ReturnType<typeof world>) {
  return createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, strategy: () => ({ aims: candidateAims(w.view), tripAllowed: () => true }) });
}

/** Play the town the way the soak did: shop while a shop is offered, otherwise take the first offer, and light the grids around each step. */
function leaveTown(w: ReturnType<typeof world>, limit = 30): { readonly descend: Offer | null; readonly trail: string[]; readonly handBack: string | null } {
  const p = aimedPlanner(w);
  const trail: string[] = [];
  for (let decision = 0; decision < limit; decision += 1) {
    const q = p.ask(w.view);
    if ("handBack" in q) return { descend: null, trail, handBack: q.handBack };
    const goals = q.context.offers.map((offer) => offer.goal);
    trail.push(goals.join(","));
    const descend = q.context.offers.find((offer) => offer.goal === "descend");
    if (descend !== undefined) return { descend, trail, handBack: null };
    const pick = goals.includes("shop") ? "shop" : goals[0]!;
    const choice = p.choose({ goal: { type: "choice", choice: pick, confidence: 1, probabilities: { [pick]: 1 } } }, q.context, w.view);
    if (!("plan" in choice)) return { descend: null, trail, handBack: choice.handBack };
    for (let step = 0; step < 60; step += 1) {
      const command = choice.plan.step(w.view, w.act);
      if (command === null) break;
      const dir = command.code === "walk" ? KEYPAD[(command as { dir?: number }).dir ?? 0] : undefined;
      if (dir !== undefined) {
        const at = { x: w.view.player().grid.x + dir[0], y: w.view.player().grid.y + dir[1] };
        w.moveTo(at);
        for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) w.reveal({ x: at.x + dx, y: at.y + dy });
      }
      w.advance(10);
    }
  }
  return { descend: null, trail, handBack: null };
}

describe("leaving town ready", () => {
  it.each([archetype("coward"), defaultPersona(), archetype("diver"), archetype("berserker")])("keeps an affordable opening kit ahead of recovery descent ($name)", (persona) => {
    const w = world({ map: ["#########", "#A..G..>#", "#########"], player: { cls: "Mage", depth: 0, maxDepth: 0, level: 1, maxLevel: 1,
      hp: 13, maxHp: 13, gold: 331 }, pack: ["a Ration of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    w.moveTo({ x: 7, y: 1 });
    expect(journey.apply(offers("shop", "descend"), w.view, persona, new Set(), false, true).map((offer) => offer.goal)).toEqual(["shop"]);
    expect(journey.emergency(w.view, w.act).code).not.toBe("descend");
    w.setPlayer({ gold: 0 });
    expect(journey.emergency(w.view, w.act).code).toBe("descend");
  });

  it("walks the recorded level 1 Warrior across dark town ground to the known staircase and offers the descent", () => {
    const w = world({ map: DARK_TOWN, player: { ...WARRIOR, gold: 0 }, pack: WARRIOR_PACK, worn: WORN });
    const out = leaveTown(w);
    expect(out.handBack).toBeNull();
    expect(out.trail[0]).toBe("explore");
    expect(out.descend?.criteria).toContain("Earn gold");
    expect(out.trail.some((goals) => goals.includes("wait"))).toBe(false);
  });

  it("offers the recorded Warrior the stairs, not a town walk that stops at once, after shopping with gold left", () => {
    const w = world({ map: LIT_TOWN, player: { ...WARRIOR, gold: 30 }, pack: WARRIOR_PACK, worn: WORN });
    const out = leaveTown(w);
    expect(out.trail[0]).toContain("shop");
    expect(out.descend).not.toBeNull();
    expect(out.trail.at(-1)?.split(",")).not.toContain("explore");
  });

  it("takes the recorded Rogue down after it bought Cure Light Wounds and Phase Door", () => {
    const w = world({ map: DARK_TOWN, player: { cls: "Rogue", depth: 0, maxDepth: 0, level: 1, maxLevel: 1, hp: 14, maxHp: 14, exp: 0, gold: 20 }, pack: ["2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "3 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: WORN });
    const out = leaveTown(w);
    expect(out.handBack).toBeNull();
    expect(out.trail[0]).toContain("shop");
    expect(out.descend?.criteria).toContain("Earn gold");
  });

  it("still goes down to earn when the town cannot sell it the missing healing it wants", () => {
    const alchemy: StoreView = { feat: FEAT.ALCHEMY, featName: "Alchemy Shop", isHome: false, owner: { name: "Mauser", purse: 10000 }, stock: [
      { ...itemNamed("a Potion of Cure Light Wounds", 0), index: 0, price: 20, number: 8 },
    ] };
    const w = world({ map: DARK_TOWN, player: { ...WARRIOR, gold: 5 }, pack: ["2 Rations of Food", "2 Scrolls of Phase Door", "2 Wooden Torches (5000 turns)"], worn: WORN, stores: [alchemy] });
    const out = leaveTown(w);
    expect(out.handBack).toBeNull();
    expect(out.descend?.criteria).toContain("Earn gold on dungeon level 1 for the missing three healing potions");
  });
});

describe("fresh early training", () => {
  it("keeps exploring beyond the DL1 stair leash after a kill and stops when hurt", () => {
    const row = `#<@${".".repeat(20)},#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Warrior", depth: 1, level: 1, maxLevel: 1, hp: 18, maxHp: 18 } });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("explore", "leave_level"))).toEqual(["explore"]);
    w.setPlayer({ exp: w.view.player().exp + 2 });
    w.advance(10);
    expect(goals(w, journey, false, offers("explore", "leave_level"))).toEqual(["explore"]);
    expect(journey.canExplore(w.view)).toBe(true);
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0])).toEqual({ code: "walk", dir: 6 });
    w.setPlayer({ hp: 10 });
    expect(journey.searchingNow(w.view)).toBe(false);
    expect(journey.canExplore(w.view)).toBe(false);
  });

  it("keeps an escape reserve on the destination even after waiting on a staircase", () => {
    let time = 0;
    const logs: string[] = [];
    const w = suppliedWorld({ map: ROOM, player: { depth: 1, level: 3, maxLevel: 3, hp: 18, maxHp: 18 } });
    w.setPack(["a Potion of Cure Light Wounds", "5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    const journey = createJourney(w.terrain, undefined, undefined, () => time, (line) => logs.push(line));
    expect(journey.preparation(w.view, 2).map((gap) => gap.kind)).toContain("phase");
    time = 180000;
    w.moveTo({ x: 1, y: 1 });
    expect(journey.preparation(w.view, 2).map((gap) => gap.kind)).toContain("phase");
    expect(logs).toHaveLength(0);
  });
});

describe("shallow stair searches", () => {
  it("promotes an expired earning trip and searches beyond the leash without potions", () => {
    const row = `#<@${".".repeat(30)},#`;
    const wall = "#".repeat(row.length);
    const w = world({ map: [wall, row, wall], player: { cls: "Mage", depth: 0, level: 1, maxLevel: 1, hp: 12, maxHp: 12, gold: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food", "a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    expect(goals(w, journey, false, offers("descend"))).toEqual(["descend"]);
    expect(journey.guarded("descend", { label: "dive", step: (_view, act) => act.descend() }).step(w.view, w.act)?.code).toBe("descend");
    w.setPlayer({ depth: 1 });
    w.advance(2000);
    goals(w, journey, false, offers("explore"));
    w.setPlayer({ level: 3, maxLevel: 3 });
    w.setPack(["2 Potions of Cure Light Wounds", "a Scroll of Phase Door", "5 Flasks of Oil", "5 Rations of Food", "a Wooden Torch (5000 turns)"]);
    expect(goals(w, journey, false, offers("explore"))).toEqual(["explore"]);
    expect(journey.searchingNow(w.view)).toBe(true);
    expect(journey.canExplore(w.view)).toBe(true);
    expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0])).toEqual({ code: "walk", dir: 6 });
  });

  it("takes a seen stair without an earning-trip return or preparation veto and logs the descent", () => {
    const logs: string[] = [];
    const w = world({ map: ROOM, player: { cls: "Mage", depth: 0, level: 1, maxLevel: 1, hp: 12, maxHp: 12, gold: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food", "a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, undefined, (line) => logs.push(line));
    goals(w, journey, false, offers("descend"));
    journey.guarded("descend", { label: "dive", step: (_view, act) => act.descend() }).step(w.view, w.act);
    w.setPlayer({ depth: 1 });
    w.advance(2000);
    goals(w, journey, false, offers("explore"));
    w.setPlayer({ level: 3, maxLevel: 3 });
    w.setPack(["2 Potions of Cure Light Wounds", "a Scroll of Phase Door", "5 Flasks of Oil", "5 Rations of Food", "a Wooden Torch (5000 turns)"]);
    expect(goals(w, journey, false, offers("descend", "leave_level"))).toContain("descend");
    w.moveTo({ x: 6, y: 1 });
    expect(journey.guarded("descend", { label: "dive", step: (_view, act) => act.descend() }).step(w.view, w.act)).toEqual({ code: "descend" });
    expect(logs.some((line) => line.includes("descent gate relaxed for DL2: taking seen >"))).toBe(true);
  });

  it("reports explored cells, reachable frontiers, stairs, distance and leash after exploration", () => {
    const logs: string[] = [];
    const w = suppliedWorld({ map: ["########", "#<@..>,#", "########"] });
    const journey = createJourney(w.terrain, undefined, undefined, undefined, (line) => logs.push(line));
    goals(w, journey, false, offers("explore"));
    const plan = journey.guarded("explore", { label: "explore", step: () => null }, w.view);
    plan.end?.();
    expect(logs.at(-1)).toBe("explore ended: explored cells 23, reachable frontiers 1, known > 1, nearest unexplored frontier 3, stair leash limited false.");
  });

  it("reports an empty reachable frontier and a leash that excluded known reachable ground", () => {
    const logs: string[] = [];
    const row = `#<@${".".repeat(30)},#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { depth: 5, level: 1, hp: 20, maxHp: 60 } });
    const journey = createJourney(w.terrain, undefined, undefined, undefined, (line) => logs.push(line));
    const plan = journey.guarded("explore", { label: "explore", step: () => null });
    plan.step(w.view, w.act);
    plan.end?.();
    expect(logs.at(-1)).toContain("stair leash limited true");
    const empty = suppliedWorld({ map: ROOM });
    journey.guarded("explore", { label: "explore", step: () => null }, empty.view).end?.();
    expect(logs.at(-1)).toContain("reachable frontiers 0, known > 1, nearest unexplored frontier none");
  });
});

it("clears an old food return when a shallow diver replenishes the trip supplies", () => {
  const w = world({ map: ROOM, player: { cls: "Mage", depth: 1, level: 4, maxLevel: 4, hp: 12, maxHp: 12 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Flasks of Oil", "a Wooden Torch (5000 turns)"] });
  const journey = createJourney(w.terrain);
  expect(goals(w, journey, false, offers("descend"))).not.toContain("descend");
  w.setPack(["2 Potions of Cure Light Wounds", "a Scroll of Phase Door", "5 Flasks of Oil", "5 Rations of Food", "a Wooden Torch (5000 turns)"]);
  expect(goals(w, journey, false, offers("descend"))).toEqual(["descend"]);
});

describe("shallow dive priority", () => {
  it.each([1, 2, 3, 4])("keeps only descend when a ready DL%i dive has a checked route", (depth) => {
    const w = world({ map: ROOM, player: { cls: "Necromancer", classFlags: ["UNLIGHT"], light: 0, depth, level: 6, maxLevel: 6, hp: 32, maxHp: 40, sp: 1 }, spells: [{ name: "Nether Bolt", sidx: 0 }, { name: "Phase Door", sidx: 1, fail: 0, mana: 0 }], pack: depth >= 3 ? ["4 Rations of Food", "2 Potions of Cure Light Wounds", "a Scroll of Phase Door", "a Potion of Neutralize Poison"] : ["2 Rations of Food", "2 Potions of Cure Light Wounds"] });
    const journey = createJourney(w.terrain);
    const out = journey.apply(offers("explore", "rest", "pick_up", "wear", "shop", "fetch", "wait", "descend"), w.view, null, new Set(), false);
    expect(out.map((offer) => offer.goal)).toEqual(["descend"]);
    w.moveTo({ x: 6, y: 1 });
    expect(journey.guarded("descend", { label: "down", step: (_view, act) => act.descend() }).step(w.view, w.act)).toEqual({ code: "descend" });
  });
});

describe("early dive progress guarantee", () => {
  it("uses game turns when the clock does not advance and keeps the deadline through map progress", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>,#", "########"], player: { cls: "Warrior", depth: 5, level: 7, maxLevel: 7 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => 0, undefined, undefined, false);
    expect(journey.dive(w.view).take).toBe(false);
    w.reveal({ x: 6, y: 1 });
    w.advance(100);
    expect(journey.dive(w.view).take).toBe(true);
  });

  it.each(["hurt", "poison", "blind", "confused", "stun", "food", "light", "level", "hp", "monster", "sleeper", "recall"])("separates the %s physical check from preparation debt after the deadline", (reason) => {
    let time = 0;
    const w = suppliedWorld({ map: ["########", "#<@..>,#", "########"], player: { cls: "Warrior", depth: 5, level: 7, maxLevel: 7 }, pack: ["6 Flasks of Oil"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.dive(w.view);
    if (reason === "hurt") w.setPlayer({ hp: 47 });
    if (["poison", "blind", "confused", "stun"].includes(reason)) w.setPlayer({ status: { [reason === "poison" ? "poisoned" : reason]: 1 } });
    if (reason === "food") w.setPack(["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "2 Wooden Torches (5000 turns)", "6 Flasks of Oil"]);
    if (reason === "light") w.setPack(["5 Rations of Food", "3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "6 Flasks of Oil"]);
    if (reason === "level") w.setPlayer({ level: 1, maxLevel: 1 });
    if (reason === "hp") w.setPlayer({ hp: 20, maxHp: 20 });
    if (reason === "monster" || reason === "sleeper") w.setMonsters([{ grid: { x: 4, y: 1 }, race: "cave orc", asleep: reason === "sleeper" }]);
    time = 30000;
    const diving = journey.dive(w.view, null, reason === "recall");
    expect(diving.take).toBe(["stun", "food", "light"].includes(reason));
  });

  it("allows a two-ration expedition without an immediate supply return", () => {
    const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", depth: 5, level: 7, maxLevel: 7 } });
    w.setPack(["2 Rations of Food", "a Potion of Cure Light Wounds", "a Scroll of Phase Door", "a Wooden Torch (5000 turns)", "a Potion of Neutralize Poison"]);
    const journey = createJourney(w.terrain);
    expect(journey.dive(w.view).allowed).toBe(true);
    expect(goals(w, journey, false, offers("explore", "descend"))).toContain("descend");
    w.setPlayer({ depth: 6 });
    expect(journey.dive(w.view).allowed).toBe(true);
    expect(journey.blocked(w.view) ?? "").not.toContain("needs town");
  });
});

it("walks to a staircase outside the stalled area when no frontier remains", () => {
  const w = suppliedWorld({ map: ["##########", "#.@.....>#", "##########"] });
  const journey = createJourney(w.terrain);
  let pressure = journey.explorationPressure(w.view, null);
  for (let i = 0; i < 100; i += 1) {
    w.moveTo({ x: 2 + i % 2, y: 1 });
    w.advance(10);
    pressure = journey.explorationPressure(w.view, null);
  }
  expect(pressure.force).toBe(true);
  expect(journey.canExplore(w.view, true)).toBe(true);
  expect(journey.explore({ view: w.view, act: w.act } as Parameters<typeof journey.explore>[0], true)).toEqual({ code: "walk", dir: 6 });
});


describe("restock trip value contracts", () => {
  it("returns a Ranger for arrows before the last volley and keeps that return across a detour", () => {
    const w = suppliedWorld({ map: ["#############", "#<...@.....>#", "#############"], player: { cls: "Ranger", depth: 3, level: 6, maxLevel: 6, gold: 120 },
      pack: ["2 Arrows", "4 Flasks of Oil"], worn: ["a Short Bow"] });
    const journey = createJourney(w.terrain);
    const menu = () => journey.apply(offers("descend", "explore", "leave_level"), w.view, defaultPersona(), new Set(), false).map((offer) => offer.goal);
    expect(menu()).toContain("leave_level");
    expect(journey.returning()).toBe(true);
    expect(menu()).not.toContain("descend");
    w.advance(10);
    w.moveTo({ x: 10, y: 1 });
    expect(menu()).toContain("leave_level");
    const plan = journey.guarded("leave_level", { label: "return", step: () => null }, w.view);
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });

  it("keeps a Druid on DL1 to earn restock gold instead of descending with an empty pack", () => {
    const w = suppliedWorld({ map: ["#########", "#<@...>,#", "#########"],
      player: { cls: "Druid", depth: 1, level: 3, maxLevel: 3, hp: 27, maxHp: 27, gold: 0 } });
    const journey = createJourney(w.terrain);
    const menu = () => journey.apply(offers("descend", "explore"), w.view, defaultPersona(), new Set(), false).map((offer) => offer.goal);
    expect(menu()).toContain("explore");
    expect(menu()).not.toContain("descend");
    expect(journey.returning()).toBe(false);
    w.setPack([...w.view.inventory().map((item) => item.label), "5 Flasks of Oil"]);
    w.advance(10);
    expect(journey.dive(w.view).take).toBe(true);
  });

  it("rejects the nine-gold proactive return with no useful affordable purchase", () => {
    const w = world({ map: ["#########", "#<.@..>,#", "#########"], player: { cls: "Warrior", depth: 4, level: 5, maxLevel: 5, hp: 31, maxHp: 31, gold: 9 },
      pack: ["4 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "4 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    const result = journey.apply(offers("explore", "descend"), w.view, defaultPersona(), new Set(), false, false, "a restock it chose before supplies ran low");
    expect(journey.returning()).toBe(false);
    expect(result.some((offer) => offer.goal === "explore" || offer.goal === "descend")).toBe(true);
  });

  it("cancels a committed purchase route when its purchases become unaffordable", () => {
    const w = world({ map: ["#########", "#<.@..>,#", "#########"], player: { depth: 2, level: 7, maxLevel: 7, hp: 60, maxHp: 60, gold: 300 },
      pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("explore", "descend"), w.view, defaultPersona(), new Set(), false);
    expect(journey.returning()).toBe(true);
    w.setPlayer({ gold: 0 });
    w.advance(10);
    journey.apply(offers("explore", "descend"), w.view, defaultPersona(), new Set(), false);
    expect(journey.returning()).toBe(false);
  });

  function restock(distance: number, gold: number, persona = defaultPersona()) {
    const w = world({ map: ["#".repeat(distance + 5), "#<" + ".".repeat(distance - 1) + "@..#", "#".repeat(distance + 5)],
      player: { cls: "Warrior", depth: 1, level: 10, maxLevel: 10, hp: 100, maxHp: 100, gold },
      pack: ["5 Rations of Food", "a Potion of Cure Light Wounds", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    const result = journey.apply(offers("explore"), w.view, persona, new Set(), false);
    return result.some((offer) => offer.goal === "leave_level");
  }

  it("skips a Phase Door return that cannot buy a Phase Door", () => {
    expect(restock(2, 0)).toBe(false);
  });

  it("buys a nearby missing escape and defers a longer round trip", () => {
    expect(restock(2, 18)).toBe(true);
    expect(restock(150, 18)).toBe(false);
  });

  it("lets town preference change the value of the same supply trip", () => {
    const base = defaultPersona();
    const home = { ...base, sliders: { ...base.sliders, towntrips: 100, ambition: 0, boldness: 0 } };
    const driven = { ...base, sliders: { ...base.sliders, towntrips: 0, ambition: 100, boldness: 100 } };
    expect(restock(50, 18, home)).toBe(true);
    expect(restock(50, 18, driven)).toBe(false);
  });
});


describe("scroll destination recovery contracts", () => {
  it.each([1, 6])("does not read Deep Descent from DL%i when the destination is unprepared", (depth) => {
    const w = suppliedWorld({ map: ["###", "#@#", "###"], player: { cls: "Warrior", depth, maxDepth: depth, level: 3, maxLevel: 3, hp: 35, maxHp: 35 },
      pack: ["a Scroll of Deep Descent"] });
    expect(createJourney(w.terrain).emergency(w.view, w.act).code).not.toBe("read");
  });

  it("does not read-test an unknown scroll at level 3 after the watchdog expires", () => {
    let time = 0;
    const w = suppliedWorld({ map: ["###", "#@#", "###"], player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 3, maxLevel: 3, hp: 35, maxHp: 35 },
      pack: ['a Scroll titled "ABRA"'] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time);
    journey.watchdog(w.view, true);
    time = 90000;
    w.advance(10);
    expect(journey.watchdog(w.view, true)?.step(w.view, w.act)?.code).not.toBe("read");
  });
});


it("does not log training relaxation while the character is dying and afraid", () => {
  let time = 0;
  const logs: string[] = [];
  const w = suppliedWorld({ map: ROOM, player: { cls: "Warrior", depth: 2, level: 3, maxLevel: 3, hp: 3, maxHp: 16, status: { afraid: 5 } } });
  const journey = createJourney(w.terrain, undefined, undefined, () => time, (line) => logs.push(line));
  journey.preparation(w.view, 3, defaultPersona());
  time = 600000;
  w.advance(6000);
  journey.preparation(w.view, 3, defaultPersona());
  expect(logs.filter((line) => line.startsWith("descent gate relaxed"))).toEqual([]);
});


describe("fresh character reserve returns", () => {
  it.each(["town", "recall"])("names the %s check when preparation requirements are all met", (cause) => {
    const logs: string[] = [];
    const w = suppliedWorld({ map: ROOM, player: { depth: cause === "town" ? 0 : 1, level: 10, maxLevel: 10, hp: 100, maxHp: 100, gold: 0 } });
    const journey = createJourney(w.terrain, undefined, undefined, () => 0, (line) => logs.push(line));
    expect(journey.dive(w.view, defaultPersona(), cause === "recall").allowed).toBe(false);
    const event = logs.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).find((entry) => entry.event === "descent-decision");
    expect(event.unmet.map((row: unknown[]) => row[0])).toContain(cause === "town" ? "townDeparture" : "recall-pending");
  });

  it("leaves a breeder population that grows despite a cheap clearing forecast", () => {
    const mouse = (id: number, x: number) => ({ id, grid: { x, y: 2 }, race: "giant white mouse", level: 1, speed: 110, hp: 1, maxHp: 1, raceFlags: ["MULTIPLY"] });
    const w = suppliedWorld({ map: ["#############", "#<..........#", "#.@.........#", "#...........#", "#############"],
      player: { cls: "Warrior", depth: 1, level: 20, maxLevel: 20, hp: 200, maxHp: 200, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"],
      monsters: [mouse(1, 5)], monsterRecall: () => "It can bite to hurt (1d1)." });
    const journey = createJourney(w.terrain);
    expect(journey.breederExit(w.view, defaultPersona())).toBe(false);
    w.advance(100);
    w.setMonsters([mouse(1, 5), mouse(2, 6), mouse(3, 7), mouse(4, 8), mouse(5, 9)]);
    expect(journey.breederExit(w.view, defaultPersona())).toBe(true);
  });

  it.each(["patience", "boldness"] as const)("scales observed breeder growth tolerance with %s", (slider) => {
    const exits = [0, 100].map((value) => {
      const persona = defaultPersona();
      persona.sliders[slider] = value;
      const mouse = (id: number, x: number) => ({ id, grid: { x, y: 2 }, race: "giant white mouse", level: 1, hp: 1, maxHp: 1, raceFlags: ["MULTIPLY"] });
      const w = suppliedWorld({ map: ["#############", "#<..........#", "#.@.........#", "#...........#", "#############"],
        player: { cls: "Warrior", depth: 1, level: 20, maxLevel: 20, hp: 200, maxHp: 200, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"],
        monsters: [mouse(1, 5)], monsterRecall: () => "It can bite to hurt (1d1)." });
      const journey = createJourney(w.terrain);
      expect(journey.breederExit(w.view, persona)).toBe(false);
      w.advance(40);
      w.setMonsters([mouse(1, 5), mouse(2, 6), mouse(3, 7), mouse(4, 8)]);
      return journey.breederExit(w.view, persona);
    });
    expect(exits).toEqual([true, false]);
  });

  it.each([archetype("coward"), defaultPersona(), archetype("diver"), archetype("berserker")])("searches for the missing up stairs after a funded ascent ($name)", (persona) => {
    const w = world({ map: ["#########", "#<.@..>,#", "#########"],
      player: { cls: "Mage", depth: 2, level: 7, maxLevel: 7, hp: 58, maxHp: 58, gold: 589 },
      pack: ["5 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    const cell = w.view.cell;
    let upKnown = false;
    Object.assign(w.view, { cell: (x: number, y: number) => {
      const square = cell(x, y);
      return w.view.player().depth === 1 && !upKnown && square?.feat === FEAT.UP_STAIR ? { ...square, feat: FEAT.FLOOR } : square;
    } });
    const planGoals = () => journey.apply(offers("explore", "leave_level", "descend"), w.view, persona, new Set(), false).map((offer) => offer.goal);
    expect(planGoals()).toContain("leave_level");
    w.moveTo({ x: 1, y: 1 });
    expect(journey.stairCommand(w.view, w.act.ascend())?.code).toBe("ascend");
    w.setPlayer({ depth: 1 });
    w.moveTo({ x: 6, y: 1 });
    w.advance(10);
    expect(planGoals()).toEqual(["explore"]);
    expect(journey.returning()).toBe(true);
    expect(journey.guarded("explore", { label: "search", step: (view, act) => journey.explore({ view, act } as Parameters<typeof journey.explore>[0]) }).step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    upKnown = true;
    w.advance(10);
    expect(planGoals()).toContain("leave_level");
    w.moveTo({ x: 1, y: 1 });
    expect(journey.guarded("leave_level", { label: "return", step: () => null }).step(w.view, w.act)?.code).toBe("ascend");
  });

  it("cancels a DL2 restock commitment when DL1 loses its usable return route", () => {
    const w = world({ map: ["#########", "#<.@..>,#", "#########"],
      player: { cls: "Mage", depth: 2, level: 7, maxLevel: 7, hp: 58, maxHp: 58, gold: 589 },
      pack: ["5 Rations of Food", "5 Flasks of Oil"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    journey.apply(offers("explore", "leave_level", "descend"), w.view, defaultPersona(), new Set(), false);
    expect(journey.returning()).toBe(true);
    const cell = w.view.cell;
    Object.assign(w.view, { cell: (x: number, y: number) => {
      const square = cell(x, y);
      return w.view.player().depth === 1 && square?.feat === FEAT.UP_STAIR ? { ...square, feat: FEAT.FLOOR } : square;
    } });
    w.setPlayer({ depth: 1 });
    w.advance(10);
    const out = journey.apply(offers("explore", "leave_level", "descend"), w.view, defaultPersona(), new Set(), false);
    expect(journey.returning()).toBe(false);
    expect(out.map((offer) => offer.goal)).toContain("descend");
    w.setPack(["5 Rations of Food", "5 Flasks of Oil", "3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door"]);
    w.advance(10);
    journey.apply(offers("explore", "leave_level", "descend"), w.view, defaultPersona(), new Set(), false);
    expect(journey.returning()).toBe(false);
  });

  it("compares a destination shortage without an independent supplies veto", () => {
    let time = 0;
    const logs: string[] = [];
    const w = world({ map: ["#########", "#<.@..>,#", "#########"],
      player: { cls: "Mage", depth: 1, level: 7, maxLevel: 7, hp: 58, maxHp: 58, gold: 589 },
      pack: ["5 Rations of Food", "5 Flasks of Oil"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => time, (line) => logs.push(line));
    journey.dive(w.view, defaultPersona());
    time = 30 * 60000;
    w.advance(100);
    expect(journey.dive(w.view, defaultPersona()).allowed).toBe(true);
    const parts = logs.filter((line) => line.includes('"event":"descent-decision"')).map((line) => JSON.parse(line));
    const event = Object.assign({}, ...parts.filter((part) => part.id === parts.at(-1).id));
    expect(event.unmet.map((row: unknown[]) => row[0])).not.toContain("destinationSupplies");
    expect(event.candidates.some((row: unknown[]) => row[0] === "descend" && row[2] === null)).toBe(true);
  });

  it.each([17, 15])("does not send a level 1 character home at %i HP when town cannot replace its escape", (hp) => {
    const logs: string[] = [];
    const w = world({ map: ["#########", "#<.@...,#", "#########"],
      player: { depth: 1, level: 1, maxLevel: 1, hp, maxHp: 17, gold: 0 },
      pack: ["2 Rations of Food", "a Potion of Cure Light Wounds"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => 0, (line) => logs.push(line));
    const result = journey.apply(offers("explore", "rest"), w.view, defaultPersona(), new Set(), false);
    expect(result.some((offer) => offer.goal === "leave_level")).toBe(false);
    expect(logs.filter((line) => line.includes('"event":"town-plan"'))).toEqual([]);
    expect(journey.returning()).toBe(false);
  });

  it("rests a small injury locally instead of taking a low-value distant reserve trip", () => {
    const w = world({ map: ["#".repeat(156), "#<" + ".".repeat(148) + "@....#", "#".repeat(156)],
      player: { depth: 1, level: 6, maxLevel: 6, hp: 59, maxHp: 60, gold: 18 },
      pack: ["5 Rations of Food", "a Potion of Cure Light Wounds"], worn: ["a Wooden Torch (5000 turns)"] });
    const journey = createJourney(w.terrain);
    expect(journey.apply(offers("rest", "explore"), w.view, defaultPersona(), new Set(), false).some((offer) => offer.goal === "leave_level")).toBe(false);
  });
});


it("scales fast pack departure with appetite and ignores a lone or slower creature", () => {
  const w = world({ map: ROOM, player: { depth: 1, level: 2, speed: 110 },
    monsters: [3, 4].map((x) => ({ grid: { x, y: 1 }, race: "cave spider", speed: 115, level: 2 })) });
  expect(fastPackOverwhelms(w.view, archetype("coward"))).toBe(true);
  expect(fastPackOverwhelms(w.view, defaultPersona())).toBe(true);
  expect(fastPackOverwhelms(w.view, archetype("diver"))).toBe(false);
  w.setPlayer({ speed: 115 });
  expect(fastPackOverwhelms(w.view, defaultPersona())).toBe(false);
  w.setPlayer({ speed: 110 });
  w.setMonsters([{ grid: { x: 3, y: 1 }, race: "cave spider", speed: 115, level: 2 }]);
  expect(fastPackOverwhelms(w.view, defaultPersona())).toBe(false);
});

const RANGER_KIT = ["8 Potions of Cure Light Wounds", "8 Scrolls of Phase Door", "8 Rations of Food", "4 Wooden Torches (5000 turns)", "4 Potions of Neutralize Poison"];
const RANGER_CORRIDOR = [
  "#########",
  "#,,.....#",
  "#<@.*..G#",
  "#......>#",
  "#########",
];

function shelfWare(name: string, index: number, price: number, number: number) {
  return { ...itemNamed(name, 0), index, price, number };
}

function generalShelf(): StoreView {
  return {
    feat: FEAT.GENERAL,
    featName: "General Store",
    isHome: false,
    owner: { name: "keeper", purse: 3000 },
    stock: [shelfWare("5 Rations of Food", 0, 3, 5), shelfWare("12 Bolts (1d5)", 1, 2, 12)],
  } as StoreView;
}

function loggedEvent(lines: readonly string[], event: string): Record<string, unknown> {
  const parts = lines.filter((line) => line.startsWith("{")).flatMap((line) => {
    const row = JSON.parse(line) as Record<string, unknown>;
    return row.event === event ? [row] : [];
  });
  const combined: Record<string, unknown> = {};
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      if (["part", "field", "row", "offset", "json"].includes(key)) continue;
      const previous = combined[key];
      combined[key] = Array.isArray(value) && Array.isArray(previous) ? [...previous, ...value] : value;
    }
  }
  return combined;
}

function removedAction(row: Record<string, unknown>, action: string): unknown {
  const candidates = row.candidates;
  if (!Array.isArray(candidates)) return undefined;
  const match = candidates.find((candidate) => Array.isArray(candidate) && candidate[0] === action);
  return Array.isArray(match) ? match[2] : undefined;
}

function rangerResupply(floorName: string) {
  const lines: string[] = [];
  const w = suppliedWorld({
    map: RANGER_CORRIDOR,
    player: { cls: "Ranger", depth: 0, maxDepth: 3, level: 4, maxLevel: 4, hp: 40, maxHp: 40, gold: 8 },
    worn: ["a Short Bow", "a Wooden Torch (5000 turns)"],
    pack: RANGER_KIT,
    floor: [{ x: 2, y: 3, name: "a Ration of Food" }, { x: 4, y: 2, name: "a Cloak [1,+0]" }, { x: 4, y: 2, name: floorName }],
    stores: [generalShelf()],
  });
  const planner = createGoalPlanner({
    cfg: defaultCfg(),
    terrain: w.terrain,
    persona: defaultPersona(),
    log: (line) => lines.push(line),
    reflex: true,
    chaos: false,
    rng: () => 0.5,
    now: () => 0,
  });
  w.moveTo({ x: 7, y: 2 });
  planner.rules!(w.view, "Squire plays by its own rules.");
  w.moveTo({ x: 2, y: 2 });
  w.setPlayer({ depth: 3, maxDepth: 3 });
  w.setStores([]);
  w.advance(20);
  lines.length = 0;
  const decision = planner.rules!(w.view, "Squire plays by its own rules.");
  const plan = "plan" in decision ? decision.plan : null;
  const command = plan?.step(w.view, w.act) ?? null;
  return { w, lines, command, plan };
}

describe("shallow ranger ammunition", () => {
  it("prices launcher ammunition from the price floor when no shop has been seen", () => {
    const w = suppliedWorld({
      map: ["#####", "#.@.#", "#####"],
      player: { cls: "Ranger", depth: 3, maxDepth: 3, level: 4, maxLevel: 4, hp: 40, maxHp: 40, gold: 8 },
      worn: ["a Short Bow", "a Wooden Torch (5000 turns)"],
      pack: RANGER_KIT,
    });
    const plan = restockPlan(w.view, defaultPersona());
    expect(plan.purchases.some((purchase) => purchase.kind === "ammo" && purchase.price === 1)).toBe(true);
  });

  it("walks to checked arrows when the seen shelf cannot fund the launcher", () => {
    const { w, lines, command, plan } = rangerResupply("12 Arrows (1d4)");
    const persona = defaultPersona();
    const short = supplyNeeds(w.view, readPack(w.view), persona).filter((need) => need.have < need.want && need.kind !== "recall");
    expect(short.map((need) => need.kind)).toEqual(["ammo"]);
    expect(offensiveShortfall(w.view, persona)?.kind).toBe("ammo");
    const descent = loggedEvent(lines, "descent-decision");
    const town = loggedEvent(lines, "town-decision");
    expect(descent.routeChecked).toBe(true);
    expect(descent.allowed).toBe(false);
    expect(removedAction(descent, "descend")).toBe("offensive-stock");
    expect(removedAction(descent, "resupply")).toBe("no-valuable-purchase-route");
    expect(town.reason).toBe("offensive stock");
    expect(town.actionable).toBe(false);
    expect(town.restockValue).toBe(0);
    expect(removedAction(town, "resupply")).toBe("no-affordable-unmet-purchases");
    expect(command, lines.filter((line) => line.startsWith("goal:")).join(" | ")).toEqual({ code: "walk", dir: 6 });
    expect(lines.some((line) => line.startsWith("goal: fetch"))).toBe(true);
    w.moveTo({ x: 3, y: 2 });
    w.advance(10);
    expect(plan?.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 4, y: 2 });
    w.advance(10);
    expect(plan?.step(w.view, w.act)).toEqual({ code: "pickup", args: { floor: 1 } });
    w.setPack([...RANGER_KIT, "12 Arrows (1d4)"]);
    expect(offensiveShortfall(w.view, persona)).toBeNull();
  });

  it("keeps the stair closed when the shelf and the floor have no launcher ammunition", () => {
    const { w, lines, command } = rangerResupply("12 Bolts (1d5)");
    const persona = defaultPersona();
    expect(offensiveShortfall(w.view, persona)?.kind).toBe("ammo");
    const descent = loggedEvent(lines, "descent-decision");
    const town = loggedEvent(lines, "town-decision");
    expect(descent.routeChecked).toBe(true);
    expect(descent.allowed).toBe(false);
    expect(removedAction(descent, "descend")).toBe("offensive-stock");
    expect(removedAction(descent, "resupply")).toBe("no-valuable-purchase-route");
    expect(town.actionable).toBe(false);
    expect(town.restockValue).toBe(0);
    expect(removedAction(town, "resupply")).toBe("no-affordable-unmet-purchases");
    expect(command, lines.filter((line) => line.startsWith("goal:")).join(" | ")).toEqual({ code: "walk", dir: 8 });
    expect(lines.some((line) => line.startsWith("goal: fetch") || line.startsWith("goal: descend"))).toBe(false);
  });

  it("counts compatible pebbles and shots toward the sling reserve", () => {
    const w = suppliedWorld({
      map: RANGER_CORRIDOR,
      player: { cls: "Ranger", depth: 3, maxDepth: 3, level: 4 },
      worn: ["a Sling (x2) (+0,+0)", "a Wooden Torch (5000 turns)"],
      pack: ["8 Rounded Pebbles (1d2)", "8 Mithril Shots (2d4)", "20 Arrows (1d4)"],
    });
    const persona = defaultPersona();
    const need = supplyNeeds(w.view, readPack(w.view), persona).find((entry) => entry.kind === "ammo");
    expect(need).toMatchObject({ name: "Iron Shot", have: 16 });
    expect(offensiveShortfall(w.view, persona)).toBeNull();
    w.setPack(["20 Arrows (1d4)"]);
    expect(offensiveShortfall(w.view, persona)).toMatchObject({ kind: "ammo", have: 0 });
  });
});
