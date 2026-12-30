import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { FEAT, itemNamed, suppliedWorld, world, type WorldSpec } from "../harness.js";
import { defaultCfg } from "../settings.js";
import type { Answer, ChoiceQuestion } from "./systemone.js";
import { answerKeyOf, createGoalPlanner, escapeShare, GOAL_POLICY_VERSION, healthBand, QUESTION_PACK_VERSION, RECALL_WAIT_TURNS, recallPending, SAFETY_GOALS, threatIndex, townErrand, type GoalDigest } from "./goals.js";
import { archetype, defaultPersona } from "../persona/persona.js";
import { createBrain, type Question, type Reflex } from "./brain.js";
import { JEV } from "./backend.js";
import { harmlessKind } from "./threat-model.js";
import { pruneDominated } from "./tactics.js";
import { createTally } from "./tally.js";
import type { AgentView, LoadoutSimulation } from "@rpgm-tools/neo-angband-core";
import { gearCandidates } from "../gear/compare.js";
import { goalLabel, goalOfCommand } from "../knight.js";
import { healingAmount } from "./combat-kit.js";
import { pursuitsFor } from "../strategy/pursuits.js";
import { DIRECTIONS, steps } from "../grid.js";
import { createJourney } from "../strategy/journey.js";
import { readinessThreshold } from "../strategy/readiness.js";
import { createDecisionMemory, stuckThresholds } from "./decision-memory.js";

const CORRIDOR = ["########", "#.@....#", "#.#### #", "########"];

it("scales escape spending with Escapes without inventing an executable scroll", () => {
  const costs = [0, 50, 100].map((escapes) => {
    const w = world({ map: CORRIDOR, player: { depth: 2, hp: 5, maxHp: 40 }, pack: ["2 Scrolls of Phase Door"], monsters: [{ grid: { x: 3, y: 1 }, level: 5, hp: 100, maxHp: 100 }] });
    const persona = defaultPersona();
    persona.sliders.escapes = escapes;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona, reflex: false, log: () => {} });
    const q = asked(p.ask(w.view));
    const cost = q.context.offers.find((offer) => offer.goal === "phase")?.cost;
    w.setPack([]);
    const choice = p.choose(pick("phase"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a guarded Phase plan");
    expect(choice.plan.step(w.view, w.act)?.code).not.toBe("read");
    return cost;
  });
  expect(costs).toEqual([1.5, 1, 0.5]);
});

it("closes one engagement on a public kill event with its oil expenditure", () => {
  const w = world({ map: ["########", "#<@....#", "########"], player: { depth: 1, level: 1, maxLevel: 1 }, worn: ["a Dagger (1d4) (+0,+0)"], pack: ["6 Flasks of Oil"],
    monsters: [{ id: 1, grid: { x: 5, y: 1 }, hp: 3, maxHp: 3, raceFlags: ["NEVER_BLOW"] }] });
  const { p, logged } = planner(w);
  const q = asked(p.ask(w.view));
  const choice = p.choose(pick("throw_oil"), q.context, w.view);
  if (!("plan" in choice)) throw new Error("expected an oil throw");
  expect(choice.plan.step(w.view, w.act)?.code).toBe("throw");
  w.advance(10);
  w.setPack(["5 Flasks of Oil"]);
  w.setMonsters([]);
  Object.assign(w.view, { combatEvents: () => [{ attacker: "player", target: { monster: 1 }, kind: "ranged", hit: true, died: true, grid: { x: 5, y: 1 } }] });
  p.observe?.(w.view);
  p.observe?.(w.view);
  const episodes = logged.filter((line) => line.includes('"event":"combat-episode"')).map((line) => JSON.parse(line));
  expect(episodes).toHaveLength(1);
  expect(episodes[0]).toMatchObject({ target: { id: 1 }, accepted: true, result: "kill", expenditure: { oil: 1 }, elapsedTurns: 10 });
});

it("retains observed mana spending when recovery later refills it within an engagement", () => {
  const w = world({ map: ["########", "#<@....#", "########"], player: { cls: "Mage", depth: 1, level: 1, maxLevel: 1, sp: 4, maxSp: 4 }, pack: ["Magic for Beginners"],
    spells: [{ name: "Magic Missile", sidx: 0, mana: 2, fail: 0 }], monsters: [{ id: 1, grid: { x: 5, y: 1 }, hp: 12, maxHp: 12, raceFlags: ["NEVER_BLOW"] }] });
  const { p, logged } = planner(w);
  const q = asked(p.ask(w.view));
  const choice = p.choose(pick("cast_attack"), q.context, w.view);
  if (!("plan" in choice)) throw new Error("expected a spell");
  expect(choice.plan.step(w.view, w.act)?.code).toBe("cast");
  w.advance(10);
  w.setPlayer({ sp: 2 });
  p.observe?.(w.view);
  w.setPlayer({ sp: 4 });
  w.setMonsters([]);
  Object.assign(w.view, { combatEvents: () => [{ attacker: "player", target: { monster: 1 }, kind: "spell", hit: true, died: true, grid: { x: 5, y: 1 } }] });
  p.observe?.(w.view);
  const episode = logged.filter((line) => line.includes('"event":"combat-episode"')).map((line) => JSON.parse(line));
  expect(episode).toHaveLength(1);
  expect(episode[0].expenditure.mana).toBe(2);
});

it("ends the old character history before an identical external replacement and logs actual participation", () => {
  const w = world({ map: ["#######", "#<@..,#", "#######"], player: { depth: 1, level: 1, maxLevel: 1, exp: 0, maxExp: 0 } });
  let identity = "first";
  Object.assign(w.view, { characterKey: () => identity });
  const { p, logged } = planner(w);
  const q = asked(p.ask(w.view));
  p.choose(pick("explore"), q.context, w.view, "jev-1.13");
  p.choose(pick("explore"), q.context, w.view, "jev-1.13");
  identity = "second";
  w.setPlayer({ depth: 0 });
  p.observe?.(w.view);
  const events = logged.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  expect(events.filter((event) => event.event === "character-birth").map((event) => event.character)).toEqual([0, 1]);
  expect(events.filter((event) => event.event === "death-actions").map((event) => event.character)).toEqual([0]);
  expect(events.filter((event) => event.event === "judgment-participation")).toHaveLength(1);
});

it("samples exploration records without losing the last twenty actions at external replacement", () => {
  let time = 0;
  const row = `#.@${".".repeat(80)},#`;
  const w = world({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0, status: { food: 500 } }, worn: ["a Wooden Torch (5000 turns)"] });
  const lines: string[] = [];
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: (line) => lines.push(line), chaos: false, now: () => time });
  for (let index = 0; index < 21; index++) {
    time = index * 100;
    const q = reflexed(p.ask(w.view));
    const command = q.plan.step(w.view, w.act);
    expect(command?.code).toBe("walk");
    const direction = DIRECTIONS.find((dir) => dir.key === command?.dir)!;
    w.moveTo({ x: w.at().x + direction.dx, y: w.at().y + direction.dy });
    w.advance(10);
    q.plan.end?.(w.view);
  }
  w.setPlayer({ depth: 0, level: 1, maxLevel: 1, exp: 0, maxExp: 0 });
  p.observe?.(w.view);
  const events = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  expect(events.filter((event) => event.event === "action-command")).toHaveLength(3);
  expect(events.filter((event) => event.event === "action-result")).toHaveLength(3);
  expect(events.filter((event) => event.event === "death-actions").flatMap((event) => event.actions ?? [])).toHaveLength(20);
});

it.each(["damage", "blocked", "creature", "status"])("retains a sampled exploration command when its result has %s", (change) => {
  let time = 0;
  const w = world({ map: ["##########", "#.@.....,#", "##########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0, status: { food: 500 } }, worn: ["a Wooden Torch (5000 turns)"] });
  const lines: string[] = [];
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: (line) => lines.push(line), chaos: false, now: () => time });
  for (let index = 0; index < 2; index++) {
    time = index * 100;
    const q = reflexed(p.ask(w.view));
    const command = q.plan.step(w.view, w.act);
    expect(command?.code).toBe("walk");
    const direction = DIRECTIONS.find((dir) => dir.key === command?.dir)!;
    if (index === 0 || change !== "blocked") w.moveTo({ x: w.at().x + direction.dx, y: w.at().y + direction.dy });
    if (index === 1 && change === "damage") w.setPlayer({ hp: 30 });
    if (index === 1 && change === "status") w.setPlayer({ status: { afraid: 10 } });
    if (index === 1 && change === "creature") w.setMonsters([{ grid: { x: 6, y: 1 }, hp: 10, maxHp: 10 }]);
    w.advance(10);
    q.plan.end?.(w.view);
  }
  const events = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  expect(events.filter((event) => event.event === "action-command")).toHaveLength(2);
  expect(events.filter((event) => event.event === "action-result")).toHaveLength(2);
});

it.each([true, false])("links twenty actions at death with a terminal input available %s", (terminal) => {
  const w = world({ map: ["#######", "#.@...#", "#######"], player: { cls: "Warrior", depth: 1, level: 5, maxLevel: 5, hp: 100, maxHp: 100, blows: 100, gold: 0 },
    worn: ["a Dagger (1d4) (+0,+0)", "a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food"],
    monsters: [{ grid: { x: 3, y: 1 }, hp: 2, maxHp: 2 }], monsterRecall: () => "It can bite to hurt (1d1)." });
  const lines: string[] = [];
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, reflex: false, log: (line) => lines.push(line) });
  for (let index = 0; index < 21; index++) {
    const q = p.ask(w.view);
    if ("handBack" in q) throw new Error(q.handBack);
    const choice = p.choose(pick("fight"), q.context, w.view);
    if (!("plan" in choice)) throw new Error(choice.handBack);
    expect(choice.plan.step(w.view, w.act)?.code).toBe("melee");
    w.setPlayer({ hp: 99 - index, exp: w.view.player().exp + 1 });
    w.setMonsters([{ id: index + 2, grid: { x: 3, y: 1 }, hp: 2, maxHp: 2, level: 1 }]);
    w.advance(10);
    choice.plan.end?.(w.view);
  }
  if (terminal) { w.setPlayer({ hp: 0, dead: true }); p.observe?.(w.view); }
  else p.death?.(w.view);
  const records = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const command = records.find((record) => record.event === "action-command");
  const offer = records.find((record) => record.event === "action-offer" && record.id === command.decision);
  expect(offer.forecast).toMatchObject({ hp: { exact: true }, endpoint: "kill:1", horizon: expect.any(Number), recontact: expect.any(Number) });
  expect(records.find((record) => record.event === "action-result" && record.id === command.id)).toMatchObject({ hpDelta: -1, elapsed: 10 });
  const actions = records.filter((record) => record.event === "death-actions").flatMap((record) => record.actions ?? []);
  expect(actions).toHaveLength(20);
  expect(actions[0][0]).not.toBe(command.id);
  expect(lines.filter((line) => line.startsWith("{")).every((line) => line.length <= 1800)).toBe(true);
});

it("records a refused offered item command with its exact reason", () => {
  const w = world({ map: ["#######", "#.@...#", "#######"], player: { depth: 2, hp: 8, maxHp: 40 }, pack: ["a Scroll of Phase Door"],
    monsters: [{ grid: { x: 3, y: 1 }, level: 10, hp: 100, maxHp: 100 }] });
  const { p, logged } = planner(w);
  const q = p.ask(w.view);
  if ("handBack" in q) throw new Error(q.handBack);
  const choice = p.choose(pick("phase"), q.context, w.view);
  if (!("plan" in choice)) throw new Error(choice.handBack);
  w.setPack([]);
  expect(choice.plan.step(w.view, w.act)).toBeNull();
  const refused = logged.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).find((record) => record.event === "action-refused");
  expect(refused).toMatchObject({ goal: "phase", command: { code: "read" } });
  expect(refused.reason).toContain("no longer carried");
});

it("takes useful training while injured and prepared with another harmless creature awake", () => {
  const w = world({ map: ["#########", "#.@.....#", "#########"], player: { cls: "Warrior", depth: 1, level: 5, maxLevel: 5, hp: 35, maxHp: 40, blows: 100, gold: 0 },
    worn: ["a Dagger (1d4) (+0,+0)", "a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food"],
    monsters: [{ id: 1, grid: { x: 3, y: 1 }, level: 1, hp: 2, maxHp: 2 }, { id: 2, grid: { x: 7, y: 1 }, raceFlags: ["NEVER_BLOW"], level: 0 }],
    monsterRecall: () => "It can bite to hurt (1d1)." });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
  const q = reflexed(p.rules!(w.view, "useful training"));
  expect(q.reflex).toBe("safe experience in sight");
  expect(q.answers["goal"]).toMatchObject({ choice: "fight" });
  expect(q.plan.step(w.view, w.act)?.code).toBe("melee");
});

it.each([36, 16, 8])("spends cures before escapes in a winnable physical fight at %i HP", (hp) => {
  const w = world({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
    player: { cls: "Warrior", depth: 1, level: 2, maxLevel: 2, hp, maxHp: 36, blows: 100 },
    pack: ["5 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "5 Rations of Food"],
    worn: ["a Dagger (1d4) (+0,+0)", "a Wooden Torch (5000 turns)"],
    monsters: [{ grid: { x: 4, y: 2 }, race: "giant yellow centipede", level: 1, hp: 30, maxHp: 30 }],
    monsterRecall: () => "It can bite to hurt (1d4)." });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
  const q = reflexed(p.rules!(w.view, "shallow fight"));
  expect(q.answers["goal"]).toMatchObject({ choice: hp === 36 ? "fight" : "heal" });
  expect(q.plan.step(w.view, w.act)?.code).toBe(hp === 36 ? "melee" : "quaff");
});

describe("round 13 hunger and progress", () => {
  it.each([archetype("coward"), defaultPersona(), archetype("diver"), archetype("berserker")])("never idles during 60 hungry turns with a reachable frontier for $name", (persona) => {
    const row = `#.@${".".repeat(80)},#`;
    const w = world({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0, status: { food: 500 } }, worn: ["a Wooden Torch (5000 turns)"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona, log: () => {}, chaos: false, now: () => 0 });
    for (let i = 0; i < 60; i++) {
      const q = reflexed(p.ask(w.view));
      expect(q.answers["goal"]).toMatchObject({ choice: "explore" });
      const command = q.plan.step(w.view, w.act);
      expect(command?.code).toBe("walk");
      const direction = DIRECTIONS.find((dir) => dir.key === command?.dir)!;
      w.moveTo({ x: w.at().x + direction.dx, y: w.at().y + direction.dy });
      w.advance(10);
      q.plan.end?.(w.view);
    }
    expect(w.at().x).toBeGreaterThan(50);
  });

  it.each([5, 30])("fetches food at x=%i before nearer optional loot when hungry", (x) => {
    const row = `#.@${".".repeat(35)},#`;
    const w = world({ map: ["#".repeat(row.length), row, "#".repeat(row.length)], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 0, status: { food: 500 } },
      worn: ["a Wooden Torch (5000 turns)"], floor: [{ x: 1, y: 1, name: "a Potion of Cure Light Wounds" }, { x, y: 1, name: "a Ration of Food" }] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, now: () => 0 });
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "fetch" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("heads for town before training or descending when hungry and foodless", () => {
    const w = world({ map: ["#########", "#<@..>.,#", "#########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 31, maxHp: 31, gold: 20, status: { food: 500 } }, worn: ["a Wooden Torch (5000 turns)"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, now: () => 0 });
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "leave_level" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });
});

describe("round 8 quiet tactics", () => {
  it("caps endure after three undamaged commands even while fear persists", () => {
    const w = world({ map: ["###", "#@#", "###"], player: { depth: 1, hp: 6, maxHp: 13, status: { afraid: 10 } } });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, focus: () => new Set(["endure"]) });
    for (let i = 0; i < 3; i++) {
      const q = p.ask(w.view);
      if ("handBack" in q) throw new Error(q.handBack);
      expect(offered(q)).toContain("endure");
      const choice = p.choose(pick("endure"), q.context, w.view);
      if (!("plan" in choice)) throw new Error(choice.handBack);
      expect(choice.plan.step(w.view, w.act)?.code).toBe("hold");
      w.advance(10);
      choice.plan.end?.(w.view);
    }
    expect(reflexed(p.ask(w.view)).plan.step(w.view, w.act)).not.toBeNull();
  });

  it("does not flee a fast creature with a known harmless blow on DL1", () => {
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player: { depth: 1, level: 1, maxLevel: 1, hp: 13, maxHp: 13 },
      monsters: [{ grid: { x: 4, y: 1 }, race: "village idiot", level: 0, speed: 120,
        knownCombat: { blows: [{ method: "DROOL", effect: "NONE", damage: null }], averageHp: null, health: "unhurt", status: [], spellFrequency: null, innateFrequency: null } }] });
    const q = planner(w).p.ask(w.view);
    expect(offered(q)).not.toContain("leave_level");
    expect(offered(q)).not.toContain("retreat");
    expect(offered(q)).not.toContain("endure");
  });
});

describe("round 7 early survival", () => {
  const classes = ["Warrior", "Mage", "Priest", "Rogue", "Ranger", "Paladin", "Druid", "Necromancer", "Blackguard"];

  it.each(classes)("recovers a fragile %s before exploring, including widened offers", (cls) => {
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player: { cls, depth: 1, level: 2, maxLevel: 2, hp: 6, maxHp: 13 } });
    const { p } = planner(w, true);
    const recovery = reflexed(p.ask(w.view));
    expect(recovery.answers["goal"]).toMatchObject({ choice: "rest" });
    expect(offered(recovery)).not.toContain("explore");
    expect(recovery.plan.step(w.view, w.act)?.code).toBe("rest");
    w.setMonsters([{ grid: { x: 5, y: 1 }, race: "small kobold", asleep: true }]);
    w.advance(10);
    expect(offered(p.ask(w.view))).not.toContain("explore");
    w.setMonsters([]);
    w.setPlayer({ hp: 13 });
    w.advance(51);
    expect(offered(p.ask(w.view))).toContain("explore");
  });

  it.each(classes)("throws oil before closing to melee as a weak %s", (cls) => {
    const w = suppliedWorld({ map: ["##########", "#<@.....,#", "##########"], player: { cls, depth: 1, level: 1, maxLevel: 1, hp: 13, maxHp: 13 },
      pack: ["15 Flasks of Oil"], monsters: [{ grid: { x: 6, y: 1 }, race: "small kobold", hp: 6, maxHp: 6, level: 1 }], monsterRecall: () => "It can hit to hurt (1d3)." });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "throw_oil" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "throw", args: { handle: 1 } });
  });

  it.each(["Fang, Farmer Maggot's Dog", "Grip, Farmer Maggot's Dog", "Bullroarer the Hobbit", "fast hunter"])("takes the arrival up stair before %s reaches a level 4 character", (race) => {
    const w = suppliedWorld({ map: ["##########", "#<@.....,#", "##########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 40, maxHp: 40 },
      monsters: [{ grid: { x: 6, y: 1 }, race, speed: 120, raceFlags: race === "fast hunter" ? [] : ["UNIQUE"] }] });
    w.moveTo({ x: 1, y: 1 });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "leave_level" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("ascend");
  });

  it("cures confusion beside a mushroom instead of repeatedly walking at random", () => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"], player: { depth: 1, level: 3, maxLevel: 3, hp: 14, maxHp: 28, status: { confused: 5 } },
      monsters: [{ grid: { x: 4, y: 2 }, race: "grey mushroom patch", raceFlags: ["NEVER_MOVE"] }], monsterRecall: () => "It can touch to confuse (1d4)." });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "heal" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("quaff");
    expect(offered(q)).not.toContain("explore");
  });

  it("cancels an exploration step when damage takes an early character below the health floor", () => {
    const w = suppliedWorld({ map: ["##########", "#<@.....,#", "##########"], player: { depth: 1, level: 2, maxLevel: 2, hp: 20, maxHp: 20 } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("explore"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected an exploration plan");
    w.setPlayer({ hp: 14 });
    expect(choice.plan.step(w.view, w.act)).toBeNull();
  });

  it("uses the normal shopping plan when the watchdog fires before the opening kit is funded", () => {
    const w = world({ map: ["#########", "#G@.A..>#", "#########"], player: { cls: "Mage", depth: 0, level: 1, maxLevel: 1, gold: 331 },
      pack: ["a Ration of Food"], worn: ["a Wooden Torch (5000 turns)"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, now: () => 0, persona: defaultPersona() });
    p.ask(w.view);
    let recovery = p.watchdog!(w.view, true);
    for (let decision = 0; decision < 4 && recovery === null; decision += 1) recovery = p.watchdog!(w.view, true);
    if (recovery === null || !("plan" in recovery)) throw new Error("expected a watchdog plan");
    expect(recovery.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });

  it.each([false, true])("resets plans and shopping after a respawn with a continuing clock, same class %s", (sameClass) => {
    let time = 0;
    const w = suppliedWorld({ map: ["#########", "#@G..A>,#", "#########"], player: { depth: 1, cls: "Mage", level: 4, maxLevel: 4, maxExp: 100, hp: 30, maxHp: 30 }, pack: ["5 Flasks of Oil"] });
    const memory = createDecisionMemory();
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, now: () => time, reflex: false, decisionMemory: memory });
    const q = p.ask(w.view);
    if ("handBack" in q) throw new Error("expected an old decision");
    const old = "reflex" in q ? q : p.choose(pick("explore"), q.context, w.view);
    if (!("plan" in old)) throw new Error("expected an old plan");
    time = 12 * 60000;
    w.advance(5000);
    w.setPlayer({ depth: 0, cls: sameClass ? "Mage" : "Rogue", level: 1, maxLevel: 1, exp: 0, maxExp: 0, maxDepth: 0, hp: 13, maxHp: 13, gold: 300 });
    w.setPack([]);
    expect(old.plan.step(w.view, w.act)).toBeNull();
    expect(offered(p.ask(w.view))).toContain("shop");
    expect(memory.facts(w.view, null).turnsWithoutExperience).toBe(0);
    w.setPack(["15 Flasks of Oil", "2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    w.setPlayer({ gold: 0 });
    const supplied = p.ask(w.view);
    expect(offered(supplied)).toContain("descend");
    w.setPlayer({ depth: 1 });
    w.advance(10);
    expect(offered(p.ask(w.view))).not.toContain("descend");
    w.setPlayer({ level: 2, maxLevel: 2 });
    w.advance(10);
    expect(offered(p.ask(w.view))).toContain("descend");
  });

  it("rejects the previous character's answer even when the watchdog detected replacement first", () => {
    const w = suppliedWorld({ map: ["#########", "#@G..A>,#", "#########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 40, maxHp: 40 } });
    const { p } = planner(w);
    const q = p.ask(w.view);
    if ("handBack" in q) throw new Error("expected a decision");
    w.setPlayer({ depth: 0, level: 1, maxLevel: 1, exp: 0, maxExp: 0, maxDepth: 0, gold: 300 });
    w.setPack([]);
    w.advance(1000);
    p.watchdog!(w.view, false);
    const choice = p.choose(pick("descend"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected fresh shopping");
    expect(choice.plan.label).toBe("shop for supplies");
  });

  it("recovers some other way once shopping has come to nothing on the same turn", () => {
    const w = world({ map: ["##########", "#@..G..A>#", "##########"], player: { depth: 0, level: 1, maxLevel: 1, hp: 13, maxHp: 13, gold: 300 }, pack: [] });
    const { p } = planner(w);
    const first = p.recover!(w.view, "nothing else is left").plan;
    expect(first.label).toBe("shop for supplies");
    /* An empty purse stands in for any trip that finds nothing to do once it sets off. No game time passes. */
    w.setPlayer({ gold: 0 });
    expect(first.step(w.view, w.act)).toBeNull();
    w.setPlayer({ gold: 300 });
    const second = p.recover!(w.view, "nothing else is left").plan;
    expect(second.label).not.toBe("shop for supplies");
    expect(second.step(w.view, w.act)).not.toBeNull();
    w.advance(10);
    expect(p.recover!(w.view, "nothing else is left").plan.label).toBe("shop for supplies");
  });
});

describe("corpus progress regressions", () => {
  it.each(["spell", "oil", "bow", "wand"])("clears the DL1 floating eye from range with a %s before more exploration", (attack) => {
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player: { cls: "Necromancer", depth: 1, level: 3, maxLevel: 3, hp: 19, maxHp: 19, sp: 6, maxSp: 6 },
      monsters: [{ grid: { x: 5, y: 1 }, race: "floating eye", hp: 11, maxHp: 11, level: 1 }],
      pack: attack === "oil" ? ["5 Flasks of Oil"] : attack === "wand" ? ["a Wand of Magic Missile (5 charges)"] : [],
      worn: attack === "bow" ? ["a Short Bow (x2)"] : [], quiver: attack === "bow" ? ["20 Arrows"] : [],
      ...(attack === "spell" ? { spells: [{ name: "Nether Bolt", sidx: 0, mana: 1, fail: 5 }] } : {}) });
    const { p } = planner(w, true);
    const q = reflexed(p.ask(w.view));
    const goal = attack === "spell" ? "cast_attack" : attack === "oil" ? "throw_oil" : attack === "bow" ? "shoot" : "aim_wand";
    expect(q.answers["goal"]).toMatchObject({ choice: goal });
    expect(q.context.offers.map((offer) => offer.goal)).not.toContain("fight");
    expect(q.context.offers.map((offer) => offer.goal)).not.toContain("retreat");
    expect(q.plan.step(w.view, w.act)?.code).toBe(attack === "spell" ? "cast" : attack === "oil" ? "throw" : attack === "bow" ? "fire" : "aim");
    w.setMonsters([]);
    w.advance(51);
    expect(offered(p.ask(w.view))).toContain("explore");
  });

  it("recovers mana outside a fixed hazard's reach when no ranged attack is currently usable", () => {
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player: { cls: "Mage", depth: 1, level: 3, maxLevel: 3, hp: 19, maxHp: 19, sp: 0, maxSp: 6 },
      monsters: [{ grid: { x: 5, y: 1 }, race: "floating eye", level: 1 }], spells: [{ name: "Magic Missile", sidx: 0, mana: 1 }] });
    const { p } = planner(w, true);
    const q = p.ask(w.view);
    expect(offered(q)).toContain("rest");
    expect(offered(q)).not.toContain("retreat");
  });

  it.each(["stairs", "Recall"])("clears the town pursuer after %s and explores the arrival frontier", () => {
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player: { depth: 0, hp: 19, maxHp: 19, level: 3, maxLevel: 3 }, monsters: [{ grid: { x: 3, y: 1 }, race: "squint-eyed rogue" }] });
    const { p } = planner(w);
    p.ask(w.view);
    w.setPlayer({ depth: 1 });
    w.setMonsters([]);
    w.advance(10);
    const q = p.ask(w.view);
    expect(offered(q)).toContain("explore");
    expect(offered(q)).not.toEqual(["leave_level"]);
  });

  it("clears threat memory when API 2 replaces the floor at the same depth", () => {
    let levelId = 1;
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 19, maxHp: 20 }, monsters: [{ grid: { x: 3, y: 1 }, race: "soldier" }] });
    Object.assign(w.view, { knownLevel: () => ({ levelId }) });
    const { p } = planner(w);
    p.ask(w.view);
    w.setMonsters([]);
    levelId = 2;
    w.advance(10);
    expect(offered(p.ask(w.view))).toContain("rest");
  });

  it("keeps an overdue depth target in the decision facts while danger blocks a dive", () => {
    let time = 0;
    const w = suppliedWorld({ map: ["########", "#<@...>#", "########"], player: { depth: 1, level: 5, maxLevel: 5, hp: 30, maxHp: 40 }, monsters: [{ grid: { x: 4, y: 1 }, race: "soldier", level: 5 }] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, now: () => time });
    p.ask(w.view);
    time = 7 * 60000;
    w.advance(10);
    const q = asked(p.ask(w.view));
    expect(String(q.request.state["dive_schedule"])).toContain("the target was DL2 by minute 4");
    expect(String(q.request.state["dive_schedule"])).toContain("persona slack of 3.0 minutes");
    expect(offered(q)).not.toEqual(["descend"]);
  });

  it.each([false, true])("escapes a reserve deadlock through the controller with reflexes %s", (reflex) => {
    let time = 0;
    const w = world({ map: ["########", "#<@...>#", "########"], player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 5, maxLevel: 5, hp: 38, maxHp: 38, gold: 0 }, pack: ["4 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex, now: () => time });
    const brain = createBrain({ backend: JEV, planner: p, tally: createTally({ perSessionUsd: 0, perDayUsd: 0 }), send: () => new Promise(() => {}), token: () => ({ epoch: 1, revision: 1 }), now: () => time, log: () => {}, status: () => {}, gauge: (view) => ({ turn: view.turn(), hp: view.player().hp, depth: view.player().depth }) });
    brain.controller(w.view, w.act);
    time = 60000;
    w.advance(10);
    expect(brain.controller(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 6, y: 1 });
    w.advance(10);
    expect(brain.controller(w.view, w.act)).toEqual({ code: "descend" });
  });

  it.each([false, true])("never widens into completed town exploration with reflexes %s", (reflex) => {
    const w = world({ map: ["########", "#@..>.,#", "########"], player: { depth: 0, gold: 0, maxDepth: 0 }, pack: [], worn: [] });
    const { p } = planner(w, reflex);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const q = p.ask(w.view);
      if ("handBack" in q) break;
      expect(offered(q)).not.toContain("explore");
      const choice = "reflex" in q ? q : p.choose(pick(q.context.offers[0]!.goal), q.context, w.view);
      if (!("plan" in choice)) break;
      choice.plan.step(w.view, w.act);
      choice.plan.step(w.view, w.act);
      w.advance(10);
    }
  });

  it("keeps starvation out of unseen-attacker choices and retains a food action", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 40, maxHp: 40, status: { food: 50 } } });
    const { p } = planner(w);
    p.ask(w.view);
    w.advance(10);
    w.setPlayer({ hp: 35 });
    const q = p.ask(w.view);
    expect(offered(q)).toContain("eat");
    expect(offered(q)).not.toContain("swing_unseen");
    expect(reflexed(q).plan.step(w.view, w.act)?.code).toBe("eat");
  });
});

describe("decision memory in the planner", () => {
  it("withholds another quiet refresh until hunting resumes", () => {
    const w = suppliedWorld({ map: ["########", "#<@...>#", "########"], player: { cls: "Mage", depth: 1, level: 1, maxLevel: 1, hp: 12, maxHp: 12 }, pack: ["5 Flasks of Oil"] });
    const memory = createDecisionMemory();
    memory.begin("leave_level", w.view);
    w.advance(stuckThresholds(null).cooldown);
    memory.finish(w.view);
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, decisionMemory: memory });
    expect(offered(p.ask(w.view))).not.toContain("leave_level");
  });

  it("keeps the training minimum after an XP drought", () => {
    const w = suppliedWorld({ map: ["########", "#<@...>#", "########"], player: { cls: "Warrior", depth: 1, level: 1, maxLevel: 1 } });
    const memory = createDecisionMemory();
    memory.observe(w.view);
    w.advance(stuckThresholds(null).cooldown);
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, decisionMemory: memory });
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("descend"), q.context, w.view);
    expect(offered(q)).not.toContain("descend");
    expect(q.context.readiness).toBeUndefined();
    if (!("plan" in choice)) throw new Error("expected a safe plan");
    expect(choice.plan.label).not.toBe("take the stairs down");
  });

  it("offers a known Phase Door after repeated waits without a route onward", () => {
    const w = suppliedWorld({ map: ["#####", "#.@.#", "#####"], player: { depth: 2 } });
    const memory = createDecisionMemory();
    for (let i = 0; i < stuckThresholds(null).repeat; i++) {
      memory.begin("wait", w.view);
      w.advance(10);
      memory.finish(w.view);
    }
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, decisionMemory: memory });
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("phase");
    const choice = p.choose(pick("phase"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a phase plan");
    expect(choice.plan.step(w.view, w.act)?.code).toBe("read");
  });

  it("cures blindness at full HP with a known Cure Light Wounds potion", () => {
    const w = suppliedWorld({ map: ["#######", "#<.@..#", "#######"], player: { depth: 2, hp: 72, maxHp: 72, status: { blind: 1 } } });
    const p = planner(w, true).p;
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "heal" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("quaff");
  });

  it("passes a real turn while safely waiting out blindness without a cure", () => {
    const w = suppliedWorld({ map: ["#####", "#.@.#", "#####"], player: { depth: 2, status: { blind: 1 } } });
    w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    const p = planner(w).p;
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("wait");
    const choice = p.choose(pick("wait"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a wait plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "hold" });
  });

  it("keeps a visible weak sleeper available instead of offering a refresh", () => {
    const w = suppliedWorld({ map: ["########", "#<@...>#", "########"], player: { cls: "Mage", depth: 1, level: 1, maxLevel: 1, hp: 12, maxHp: 12, sp: 2, maxSp: 2 }, pack: ["3 Flasks of Oil"], spells: [{ name: "Magic Missile", sidx: 0, mana: 1 }], monsters: [{ grid: { x: 4, y: 1 }, race: "white mouse", level: 1, asleep: true }] });
    const q = planner(w).p.ask(w.view);
    expect(offered(q)).not.toContain("leave_level");
    expect(offered(q)).toContain("cast_attack");
    expect(offered(q)).toContain("throw_oil");
  });

  const map = ["##########", "#........#", "#..@.....#", "#........#", "#.......>#", "##########"];

  it("records executed choices and their hit point results before the next question", () => {
    const w = suppliedWorld({ map, player: { depth: 1, hp: 20, maxHp: 40 } });
    const memory = createDecisionMemory();
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, decisionMemory: memory });
    const q = asked(p.ask(w.view));
    expect(q.context.offers.some((offer) => offer.goal === "rest")).toBe(true);
    const choice = p.choose(pick("rest"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    w.setPlayer({ hp: 22 });
    w.advance(10);
    p.ask(w.view);
    expect(memory.record()).toHaveLength(1);
    expect(memory.record()[0]).toMatchObject({ goal: "rest", hpBefore: 20, hpAfter: 22, progress: { recovery: 2 } });
  });

  it("withholds futile choices from the offers and question criteria until their cooldown expires", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>,#", "########"], player: { depth: 1, hp: 20, maxHp: 40 }, pack: ["6 Flasks of Oil"], worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ grid: { x: 4, y: 1 }, hp: 2, maxHp: 2, raceFlags: ["NEVER_BLOW"] }] });
    const memory = createDecisionMemory();
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, decisionMemory: memory });
    for (let i = 0; i < stuckThresholds(null).futile; i++) {
      memory.begin("rest", w.view);
      w.advance(10);
      memory.finish(w.view);
    }
    const q = asked(p.ask(w.view));
    expect(q.context.offers.length).toBeGreaterThan(0);
    expect(q.context.offers.some((offer) => offer.goal === "rest")).toBe(false);
    expect((q.request.questions["goal"] as ChoiceQuestion).criteria).not.toHaveProperty("rest");
    expect(q.request.state["stuck"]).toMatchObject({ cooling: [{ goal: "rest", until: w.view.turn() + 10 * stuckThresholds(null).repeat }] });
    w.advance(stuckThresholds(null).cooldown);
    expect(offered(p.ask(w.view))).toContain("rest");
  });
});

describe("unseen attackers", () => {
  const map = ["#########", "#<.@...,#", "#########"];

  function hit(w: ReturnType<typeof world>, p: ReturnType<typeof createGoalPlanner>, damage = 4) {
    p.ask(w.view);
    w.advance(10);
    w.setPlayer({ hp: w.view.player().hp - damage });
    return asked(p.ask(w.view));
  }

  it.each([
    ["a Staff of Dispel Evil (3 charges)", "unseen_staff", "use"],
    ["a Staff of Sleep Monsters (3 charges)", "unseen_staff", "use"],
    ["a Staff of Mapping (3 charges)", "unseen_staff", "use"],
    ["a Wand of Fire Ball (3 charges)", "unseen_wand", "aim"],
    ["a Wand of Fire Balls (3 charges)", "unseen_wand", "aim"],
    ["a Wand of Magic Missile (3 charges)", "unseen_wand", "aim"],
    ["a Rod of Detection", "unseen_rod", "zap-rod"],
    ["a Rod of Illumination", "unseen_rod", "zap-rod"],
    ["a Rod of Light", "unseen_rod", "zap-rod"],
    ["a Rod of Frost Bolt", "unseen_rod", "zap-rod"],
    ["a Rod of Frost Bolts", "unseen_rod", "zap-rod"],
    ["a Rod of Fire Ball", "unseen_rod", "zap-rod"],
    ["a Rod of Fire Balls", "unseen_rod", "zap-rod"],
  ])("offers %s without a visible target", (item, goal, code) => {
    const w = suppliedWorld({ map, pack: [item] });
    const { p } = planner(w);
    const q = hit(w, p);
    expect(q.context.offers.find((o) => o.goal === goal)).toMatchObject({ uncertain: true, survival: 52 });
    const choice = p.choose(pick(goal), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected an unseen response");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code, args: { handle: 1 } });
  });

  it("casts an area spell at a guessed adjacent position", () => {
    const w = suppliedWorld({ map, player: { sp: 10, maxSp: 10 }, spells: [{ name: "Stinking Cloud", sidx: 8, mana: 2 }] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, rng: () => 0 });
    const q = hit(w, p);
    const target = vi.spyOn(w.act, "setTargetLocation");
    const choice = p.choose(pick("cast_area"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected an area spell");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "cast", args: { spell: 8 } });
    expect(target).toHaveBeenCalledWith(3, 2);
  });

  it("keeps aggression and caution in its own unseen-attacker choices", () => {
    const choose = (persona: ReturnType<typeof defaultPersona>) => {
      const w = suppliedWorld({ map, pack: ["a Rod of Detection"] });
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, persona, rng: () => 0.5 });
      hit(w, p, 2);
      return reflexed(p.rules!(w.view, "own rules")).answers["goal"];
    };
    expect(choose(archetype("berserker"))).toMatchObject({ choice: "swing_unseen" });
    expect(choose({ ...defaultPersona(), sliders: { ...defaultPersona().sliders, boldness: 0 } })).toMatchObject({ choice: "detect" });
    expect(choose(archetype("coward"))).toMatchObject({ choice: expect.stringMatching(/^(?:phase|teleport|retreat|leave_level)$/) });
  });

  it.each([[0, 2], [0.5, 3], [0.99, 7]])("swings in a random adjacent direction for draw %s", (draw, dir) => {
    const w = suppliedWorld({ map });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, rng: () => draw });
    const q = hit(w, p);
    const choice = p.choose(pick("swing_unseen"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a swing");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "melee", dir });
  });

  it("prefers the last observed attacker direction for swings and wands", () => {
    const w = suppliedWorld({ map, pack: ["a Wand of Frost Bolt (2 charges)"], monsters: [{ grid: { x: 4, y: 1 } }] });
    const { p } = planner(w);
    p.ask(w.view);
    w.advance(10);
    w.setMonsters([{ grid: { x: 4, y: 1 }, visible: false }]);
    w.setPlayer({ hp: 56 });
    const q = asked(p.ask(w.view));
    const target = vi.spyOn(w.act, "setTargetLocation");
    for (const goal of ["swing_unseen", "unseen_wand"]) {
      const choice = p.choose(pick(goal), q.context, w.view);
      if (!("plan" in choice)) throw new Error("expected an aimed response");
      const command = choice.plan.step(w.view, w.act);
      expect(command).toMatchObject(goal === "swing_unseen" ? { code: "melee", dir: 6 } : { code: "aim" });
    }
    expect(target).toHaveBeenCalledWith(4, 1);
  });

  it("does not invent unidentified or unavailable effects", () => {
    const w = suppliedWorld({ map, pack: ["a Silver Wand", "an Ash Staff", "a Copper Rod", "a Wand of Fire Ball (0 charges)", "a Rod of Detection (charging)"], player: { sp: 0, maxSp: 10 }, spells: [{ name: "Fire Ball", sidx: 9, mana: 5 }] });
    const { p } = planner(w);
    const q = hit(w, p);
    expect(offered(q)).not.toEqual(expect.arrayContaining(["unseen_staff", "unseen_wand", "unseen_rod", "cast_area"]));
    for (const goal of ["unseen_staff", "unseen_wand", "unseen_rod", "cast_area"]) expect(offered(q)).not.toContain(goal);
  });

  it("reads a device effect from inspection and leaves treasure detection out when it adds nothing", () => {
    const w = suppliedWorld({ map, pack: ["an Ash Staff", "a Rod of Treasure Location"], inspect: () => "When used, it sleeps monsters nearby." });
    const { p } = planner(w);
    const q = hit(w, p);
    expect(offered(q)).toContain("unseen_staff");
    expect(offered(q)).not.toContain("unseen_rod");
  });

  it("offers Treasure Location only as an earning lead on an unexplored floor with no known exit", () => {
    const w = suppliedWorld({ map: ["#########", "#..@...,#", "#########"], player: { gold: 0, depth: 1 }, pack: ["a Rod of Treasure Location"] });
    const { p } = planner(w);
    const q = hit(w, p);
    expect(q.context.offers.find((o) => o.goal === "unseen_rod")?.criteria).toContain("cannot reveal the attacker");
    const choice = p.choose(pick("unseen_rod"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a treasure survey");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "zap-rod", args: { handle: 1 } });
  });

  it.each([
    ["a Scroll of Detect Invisible", "detect", "read"],
    ["a Rod of Detection", "detect", "zap-rod"],
    ["a Staff of Detect Evil (3 charges)", "detect", "use"],
    ["a Potion of True Seeing", "see_invisible", "quaff"],
    ["a Scroll of See Invisible", "see_invisible", "read"],
    ["a Rod of Illumination", "light_room", "zap-rod"],
  ])("offers and uses %s after an unseen hit", (item, goal, code) => {
    const w = suppliedWorld({ map, pack: [item] });
    const { p } = planner(w);
    const q = hit(w, p);
    expect(String(q.request.state["incoming"])).toContain("Up to 4 HP damage in one action (under a quarter of current HP) and 8 in two");
    const offer = q.context.offers.find((o) => o.goal === goal);
    expect(offer?.risk).toBeGreaterThan(0.02);
    expect(offer?.routine).toBeUndefined();
    const choice = p.choose(pick(goal), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a response plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code, args: { handle: 1 } });
  });

  it("casts detection and uses an inspected activation", () => {
    const w = suppliedWorld({ map, player: { sp: 5, maxSp: 5 }, spells: [{ name: "Detect Monsters", sidx: 8, mana: 1 }] });
    const { p } = planner(w);
    const q = hit(w, p);
    const choice = p.choose(pick("detect"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a detection plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "cast", args: { spell: 8 } });
    const a = suppliedWorld({ map, pack: ["a seeing stone"], activations: ["a seeing stone"], inspect: () => "When activated, it detects invisible creatures nearby." });
    const other = planner(a).p;
    const activated = other.choose(pick("detect"), hit(a, other).context, a.view);
    if (!("plan" in activated)) throw new Error("expected an activation plan");
    expect(activated.plan.step(a.view, a.act)).toEqual({ code: "activate", args: { handle: 1 } });
  });

  it("still offers retreat and a checked exit with no revealing source", () => {
    const w = suppliedWorld({ map });
    const { p } = planner(w);
    const q = hit(w, p);
    expect(offered(q)).toEqual(expect.arrayContaining(["retreat", "leave_level"]));
    expect(offered(q)).not.toContain("detect");
    expect(offered(q)).not.toContain("see_invisible");
    expect(offered(q)).not.toContain("light_room");
  });

  it.each([{ poisoned: 2 }, { cut: 10 }])("does not mistake ongoing status damage for an unseen attacker: %j", (status) => {
    const w = suppliedWorld({ map, player: { status }, pack: ["a Rod of Detection"] });
    const { p } = planner(w);
    expect(offered(hit(w, p))).not.toContain("detect");
  });

  it("offers light, a checked exit and a safer step without detection", () => {
    const w = suppliedWorld({ map, pack: ["a Staff of Light (2 charges)"] });
    const { p } = planner(w);
    const q = hit(w, p);
    expect(offered(q)).not.toContain("detect");
    expect(offered(q)).toEqual(expect.arrayContaining(["light_room", "leave_level", "retreat", "explore"]));
    for (const goal of ["leave_level", "retreat"]) {
      const choice = p.choose(pick(goal), q.context, w.view);
      if (!("plan" in choice)) throw new Error("expected a movement plan");
      expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "walk" });
    }
    expect(q.context.offers.find((o) => o.goal === "retreat")!.risk).toBeLessThan(q.context.offers.find((o) => o.goal === "explore")!.risk);
  });

  it("clears the memory when an awake visible creature can explain the hits", () => {
    const w = suppliedWorld({ map, pack: ["a Rod of Detection"] });
    const { p } = planner(w);
    expect(offered(hit(w, p))).toContain("detect");
    w.setMonsters([{ grid: { x: 4, y: 1 }, level: 1 }]);
    expect(offered(p.ask(w.view))).not.toContain("detect");
    w.setMonsters([]);
    w.advance(51);
    expect(offered(p.ask(w.view))).toContain("rest");
  });

  it("keeps the memory when a distant visible creature cannot explain the hits", () => {
    const w = suppliedWorld({ map: ["#############", "#<.@.......,#", "#############"], pack: ["a Rod of Detection"] });
    const { p } = planner(w);
    hit(w, p);
    w.setMonsters([{ grid: { x: 10, y: 1 }, level: 1 }]);
    expect(offered(p.ask(w.view))).toContain("detect");
  });

  it("keeps the memory when only poison accounts for a visible creature's damage bound", () => {
    const w = suppliedWorld({ map, pack: ["a Rod of Detection"] });
    const { p } = planner(w);
    hit(w, p, 1);
    w.setPlayer({ status: { poisoned: 10 } });
    w.setMonsters([{ grid: { x: 4, y: 1 }, level: 1, raceFlags: ["NEVER_BLOW"] }]);
    expect(offered(p.ask(w.view))).toContain("detect");
  });

  it("reduces regional danger with distance and time", () => {
    const w = suppliedWorld({ map, pack: ["a Rod of Detection"] });
    const { p } = planner(w);
    const risk = (q: Question<GoalDigest>) => q.context.offers.find((o) => o.goal === "detect")!.risk;
    const fresh = risk(hit(w, p));
    w.moveTo({ x: 4, y: 1 });
    const away = risk(asked(p.ask(w.view)));
    w.advance(25);
    const older = risk(asked(p.ask(w.view)));
    expect(away).toBeLessThan(fresh);
    expect(older).toBeLessThan(away);
    w.advance(26);
    expect(offered(p.ask(w.view))).not.toContain("detect");
    expect(offered(p.ask(w.view))).toContain("rest");
  });

  it("keeps exploration for small hits and gives the craven persona a stronger leave weight", () => {
    const weights = (persona: ReturnType<typeof defaultPersona>) => {
      const w = suppliedWorld({ map });
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => undefined, reflex: false, persona, rng: () => 0.5 });
      const q = hit(w, p, 2);
      expect(offered(q)).toContain("explore");
      const answer = { type: "choice" as const, choice: "explore", confidence: 0.5, probabilities: { explore: 0.5, leave_level: 0.5 } };
      p.choose({ goal: answer, in_character: answer }, q.context, w.view);
      return q.context.trace!.blended;
    };
    const bold = weights(archetype("berserker"));
    const craven = weights(archetype("coward"));
    expect(craven["leave_level"]).toBeGreaterThan(bold["leave_level"]!);
    expect(bold["explore"]).toBeGreaterThan(craven["explore"]!);
  });

  it("hands lethal two-action damage to survival offers and the safety floor", () => {
    const w = suppliedWorld({ map, player: { hp: 30, maxHp: 30 }, pack: ["a Rod of Detection"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => undefined, reflex: false, persona: archetype("berserker"), rng: () => 0.5 });
    const q = hit(w, p, 12);
    expect(offered(q)).toContain("phase");
    expect(offered(q)).not.toContain("heal");
    expect(offered(q)).not.toContain("detect");
    expect(offered(q)).not.toContain("explore");
    const choice = p.choose(pick("phase"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a survival plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "read" });
  });

  it("interrupts an exploration plan on the first small unseen hit", () => {
    const w = suppliedWorld({ map });
    const { p } = planner(w);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected an exploration plan");
    w.setPlayer({ hp: 59 });
    w.advance(10);
    expect(p.trigger(w.view, choice.plan)).toBeTypeOf("string");
  });

  it("records the hit where a travelling plan is now standing", () => {
    const w = suppliedWorld({ map: ["##############", "#<.@........,#", "##############"], pack: ["a Rod of Detection"] });
    const { p } = planner(w);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected an exploration plan");
    w.moveTo({ x: 9, y: 1 });
    w.setPlayer({ hp: 58 });
    w.advance(10);
    p.trigger(w.view, choice.plan);
    expect(offered(p.ask(w.view))).toContain("detect");
  });

  it("uses the only adequate cure as the existing survival reflex", () => {
    const w = world({ map, player: { hp: 30, maxHp: 30 }, pack: ["a Potion of Cure Light Wounds", "a Rod of Detection"] });
    const { p } = planner(w, true);
    p.ask(w.view);
    w.advance(10);
    w.setPlayer({ hp: 9 });
    const q = reflexed(p.ask(w.view));
    expect(q.context.offers.find((o) => o.goal === "heal")!.survival).toBeGreaterThan(0);
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "quaff", args: { handle: 1 } });
  });

  it("preserves persona volatility when unseen harm nudges a blended choice", () => {
    const weight = (draw: number) => {
      const w = suppliedWorld({ map });
      const persona = defaultPersona();
      persona.sliders.strength = 50;
      persona.sliders.volatility = 100;
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => undefined, reflex: false, persona, rng: () => draw });
      const q = hit(w, p, 2);
      p.choose({ ...pick("explore"), in_character: pick("leave_level")["goal"]! }, q.context, w.view);
      return q.context.trace!;
    };
    const low = weight(0);
    const high = weight(1);
    expect(low.strength).toBe(0.25);
    expect(high.strength).toBe(0.75);
    expect(high.blended["leave_level"]).toBeGreaterThan(low.blended["leave_level"]!);
  });
});

describe("third soak survival regressions", () => {
  const grip = { grid: { x: 3, y: 1 }, race: "Grip, Farmer Maggot's Dog", level: 2, speed: 120, raceFlags: ["UNIQUE"] };
  const naga = { grid: { x: 3, y: 1 }, race: "black naga", level: 3, speed: 110 };
  const none: Readonly<Record<string, Answer>> = {
    goal: { type: "choice", choice: "none_of_these", confidence: 0.83, probabilities: { fight: 0.01, explore: 0.16, none_of_these: 0.83 } },
  };

  function fallback(w: ReturnType<typeof world>, p = planner(w).p) {
    const choice = p.choose(none, asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a survival plan");
    return choice.plan;
  }

  it.each([110, 120])("checks a dying warrior's retreat from an adjacent cutpurse at speed %i", (speed) => {
    const w = world({ map: ["#########", "#.@....>#", "#########"], player: { level: 2, hp: 2, maxHp: 25, speed: 110 },
      monsters: [{ grid: { x: 3, y: 1 }, race: "cutpurse", level: 2, speed }], pack: ["a Ration of Food", "a Wooden Torch"] });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toContain("fight");
    expect(goals.includes("retreat")).toBe(speed === 110);
    expect(goals).not.toContain("leave_level");
    expect(fallback(w).step(w.view, w.act)).toEqual(speed === 110 ? { code: "walk", dir: 4 } : { code: "melee", dir: 6 });
  });

  it("keeps retreat when the character can outrun the adjacent threat", () => {
    const w = world({ map: CORRIDOR, player: { level: 2, hp: 2, maxHp: 25, speed: 110 },
      monsters: [{ grid: { x: 3, y: 1 }, race: "cutpurse", level: 2, speed: 100 }] });
    expect(offered(planner(w).p.ask(w.view))).toContain("retreat");
    expect(fallback(w).step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });

  it("never retreats onto a trap the character can see", () => {
    const w = world({ map: CORRIDOR, player: { level: 2, hp: 2, maxHp: 25, speed: 110 }, traps: [{ x: 1, y: 1 }, { x: 1, y: 2 }],
      monsters: [{ grid: { x: 3, y: 1 }, race: "cutpurse", level: 2, speed: 100 }] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("retreat");
  });

  it("ends a retreat before a fast pursuer catches the character", () => {
    const w = world({ map: CORRIDOR, player: { level: 1, cls: "Rogue", hp: 2, maxHp: 14 }, monsters: [{ ...grip, grid: { x: 4, y: 1 } }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("retreat"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a retreat plan");
    w.setMonsters([grip]);
    expect(choice.plan.step(w.view, w.act)).toBeNull();
    expect(offered(p.ask(w.view))).not.toContain("retreat");
  });

  it("offers an emergency down staircase despite missing preparation", () => {
    /* From a bench run: no potions, so the Warrior went up from 4 to 3, landed on a down staircase, and the first creature that woke sent it back down. */
    const map = ["##########", "#..>.....#", "##########"];
    const spec = { map, player: { cls: "Warrior", depth: 3, maxDepth: 4, level: 6, maxLevel: 6, hp: 77, maxHp: 77 }, monsters: [{ grid: { x: 8, y: 1 }, race: "jackal", level: 5 }] };
    const bare = world({ ...spec, pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    bare.moveTo({ x: 3, y: 1 });
    const q = asked(planner(bare).p.ask(bare.view));
    expect(q.context.offers.find((o) => o.goal === "retreat")?.criteria).toMatch(/^Head for a known down staircase/);
    const supplied = suppliedWorld(spec);
    supplied.moveTo({ x: 3, y: 1 });
    expect(asked(planner(supplied).p.ask(supplied.view)).context.offers.find((o) => o.goal === "retreat")?.criteria).toMatch(/^Head for a known down staircase/);
    const firstStep = (w: ReturnType<typeof world>) => {
      const { p } = planner(w);
      const choice = p.choose(pick("retreat"), asked(p.ask(w.view)).context, w.view);
      if (!("plan" in choice)) throw new Error("expected a retreat plan");
      return choice.plan.step(w.view, w.act)?.code;
    };
    expect(firstStep(bare)).toBe("descend");
    expect(firstStep(supplied)).toBe("descend");
  });

  it("takes stairs underfoot instead of walking toward a distant down staircase", () => {
    const w = world({ map: ["#########", "#<@....>#", "#.......#", "#########"], player: { level: 1, hp: 1, maxHp: 14 },
      monsters: [{ ...grip, grid: { x: 2, y: 2 } }] });
    w.moveTo({ x: 1, y: 1 });
    expect(fallback(w).step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it.each([
    ["a Scroll of Phase Door", "phase", "read"],
    ["a Scroll of Teleportation", "teleport", "read"],
    ["a Scroll of Teleport Level", "teleport_level", "read"],
    ["a Staff of Teleportation (3 charges)", "teleport", "use"],
    ["a Potion of Cure Light Wounds", "heal", "quaff"],
  ])("offers and uses %s when Grip has the dying rogue in melee", (item, goal, code) => {
    const w = world({ map: CORRIDOR, player: { level: 1, cls: "Rogue", hp: 1, maxHp: 14 }, monsters: [grip], pack: [item] });
    expect(offered(planner(w).p.ask(w.view))).toContain(goal);
    const plan = fallback(w);
    expect(plan.step(w.view, w.act)).toEqual({ code, args: { handle: 1 } });
  });

  it("excludes the priest's lethal Recall countdown and retains a least-loss fallback", () => {
    const w = world({ map: CORRIDOR, player: { cls: "Priest", level: 1, hp: 0, maxHp: 13, sp: 1, maxSp: 2, gold: 0 },
      monsters: [naga, { grid: { x: 5, y: 1 }, race: "cutpurse", level: 2 }], pack: ["a Scroll of Word of Recall"] });
    const { p, logged } = planner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.some((o) => o.goal === "recall_town")).toBe(false);
    expect(fallback(w, p).step(w.view, w.act)).toEqual({ code: "melee", dir: 6 });
    expect(logged).toContain("goal: none fit in danger, taking the survival fallback (fight)");
  });

  it("backs away before the priest's naga reaches melee range instead of starting Recall", () => {
    const w = world({ map: CORRIDOR, player: { cls: "Priest", level: 1, hp: 1, maxHp: 13, gold: 0 },
      monsters: [{ ...naga, grid: { x: 5, y: 1 } }], pack: ["a Scroll of Word of Recall"] });
    expect(fallback(w).step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });

  it("withholds Deep Descent from an unprepared priest even before contact", () => {
    const w = world({ map: CORRIDOR, player: { cls: "Priest", level: 1, hp: 1, maxHp: 13, gold: 0 },
      monsters: [{ ...naga, grid: { x: 5, y: 1 } }], pack: ["a Scroll of Deep Descent"] });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).not.toContain("deep_descent");
    expect(goalOfCommand({ code: "read", args: { handle: 1 } }, w.view)).toBe("deep_descent");
    w.advance(10);
    expect(offered(p.ask(w.view))).not.toContain("deep_descent");
    w.setMonsters([naga]);
    expect(offered(planner(w).p.ask(w.view))).not.toContain("deep_descent");
  });

  it("keeps the warrior's healing potion usable when darkness prevents scroll reading", () => {
    const w = world({ map: CORRIDOR, player: { cls: "Warrior", level: 1, hp: 1, maxHp: 20, light: 0 }, monsters: [grip],
      pack: ["a Scroll of Phase Door", "a Scroll of Word of Recall", "a Scroll of Deep Descent", "a Potion of Cure Light Wounds"] });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).not.toContain("phase");
    expect(goals).not.toContain("recall_town");
    expect(goals).not.toContain("deep_descent");
    expect(fallback(w).step(w.view, w.act)).toEqual({ code: "quaff", args: { handle: 4 } });
    w.setPlayer({ light: 2 });
    expect(offered(planner(w).p.ask(w.view))).toContain("phase");
  });

  it("issues a healing command on the same brain tick that receives none_of_these", async () => {
    const w = world({ map: CORRIDOR, player: { cls: "Rogue", level: 1, hp: 1, maxHp: 14 }, monsters: [grip], pack: ["a Potion of Cure Light Wounds"] });
    const { p, logged } = planner(w);
    let requests = 0;
    const brain = createBrain({ backend: JEV, planner: p, tally: createTally({ perSessionUsd: 0, perDayUsd: 0 }),
      send: async () => {
        requests += 1;
        return { ok: true, answers: none, usage: { inputTokens: 0, outputTokens: 0, estimated: false }, model: null, latencyMs: 0, server: "http://localhost:8010/v1/systemone" };
      },
      token: () => ({ epoch: 1, revision: 1 }), now: () => 0, log: (m) => logged.push(m), status: () => {} });
    expect(brain.controller(w.view, w.act)).toBeNull();
    await Promise.resolve();
    expect(brain.controller(w.view, w.act)).toEqual({ code: "quaff", args: { handle: 1 } });
    expect(requests).toBe(1);
    expect(logged).toContain("goal: none fit in danger, taking the survival fallback (heal)");
  });

  it.each([1, 2, 3])("leaves Grip's level on first sight at character level %i", (level) => {
    const w = world({ map: ["#########", "#<@....>#", "#########"], player: { cls: "Rogue", level, hp: 12, maxHp: 14 },
      monsters: [{ ...grip, grid: { x: 6, y: 1 } }], monsterRecall: () => "He can bite to hurt (1d4, 50%)." });
    const q = asked(planner(w).p.ask(w.view));
    expect(String(q.request.state["creatures"])).toContain("deadly, 4 steps away");
    expect(offered(q)).toContain("leave_level");
    expect(offered(q)).not.toContain("fight");
    expect(fallback(w).label).toBe("take the stairs up");
    expect(fallback(w).step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });
});

/** Reflexes are off unless a test is about them, so the rest see the question the model would get. */
function refreshPlanner(w: ReturnType<typeof world>) {
  let time = 0;
  const memory = createDecisionMemory(() => time);
  memory.observe(w.view);
  time = 180000;
  return createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, decisionMemory: memory });
}

function planner(w: ReturnType<typeof world>, reflex = false) {
  const logged: string[] = [];
  return { p: createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (m) => logged.push(m), reflex }), logged };
}

type Asked = ReturnType<ReturnType<typeof createGoalPlanner>["ask"]>;

function asked(q: Asked): Question<GoalDigest> {
  if ("handBack" in q) throw new Error(`expected a question, got a hand-back: ${q.handBack}`);
  if ("reflex" in q) throw new Error(`expected a question, got a reflex: ${q.reflex}`);
  return q;
}

/** A decision Squire made without asking the model. */
function reflexed(q: Asked): Reflex<GoalDigest> {
  if (!("reflex" in q)) throw new Error("expected a reflex");
  return q;
}

/** The goals on offer, whether Squire asked the model or not. */
function offered(q: Asked): string[] {
  if ("handBack" in q) throw new Error(`expected offers, got a hand-back: ${q.handBack}`);
  return q.context.offers.map((o) => o.goal);
}

function pick(choice: string): Readonly<Record<string, Answer>> {
  return { goal: { type: "choice", choice, confidence: 0.9, probabilities: { [choice]: 0.9 } } };
}

describe("combat safety action guards", () => {
  const grip = { grid: { x: 3, y: 1 }, race: "Grip, Farmer Maggot's Dog", level: 2, speed: 120, raceFlags: ["UNIQUE"] };
  const bite = () => "He can bite to hurt (1d4, 50%).";

  it.each([12, 10, 11])("rejects a losing cure at %i HP in the recorded Ranger fight", (hp) => {
    const w = world({ map: CORRIDOR, player: { cls: "Ranger", level: 1, hp, maxHp: 15 }, monsters: [grip], monsterRecall: bite, pack: ["a Potion of Cure Light Wounds"] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("heal");
  });

  it("forces the adequate cure at the Ranger's recorded 5 HP", () => {
    const w = world({ map: CORRIDOR, player: { cls: "Ranger", level: 1, hp: 5, maxHp: 15 }, monsters: [grip], monsterRecall: bite, pack: ["a Potion of Cure Light Wounds"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.reflex).toBe("the only immediate survival option");
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "quaff", args: { handle: 1 } });
  });

  it("spends the stronger cure when the light cure cannot survive the action", () => {
    const w = world({ map: CORRIDOR, player: { hp: 3, maxHp: 80 }, monsters: [grip], monsterRecall: () => "He can bite to hurt (1d13, 50%).", pack: ["a Potion of Cure Light Wounds", "a Potion of Cure Serious Wounds"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.context.offers.find((o) => o.goal === "heal")?.criteria).toContain("Cure Serious Wounds");
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "quaff", args: { handle: 2 } });
  });

  it("removes an inadequate cure and forces the remaining escape", () => {
    const w = world({ map: CORRIDOR, player: { hp: 3, maxHp: 20 }, monsters: [grip], monsterRecall: () => "He can bite to hurt (1d12, 50%).", pack: ["a Potion of Cure Light Wounds", "a Scroll of Phase Door"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(offered(q)).not.toContain("heal");
    expect(q.answers["goal"]).toMatchObject({ choice: "phase" });
    expect(q.context.offers.find((o) => o.goal === "phase")?.uncertain).toBe(true);
  });

  it("keeps a dangerous cure when every available action remains dangerous", () => {
    const w = world({ map: CORRIDOR, player: { hp: 1, maxHp: 14 }, monsters: [grip], pack: ["a Potion of Cure Light Wounds"] });
    const q = asked(planner(w).p.ask(w.view));
    expect(q.context.offers.find((o) => o.goal === "heal")).toMatchObject({ risk: 1, survival: -10 });
  });

  it("compares heal-then-escape with an immediate phase below the health line", () => {
    const w = world({ map: CORRIDOR, player: { hp: 5, maxHp: 15 }, monsters: [grip], monsterRecall: bite, pack: ["a Potion of Cure Light Wounds", "a Scroll of Phase Door"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(offered(q)).toEqual(expect.arrayContaining(["heal", "phase"]));
    expect(q.answers["goal"]).toMatchObject({ choice: "phase" });
    expect(q.context.offers.find((offer) => offer.goal === "heal")?.forecast?.actions).toBeGreaterThan(q.context.offers.find((offer) => offer.goal === "phase")!.forecast!.actions);
  });

  it("forces a reliable inspected healing spell and preserves its failure bound", () => {
    const w = world({ map: CORRIDOR, player: { hp: 3, maxHp: 20, sp: 4, maxSp: 4 }, monsters: [grip], monsterRecall: bite, spells: [{ name: "Cure Light Wounds", sidx: 9, mana: 1, fail: 0 }] });
    Object.assign(w.view, { spellInfo: () => ({ description: "Heals 15 hitpoints (or 15%, whichever is greater).", mana: 1, failChance: 0, canCastNow: true }) });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "cast", args: { spell: 9 } });
    Object.assign(w.view, { spellInfo: () => ({ description: "Heals 15 hitpoints.", mana: 1, failChance: 10, canCastNow: true }) });
    const uncertain = asked(planner(w, true).p.ask(w.view));
    expect(uncertain.context.offers.find((o) => o.goal === "cast_heal")).toMatchObject({ survival: -5, uncertain: true });
    Object.assign(w.view, { spellInfo: () => ({ description: "Heals 15 hitpoints.", mana: 1, failChance: 30, canCastNow: true }) });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("cast_heal");
  });

  it("reads cure dice and percentages from the engine's displayed effect", () => {
    const w = world({ map: CORRIDOR, player: { hp: 10, maxHp: 110 }, pack: ["a Potion of Cure Light Wounds"], inspect: () => "When drunk, it heals 5+2d4 hitpoints (or 20%, whichever is greater)." });
    expect(healingAmount(w.view, { name: "a Potion of Cure Light Wounds", power: 1, handle: 1 })).toBe(20);
    w.setPlayer({ maxHp: 30 });
    expect(healingAmount(w.view, { name: "a Potion of Cure Light Wounds", power: 1, handle: 1 })).toBe(7);
  });

  it("rests instead of spending a potion during safe recovery", () => {
    const w = world({ map: CORRIDOR, player: { hp: 5, maxHp: 20, sp: 0, maxSp: 4 }, pack: ["a Potion of Cure Light Wounds"] });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toContain("rest");
    expect(goals).not.toContain("heal");
  });

  it.each(["poisoned", "cut"] as const)("blocks rest while %s costs HP", (status) => {
    const w = world({ map: CORRIDOR, player: { hp: 5, maxHp: 20, status: { [status]: 5 } }, pack: ["a Potion of Cure Light Wounds"] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("rest");
  });

  it("blocks recovery beside a sleeping breeder", () => {
    const w = world({ map: CORRIDOR, player: { hp: 10, maxHp: 20 }, monsters: [{ grid: { x: 5, y: 1 }, asleep: true, raceFlags: ["MULTIPLY"] }] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("rest");
  });

  it("remembers an observed attacker without reading its hidden location", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 30, maxHp: 40 }, monsters: [{ grid: { x: 3, y: 1 }, level: 0 }] });
    const { p } = planner(w);
    p.ask(w.view);
    w.setMonsters([{ grid: { x: 6, y: 1 }, visible: false, level: 90, speed: 190 }]);
    w.advance(10);
    const q = asked(p.ask(w.view));
    expect(offered(q)).not.toContain("rest");
    expect(String(q.request.state["incoming"])).toContain("Up to 2 HP damage");
    w.advance(51);
    expect(offered(p.ask(w.view))).toContain("rest");
  });

  it.each(["blindness", "phase"])("keeps an attacker omitted from the API 2 creature list after %s", (cause) => {
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 30, maxHp: 40 }, monsters: [{ grid: { x: 3, y: 1 }, race: "soldier", level: 5 }] });
    const { p } = planner(w);
    p.ask(w.view);
    w.advance(10);
    w.setMonsters([]);
    if (cause === "blindness") w.setPlayer({ status: { blind: 5 } });
    expect(offered(p.ask(w.view))).not.toContain("rest");
    w.advance(51);
    w.setPlayer({ status: { blind: 0 } });
    expect(offered(p.ask(w.view))).toContain("rest");
  });

  it("blocks rest after an unexplained hit and expires the local uncertainty", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 20, maxHp: 20 } });
    const { p } = planner(w);
    p.ask(w.view);
    w.setPlayer({ hp: 17 });
    w.advance(10);
    const q = asked(p.ask(w.view));
    expect(offered(q)).not.toContain("rest");
    expect(String(q.request.state["incoming"])).toContain("Up to 3 HP damage in one action (under a quarter of current HP) and 6 in two");
    w.advance(51);
    expect(offered(p.ask(w.view))).toContain("rest");
  });

  it("clears remembered danger when the level changes", () => {
    const w = world({ map: CORRIDOR, player: { hp: 30, maxHp: 40 }, monsters: [grip] });
    const { p } = planner(w);
    p.ask(w.view);
    w.setMonsters([]);
    w.setPlayer({ depth: 2 });
    expect(offered(p.ask(w.view))).toContain("rest");
  });

  it("rejects the recorded Ranger's Recall wait beside Grip", () => {
    const w = world({ map: CORRIDOR, player: { cls: "Ranger", level: 1, hp: 6, maxHp: 15, recall: 12 } as never, monsters: [grip], monsterRecall: bite });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("wait");
  });

  it("prices opening a door before a ranged escape route", () => {
    const w = world({ map: ["########", "#@+...>#", "########"], player: { hp: 10, maxHp: 20 }, monsters: [{ grid: { x: 5, y: 1 }, race: "archer", raceFlags: ["NEVER_BLOW", "NEVER_MOVE"] }], monsterRecall: () => "It may cast spells which produce fire bolts (6).", messages: ["Omens of death haunt this place."] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("leave_level");
  });

  it("rechecks a stair plan before each walking command", () => {
    const w = suppliedWorld({ map: ["#######", "#@...>#", "#.....#", "#.....#", "#######"], player: { hp: 20, maxHp: 30 }, monsters: [{ grid: { x: 1, y: 3 }, level: 1, speed: 100 }], monsterRecall: () => "It can bite to hurt (1d1).", messages: ["Omens of death haunt this place."], travelPath: (to) => [to] });
    const { p } = planner(w);
    const choice = p.choose(pick("leave_level"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a stair plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 2, y: 1 });
    w.advance(10);
    w.setMonsters([grip]);
    expect(choice.plan.step(w.view, w.act)).toBeNull();
  });

  it("forces the immediate staircase when the two exit offers share one action", () => {
    const w = suppliedWorld({ map: ["#########", "#<@.....#", "#.......#", "#########"], player: { level: 1, hp: 1, maxHp: 14 }, monsters: [{ ...grip, grid: { x: 2, y: 2 } }], monsterRecall: bite });
    w.setPack(["5 Rations of Food", "2 Wooden Torches"]);
    w.moveTo({ x: 1, y: 1 });
    expect(reflexed(planner(w, true).p.ask(w.view)).plan.step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it("compares an inspected attack with futile bat retreats", () => {
    const w = world({ map: CORRIDOR, player: { cls: "Mage", level: 1, hp: 1, maxHp: 10, sp: 2, maxSp: 2 }, monsters: [{ grid: { x: 3, y: 1 }, race: "fruit bat", hp: 2, maxHp: 2, level: 0, speed: 130 }], monsterRecall: () => "It can bite to hurt (1d1, 50%).", spells: [{ name: "Magic Missile", sidx: 0, mana: 1, fail: 0 }] });
    Object.assign(w.view, { spellInfo: () => ({ description: "Inflicts an average of 7.5 damage.", mana: 1, failChance: 0, canCastNow: true }) });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).not.toContain("retreat");
    const choice = p.choose(pick("none_of_these"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected an attack plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "cast", args: { spell: 0 } });
  });

  it("asks again after an HP change within the same health band", () => {
    const w = world({ map: ["########", "#.@....#", "# #### #", "########"], player: { level: 11, maxLevel: 11, hp: 30, maxHp: 40 }, monsters: [{ grid: { x: 5, y: 1 }, level: 1 }], monsterRecall: () => "It can bite to hurt (1d1, 50%)." });
    const { p } = planner(w, true);
    p.choose(pick("fight"), asked(p.ask(w.view)).context, w.view);
    w.setPlayer({ hp: 29 });
    w.advance(10);
    expect(p.ask(w.view)).toHaveProperty("request");
  });
});

describe("goal planner", () => {
  it("offers only the goals that fit, plus none_of_these", () => {
    const w = suppliedWorld({ map: CORRIDOR });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const goal = q.request.questions["goal"] as ChoiceQuestion;
    expect(Object.keys(goal.criteria)).toEqual(["explore", "none_of_these"]);
    expect(q.context.offers.map((o) => o.goal)).toEqual(["explore"]);
  });

  it("offers fight and retreat with an awake creature in sight, and no rest", () => {
    const w = world({ map: CORRIDOR, player: { hp: 10, maxHp: 20 }, monsters: [{ grid: { x: 5, y: 1 }, race: "cave orc" }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toContain("fight");
    expect(q.context.offers.map((o) => o.goal)).toContain("retreat");
    expect(q.context.offers.map((o) => o.goal)).not.toContain("rest");
    expect(String(q.request.state["creatures"])).toContain("cave orc");
  });

  it("offers no escape from an easy creature at good health", () => {
    const w = world({ map: CORRIDOR, player: { hp: 20, maxHp: 20, level: 10 }, monsters: [{ grid: { x: 5, y: 1 }, race: "giant white mouse", level: 1 }] });
    const { p } = planner(w);
    const goals = offered(p.ask(w.view));
    expect(goals).toContain("fight");
    expect(goals).not.toContain("retreat");
  });

  it("offers rest when hurt with nothing awake in sight", () => {
    const w = world({ map: CORRIDOR, player: { hp: 10, maxHp: 20 } });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).toContain("rest");
  });

  it("does not offer to explore ground it cannot reach", () => {
    const w = world({ map: ["######", "#@#. #", "######"] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("explore");
  });

  it("waits when there is nothing reachable to do", () => {
    const w = world({ map: ["###", "#@#", "###"] });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).toContain("wait");
  });

  it("tries another safe step after rest and wait are refused", () => {
    const w = suppliedWorld({ map: ["#####", "#.@.#", "#####"], player: { hp: 20, maxHp: 40, level: 5, maxLevel: 5 } });
    const { p, logged } = planner(w);
    const run = (goal: string) => {
      const q = asked(p.ask(w.view));
      expect(q.context.offers.map((o) => o.goal)).toEqual([goal]);
      const choice = p.choose(pick(goal), q.context, w.view);
      if (!("plan" in choice)) throw new Error("expected a plan");
      expect(choice.plan.step(w.view, w.act)).not.toBeNull();
      expect(choice.plan.step(w.view, w.act)).toBeNull();
    };
    run("rest");
    run("wait");
    const last = p.ask(w.view);
    expect(offered(last)).toContain("step_aside");
    const choice = p.choose({}, asked(last).context, w.view);
    if (!("plan" in choice)) throw new Error("expected another move");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    expect(logged.some((line) => line.includes("widens its choices"))).toBe(true);
  });

  it("uses a carried escape when remembered town ground cannot reach a known staircase", () => {
    const w = suppliedWorld({ map: ["#######", "#.@.#>#", "#######"], player: { depth: 0, maxDepth: 0, gold: 0 } });
    expect(offered(planner(w).p.ask(w.view))).toContain("phase");
  });

  it("waits on a shop entrance by resting, since holding there opens the shop", () => {
    const w = world({ map: ["#####", "#G..#", "#####"], player: { depth: 0, maxDepth: 0, gold: 0, recall: 12 } as never });
    w.moveTo({ x: 1, y: 1 });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toContain("wait");
    const choice = p.choose(pick("wait"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "rest", args: { count: 2 } });
  });

  it("turns an explore answer into a plan that walks", () => {
    const w = suppliedWorld({ map: CORRIDOR });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("explore"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("tells the model about a swarm and about poison", () => {
    const worms = [5, 6, 7].map((x) => ({ grid: { x, y: 1 }, race: "yellow worm mass" }));
    const w = world({ map: CORRIDOR, monsters: worms, player: { status: { poisoned: 5 } } as never });
    const state = asked(planner(w).p.ask(w.view)).request.state as Record<string, unknown>;
    expect(String(state["swarm"])).toContain("3 yellow worm mass");
    expect(String(state["status"])).toContain("Poisoned");
  });

  it("closes a nasty cut before exploring or resting", () => {
    const w = world({ map: CORRIDOR, pack: ["3 Potions of Cure Light Wounds"], player: { hp: 18, maxHp: 20, status: { cut: 60 } } as never });
    const offers = asked(planner(w).p.ask(w.view)).context.offers;
    expect(offers.find((o) => o.goal === "heal")?.criteria).toContain("closes the bleeding wound");
    expect(offers.map((o) => o.goal)).not.toContain("explore");
    expect(offers.map((o) => o.goal)).not.toContain("rest");
  });

  it("stops walking up to a creature that never moves", () => {
    const w = world({ map: CORRIDOR, monsters: [{ grid: { x: 5, y: 1 }, race: "grey mold" }] });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).toContain("fight");
    p.ask(w.view);
    expect(offered(p.ask(w.view))).not.toContain("fight");
  });

  it("does not offer stairs it cannot walk to", () => {
    const walled = suppliedWorld({ map: ["#######", "#.@.#>#", "#######"], player: { depth: 2, maxDepth: 2 }, pack: ["6 Flasks of Oil"] });
    expect(offered(planner(walled).p.ask(walled.view))).not.toContain("descend");
    const open = suppliedWorld({ map: ["#######", "#.@..>#", "#######"], player: { depth: 2, maxDepth: 2 }, pack: ["6 Flasks of Oil"] });
    expect(offered(planner(open).p.ask(open.view))).toContain("descend");
  });

  it("learns a new spell before walking on when nothing is awake", () => {
    const w = world({ map: CORRIDOR, pack: ["a Magic for Beginners"], spells: [{ name: "Magic Missile", sidx: 0, learned: false }] });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toContain("study");
    expect(goals).not.toContain("explore");
  });

  it("lights a torch before exploring in the dark", () => {
    const w = world({ map: CORRIDOR, pack: ["2 Wooden Torches (5000 turns)"] });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toContain("wear");
    expect(goals).not.toContain("explore");
  });

  it("takes an offered rest immediately when the model refuses every option", () => {
    const w = world({ map: ["#####", "#.@.#", "#####"], player: { hp: 15, maxHp: 20 } });
    const { p } = planner(w);
    const none = (): Readonly<Record<string, Answer>> => ({ goal: { type: "choice", choice: "none_of_these", confidence: 0.9, probabilities: { rest: 0.3, none_of_these: 0.7 } } });
    const first = p.choose(none(), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in first)) throw new Error("expected a plan");
    expect(first.plan.step(w.view, w.act)).toEqual({ code: "rest" });
    w.advance(10);
    expect(first.plan.step(w.view, w.act)).toBeNull();
    const q = asked(p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toContain("rest");
    const second = p.choose(none(), q.context, w.view);
    if (!("plan" in second)) throw new Error("expected a plan");
    expect(second.plan.step(w.view, w.act)).toEqual({ code: "rest" });
  });

  it("fights when the model chose it while already under the retreat line", () => {
    const w = world({ map: CORRIDOR, player: { hp: 5, maxHp: 10 }, monsters: [{ grid: { x: 3, y: 1 }, race: "mean-looking mercenary" }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("fight"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
  });

  it("explores when the model chose it with an awake creature in sight", () => {
    const w = suppliedWorld({ map: CORRIDOR, monsters: [{ grid: { x: 6, y: 1 }, race: "scruffy little dog" }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("explore"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
  });

  it("leaves out a goal whose plan passed no game time until the turn changes", () => {
    const w = world({ map: ["#####", "#.@.#", "#####"], player: { hp: 10, maxHp: 20 } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toContain("rest");
    const choice = p.choose(pick("rest"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    expect(choice.plan.step(w.view, w.act)).toBeNull();
    const again = p.ask(w.view);
    expect("handBack" in again ? [] : again.context.offers.map((o) => o.goal)).not.toContain("rest");
  });

  it("does not offer a melee fight with a creature it cannot walk to", () => {
    const w = world({ map: ["#######", "#.@#..#", "#.###.#", "#######"], monsters: [{ grid: { x: 4, y: 1 }, race: "cave orc" }] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("fight");
  });

  it("uses its own offered choice for none_of_these or an unoffered goal", () => {
    const w = suppliedWorld({ map: CORRIDOR });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const fallback = p.choose(pick("none_of_these"), q.context, w.view);
    if (!("plan" in fallback)) throw new Error("expected a plan");
    expect(fallback.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    expect(p.choose(pick("fight"), q.context, w.view)).toHaveProperty("plan");
  });

  it("offers a fight against a sleeping creature", () => {
    const w = world({ map: CORRIDOR, monsters: [{ grid: { x: 5, y: 1 }, race: "cave orc", asleep: true }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toContain("fight");
    expect(String(q.request.state["creatures"])).toContain("asleep");
  });

  it("rests once, then asks again", () => {
    const w = world({ map: CORRIDOR, player: { hp: 10, maxHp: 20 } });
    const { p } = planner(w);
    const choice = p.choose(pick("rest"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    expect(choice.plan.step(w.view, w.act)).toBeNull();
  });

  it("drops a plan when a new creature comes into view", () => {
    const w = suppliedWorld({ map: CORRIDOR });
    const { p } = planner(w);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(p.trigger(w.view, choice.plan)).toBeNull();
    w.setMonsters([{ grid: { x: 6, y: 1 }, race: "jackal" }]);
    expect(p.trigger(w.view, choice.plan)).not.toBeNull();
  });

  it("keeps a plan when a creature already seen on this level steps back into view", () => {
    const dog = { grid: { x: 6, y: 1 }, race: "scruffy little dog", asleep: true };
    const w = suppliedWorld({ map: CORRIDOR, monsters: [dog] });
    const { p } = planner(w);
    asked(p.ask(w.view));
    w.setMonsters([{ ...dog, visible: false }]);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([dog]);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
  });

  it("takes a survival fallback on none_of_these when the character is hurt", () => {
    const w = world({ map: CORRIDOR, player: { hp: 4, maxHp: 10 }, monsters: [{ grid: { x: 4, y: 1 }, race: "cave orc", level: 7 }] });
    const { p, logged } = planner(w);
    const q = asked(p.ask(w.view));
    const answer = { goal: { type: "choice", choice: "none_of_these", confidence: 0.5, probabilities: { none_of_these: 0.5, retreat: 0.4, fight: 0.1 } } } as const;
    const fallback = p.choose(answer, q.context, w.view);
    expect(fallback).toHaveProperty("plan");
    expect(logged.join(" ")).toContain("taking the survival fallback (retreat)");
  });

  it("rejects the lethal stair route and backs away without another question", () => {
    const w = world({ map: ["########", "#.@...>#", "#.#### #", "########"], player: { hp: 4, maxHp: 10 }, monsters: [{ grid: { x: 4, y: 1 }, race: "cave orc", level: 7 }] });
    const { p, logged } = planner(w);
    const first = asked(p.ask(w.view));
    expect(offered(first)).not.toContain("leave_level");
    const none = { goal: { type: "choice", choice: "none_of_these", confidence: 0.5, probabilities: { none_of_these: 0.6, retreat: 0.3, fight: 0.1 } } } as const;
    const again = p.choose(none, first.context, w.view);
    if (!("plan" in again)) throw new Error("expected a plan");
    expect(again.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
    expect(logged.join(" ")).toContain("taking the survival fallback (retreat)");
    expect(logged.join(" ")).not.toContain("asking again");
  });

  it("keeps recall, gear and detection out of the handbook", () => {
    const w = suppliedWorld({ map: CORRIDOR });
    const rules = String(asked(planner(w).p.ask(w.view)).request.state["rules"]);
    expect(rules).not.toMatch(/Word of Recall|Wear better gear|detect a new dungeon level/);
    expect(rules).toContain("Going deeper too early");
  });

  it("never rates a ranged attack beside a deadly creature safer than phasing", () => {
    const w = world({ map: CORRIDOR, player: { hp: 2, maxHp: 31, sp: 5, maxSp: 9 }, pack: ["a Scroll of Phase Door"], spells: [{ name: "Magic Missile", sidx: 0 }], monsters: [{ grid: { x: 3, y: 1 }, race: "Grip, Farmer Maggot's Dog", level: 5, raceFlags: ["UNIQUE"] }] });
    const offers = asked(planner(w).p.ask(w.view)).context.offers;
    const risk = (g: string) => offers.find((o) => o.goal === g)?.risk ?? NaN;
    expect(offers.map((o) => o.goal)).toContain("retreat");
    expect(risk("phase")).toBeLessThan(risk("cast_attack"));
  });

  it("tells the model what the last plan ran into", () => {
    const w = suppliedWorld({ map: CORRIDOR });
    const { p } = planner(w);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([{ grid: { x: 6, y: 1 }, race: "jackal" }]);
    p.trigger(w.view, choice.plan);
    expect(String(asked(p.ask(w.view)).request.state["last"])).toContain("Jackal came into view");
  });

  it("folds creatures of one kind into a single line", () => {
    const worms = [5, 6, 7].map((x) => ({ grid: { x, y: 1 }, race: "white worm mass", level: 1 }));
    const w = world({ map: CORRIDOR, monsters: worms });
    expect(String(asked(planner(w).p.ask(w.view)).request.state["creatures"])).toBe("3 white worm mass (a few): an easy kill each, the nearest 3 steps away (close)");
  });

  it("calls a weak creature dangerous when one round could take the character's hit points", () => {
    const mercenary = { level: 0, raceFlags: [] };
    expect(threatIndex(mercenary, 1, 10)).toBe(0);
    expect(threatIndex(mercenary, 1, 5)).toBe(2);
    expect(threatIndex(mercenary, 1, 3)).toBe(3);
  });

  it("names health in words", () => {
    expect(healthBand(20, 20)).toBe("full");
    expect(healthBand(13, 20)).toBe("lightly hurt");
    expect(healthBand(8, 20)).toBe("badly hurt");
    expect(healthBand(3, 20)).toBe("near death");
  });
});

describe("reflexes", () => {
  it("takes the only option without asking the model", () => {
    const w = suppliedWorld({ map: CORRIDOR });
    const r = reflexed(planner(w, true).p.ask(w.view));
    expect(r.reflex).toBe("the only option");
    expect(r.context.offers.map((o) => o.goal)).toEqual(["explore"]);
    expect(r.answers["goal"]).toMatchObject({ type: "choice", choice: "explore" });
    expect(r.plan.step(w.view, w.act)).not.toBeNull();
  });

  it("learns a new spell as routine upkeep while nothing is awake", () => {
    const w = world({ map: CORRIDOR, pack: ["a Book of Magic Spells [Magic for Beginners]"], spells: [{ name: "Magic Missile", sidx: 0, learned: false }] });
    const r = reflexed(planner(w, true).p.ask(w.view));
    expect(r.reflex).toBe("routine upkeep");
    expect(r.plan.step(w.view, w.act)).toMatchObject({ code: "study" });
  });

  it("asks the model about upkeep while a creature is awake nearby", () => {
    const w = world({ map: CORRIDOR, pack: ["a Book of Magic Spells [Magic for Beginners]"], spells: [{ name: "Magic Missile", sidx: 0, learned: false }], monsters: [{ grid: { x: 6, y: 1 }, race: "cave orc", level: 3 }] });
    const q = asked(planner(w, true).p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toContain("study");
  });

  it("keeps the model's answer while the situation stays the same, for a few turns", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 20, maxHp: 20, sp: 0, maxSp: 10 } });
    const { p } = planner(w, true);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toEqual(expect.arrayContaining(["rest", "explore"]));
    p.choose(pick("rest"), q.context, w.view);
    w.advance(10);
    const again = reflexed(p.ask(w.view));
    expect(again.reflex).toBe("same situation as the last answer");
    expect(again.answers["goal"]).toMatchObject({ choice: "rest" });
    w.advance(100);
    expect("reflex" in p.ask(w.view)).toBe(false);
  });

  it("asks again when the situation changes", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 20, maxHp: 20, sp: 0, maxSp: 10 } });
    const { p } = planner(w, true);
    p.choose(pick("rest"), asked(p.ask(w.view)).context, w.view);
    w.setPlayer({ status: { confused: 1 } });
    const changed = reflexed(p.ask(w.view));
    expect(changed.answers["goal"]).toMatchObject({ choice: "heal" });
    expect(changed.reflex).not.toBe("same situation as the last answer");
  });
});

describe("refusals", () => {
  it("tells the model why the game refused a spell, and offers it again once that passes", () => {
    const w = world({ map: CORRIDOR, monsters: [{ grid: { x: 5, y: 1 }, race: "cave orc", level: 3 }], player: { sp: 5, maxSp: 5 }, spells: [{ name: "Magic Missile", sidx: 0 }] });
    const { p } = planner(w);
    const choice = p.choose(pick("cast_attack"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    let command = choice.plan.step(w.view, w.act);
    w.setPlayer({ status: { confused: 5 } });
    let guard = 0;
    while (command !== null && guard++ < 5) command = choice.plan.step(w.view, w.act);
    w.setPlayer({ status: { confused: 0 } });
    w.advance(10);
    const next = asked(p.ask(w.view));
    expect(String(next.request.state["last"])).toContain("refused it while the character is confused");
    expect(next.context.offers.map((o) => o.goal)).toContain("cast_attack");
  });

  it("holds back a plan that found nothing to do here, as it would a refused one", () => {
    const w = suppliedWorld({ map: CORRIDOR, floor: [{ x: 5, y: 1, name: "a Flask of Oil" }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("fetch");
    w.setFloor([]);
    const choice = p.choose(pick("fetch"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toBeNull();
    w.setFloor([{ x: 5, y: 1, name: "a Flask of Oil" }]);
    w.advance(10);
    expect(offered(asked(p.ask(w.view)))).not.toContain("fetch");
    w.advance(300);
    expect(offered(asked(p.ask(w.view)))).toContain("fetch");
    w.moveTo({ x: 3, y: 1 });
    expect(offered(asked(p.ask(w.view)))).toContain("fetch");
  });

  it("keeps a refused goal out until the character's situation changes", () => {
    const w = world({ map: CORRIDOR, monsters: [{ grid: { x: 5, y: 1 }, race: "cave orc", level: 3 }], player: { sp: 5, maxSp: 5 }, spells: [{ name: "Magic Missile", sidx: 0 }] });
    const { p } = planner(w);
    const choice = p.choose(pick("cast_attack"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    let command = choice.plan.step(w.view, w.act);
    let guard = 0;
    while (command !== null && guard++ < 5) command = choice.plan.step(w.view, w.act);
    w.advance(10);
    expect(offered(p.ask(w.view))).not.toContain("cast_attack");
    w.moveTo({ x: 3, y: 1 });
    expect(offered(p.ask(w.view))).toContain("cast_attack");
  });
});

describe("items and spells", () => {
  const ORC = [{ grid: { x: 5, y: 1 }, race: "cave orc", level: 3 }];

  it("offers healing only when hurt, naming the potion", () => {
    const pack = ["3 Potions of Cure Light Wounds"];
    const full = suppliedWorld({ map: CORRIDOR, pack });
    expect(offered(planner(full).p.ask(full.view))).not.toContain("heal");
    const hurt = suppliedWorld({ map: CORRIDOR, pack, player: { hp: 5, maxHp: 20 }, monsters: [{ grid: { x: 3, y: 1 }, level: 0 }] });
    const q = asked(planner(hurt).p.ask(hurt.view));
    expect(q.context.offers.find((o) => o.goal === "heal")?.criteria).toContain("Cure Light Wounds");
  });

  it("drinks the smallest adequate healing potion", () => {
    const w = world({ map: CORRIDOR, pack: ["a Potion of Cure Light Wounds", "a Potion of Cure Serious Wounds"], player: { hp: 5, maxHp: 20 }, monsters: [{ grid: { x: 3, y: 1 }, level: 0 }] });
    const { p } = planner(w);
    const choice = p.choose(pick("heal"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "quaff", args: { handle: 1 } });
  });

  it("never uses an unidentified potion as a healing potion", () => {
    const w = world({ map: CORRIDOR, pack: ["a Light Blue Potion"], player: { hp: 5, maxHp: 20 } });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("heal");
  });

  it("offers phase, teleport, oil and an attack spell in a fight", () => {
    const w = world({
      map: CORRIDOR,
      monsters: ORC,
      player: { sp: 5, maxSp: 5 },
      pack: ["5 Scrolls of Phase Door", "a Scroll of Teleportation", "4 Flasks of Oil"],
      spells: [{ name: "Magic Missile", sidx: 0 }],
    });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toEqual(expect.arrayContaining(["fight", "throw_oil", "cast_attack", "phase", "teleport", "retreat"]));
  });

  it("offers no scroll or spell while confused, but keeps oil and melee", () => {
    const w = world({
      map: CORRIDOR,
      monsters: ORC,
      player: { sp: 5, maxSp: 5, status: { confused: 5 } },
      pack: ["5 Scrolls of Phase Door", "a Scroll of Teleportation", "4 Flasks of Oil"],
      spells: [{ name: "Magic Missile", sidx: 0 }],
    });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toEqual(expect.arrayContaining(["fight", "throw_oil"]));
    expect(goals).not.toContain("cast_attack");
    expect(goals).not.toContain("phase");
    expect(goals).not.toContain("teleport");
  });

  it("leaves out a goal whose plan issued a command but passed no game time", () => {
    const w = world({
      map: CORRIDOR,
      monsters: ORC,
      player: { sp: 5, maxSp: 5 },
      spells: [{ name: "Magic Missile", sidx: 0 }],
    });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("cast_attack"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    let command = choice.plan.step(w.view, w.act);
    let guard = 0;
    while (command !== null && guard++ < 5) command = choice.plan.step(w.view, w.act);
    expect(offered(p.ask(w.view))).not.toContain("cast_attack");
  });

  it("targets the creature before throwing oil", () => {
    const w = world({ map: CORRIDOR, monsters: ORC, pack: ["4 Flasks of Oil"] });
    const { p } = planner(w);
    const choice = p.choose(pick("throw_oil"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "throw", args: { handle: 1 } });
  });

  it("rates standing and fighting riskier when hurt", () => {
    const fresh = world({ map: CORRIDOR, monsters: ORC });
    const hurt = world({ map: CORRIDOR, monsters: ORC, player: { hp: 3, maxHp: 20 } });
    const risk = (w: ReturnType<typeof world>) =>
      asked(planner(w).p.ask(w.view)).context.offers.find((o) => o.goal === "fight")?.risk ?? 0;
    expect(risk(hurt)).toBeGreaterThan(risk(fresh));
  });

  it("offers to study an unlearned spell from a carried book, once per level", () => {
    const w = suppliedWorld({ map: CORRIDOR, pack: ["a Book of Magic Spells [Magic for Beginners]"], spells: [{ name: "Magic Missile", sidx: 0, learned: false }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toContain("study");
    const choice = p.choose(pick("study"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "study", args: { handle: 1, spell: 0 } });
    expect(offered(p.ask(w.view))).not.toContain("study");
  });

  it("offers food only when hungry", () => {
    const w = world({ map: CORRIDOR, pack: ["2 Rations of Food"], player: { status: { food: 900 } } });
    expect(offered(planner(w).p.ask(w.view))).toContain("eat");
  });
});

describe("spellcasters use study and mana", () => {
  /* A room with a down staircase, so leaving the level is on offer beside the fight. */
  const LAIR = ["##########", "#..@....>#", "#........#", "##########"];
  const WORMS = [
    { grid: { x: 2, y: 1 }, race: "clear worm mass", level: 1, raceFlags: ["MULTIPLY"] },
    { grid: { x: 4, y: 1 }, race: "clear worm mass", level: 1, raceFlags: ["MULTIPLY"] },
    { grid: { x: 3, y: 2 }, race: "clear worm mass", level: 1, raceFlags: ["MULTIPLY"] },
  ];
  const BOOK = ["a Book of Magic Spells [Magic for Beginners]"];
  const UNKNOWN = [{ name: "Magic Missile", sidx: 0, mana: 2, learned: false }];
  const KNOWN = [{ name: "Magic Missile", sidx: 0, mana: 2 }];
  const ACID = "It touches you to burn with acid (1d4).";

  it("offers study while a swarm is adjacent when the turn is survivable", () => {
    const w = suppliedWorld({ map: LAIR, pack: BOOK, spells: UNKNOWN, monsters: WORMS, monsterRecall: () => ACID });
    expect(offered(planner(w).p.ask(w.view))).toContain("study");
  });

  it("keeps study out when the swarm would deal a lethal share", () => {
    const w = suppliedWorld({ map: LAIR, pack: BOOK, spells: UNKNOWN, monsters: WORMS, monsterRecall: () => "It touches you to burn with acid (4d8)." });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("study");
  });

  it("makes a mana-stuck caster's melee against a touch creature heavier than a warrior's", () => {
    const fightOffer = (player: NonNullable<WorldSpec["player"]>, spells: NonNullable<WorldSpec["spells"]>) => {
      const w = suppliedWorld({ map: LAIR, player, spells, monsters: WORMS, monsterRecall: () => ACID, worn: ["a Dagger (1d4) (+0,+0)"] });
      const q = asked(planner(w).p.ask(w.view));
      return q.context.offers.find((o) => o.goal === "fight");
    };
    const warrior = fightOffer({ cls: "Warrior", level: 5, sp: 0, maxSp: 0 }, []);
    const empty = fightOffer({ cls: "Mage", level: 5, sp: 0, maxSp: 5 }, KNOWN);
    const full = fightOffer({ cls: "Mage", level: 5, sp: 5, maxSp: 5 }, KNOWN);
    expect(empty?.criteria).toContain("out of mana");
    expect(empty?.risk ?? 0).toBeGreaterThan(warrior?.risk ?? 0);
    expect(full?.risk).toBe(warrior?.risk);
  });

  it("offers both classes an escape when the breeder fight loses", () => {
    const mage = suppliedWorld({ map: LAIR, player: { cls: "Mage", level: 5, sp: 0, maxSp: 5 }, spells: KNOWN, monsters: WORMS, monsterRecall: () => ACID });
    expect(offered(planner(mage).p.ask(mage.view))).toContain("phase");
    const warrior = suppliedWorld({ map: LAIR, player: { cls: "Warrior", level: 5, sp: 0, maxSp: 0 }, spells: [], monsters: WORMS, monsterRecall: () => ACID });
    expect(offered(planner(warrior).p.ask(warrior.view))).toContain("phase");
  });

  it("does not treat a caster that can afford its attack spell as stranded", () => {
    const w = suppliedWorld({ map: LAIR, player: { cls: "Mage", level: 5, sp: 2, maxSp: 5 }, spells: KNOWN, monsters: WORMS, monsterRecall: () => ACID, worn: ["a Dagger (1d4) (+0,+0)"] });
    const fight = asked(planner(w).p.ask(w.view)).context.offers.find((o) => o.goal === "fight");
    expect(fight?.criteria).not.toContain("out of mana");
  });

  it("does not treat a caster with no attack spells as stranded", () => {
    const w = suppliedWorld({ map: LAIR, player: { cls: "Priest", level: 5, sp: 0, maxSp: 5 }, spells: [{ name: "Cure Light Wounds", sidx: 3, mana: 2 }], monsters: WORMS, monsterRecall: () => ACID, worn: ["a Dagger (1d4) (+0,+0)"] });
    const fight = asked(planner(w).p.ask(w.view)).context.offers.find((o) => o.goal === "fight");
    expect(fight?.criteria).not.toContain("out of mana");
  });

  it("falls back to the cannot-kill-quickly arm when the creature has no recall", () => {
    const w = suppliedWorld({ map: LAIR, player: { cls: "Mage", level: 5, sp: 0, maxSp: 5 }, spells: KNOWN, monsters: WORMS, worn: ["a Dagger (1d4) (+0,+0)"] });
    const fight = asked(planner(w).p.ask(w.view)).context.offers.find((o) => o.goal === "fight");
    expect(fight?.criteria).toContain("out of mana");
    expect(fight?.criteria).toContain("cannot be killed quickly");
  });

  it("weighs melee for a stranded caster among breeders and keeps the escapes", () => {
    const BREEDERS = [
      { grid: { x: 2, y: 1 }, race: "clear worm mass", level: 1, raceFlags: ["MULTIPLY"] },
      { grid: { x: 4, y: 1 }, race: "clear worm mass", level: 1, raceFlags: ["MULTIPLY"] },
    ];
    const w = suppliedWorld({ map: LAIR, player: { cls: "Mage", level: 5, sp: 0, maxSp: 5 }, spells: KNOWN, monsters: BREEDERS, monsterRecall: () => ACID, worn: ["a Dagger (1d4) (+0,+0)"] });
    const q = asked(planner(w).p.ask(w.view));
    expect(q.context.offers.find((o) => o.goal === "fight")?.criteria).toContain("out of mana");
    expect(offered(q)).toContain("phase");
  });

  it("warns on a walk-up fight without adding escapes at range", () => {
    const DISTANT = [{ grid: { x: 5, y: 1 }, race: "clear worm mass", level: 1, raceFlags: ["MULTIPLY"] }];
    const w = suppliedWorld({ map: LAIR, player: { cls: "Mage", level: 5, sp: 0, maxSp: 5 }, spells: KNOWN, monsters: DISTANT, monsterRecall: () => ACID, worn: ["a Dagger (1d4) (+0,+0)"] });
    const q = asked(planner(w).p.ask(w.view));
    expect(q.context.offers.find((o) => o.goal === "fight")?.criteria).toContain("out of mana");
    expect(offered(q)).not.toContain("phase");
  });
});

describe("persona", () => {
  const ORC = [{ grid: { x: 5, y: 1 }, race: "cave orc", level: 3 }];

  function withPersona(w: ReturnType<typeof world>, persona: ReturnType<typeof defaultPersona>) {
    return createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona, rng: () => 0.5, reflex: false });
  }

  it("asks the in-character question and sends the persona", () => {
    const w = world({ map: CORRIDOR, monsters: ORC });
    const persona = archetype("berserker");
    const q = asked(withPersona(w, persona).ask(w.view));
    expect(Object.keys(q.request.questions)).toEqual(["goal", "escape", "in_character"]);
    expect(q.request.state["persona"]).toMatchObject({ name: persona.name });
  });

  it("follows its nature at full strength", () => {
    const w = world({ map: CORRIDOR, monsters: ORC });
    const persona = defaultPersona("Bold");
    persona.sliders.strength = 100;
    persona.sliders.volatility = 0;
    persona.sliders.selfpreservation = 0;
    const p = withPersona(w, persona);
    const q = asked(p.ask(w.view));
    const answers: Readonly<Record<string, Answer>> = {
      goal: { type: "choice", choice: "retreat", confidence: 0.8, probabilities: { retreat: 0.8, fight: 0.2 } },
      in_character: { type: "choice", choice: "fight", confidence: 0.9, probabilities: { fight: 0.9, retreat: 0.1 } },
    };
    const choice = p.choose(answers, q.context, w.view);
    expect("plan" in choice && choice.plan.label).toBe("fight");
    expect(q.context.trace).toMatchObject({ advice: "retreat", pick: "fight" });
  });

  it("lets the safety floor overrule a reckless nature", () => {
    const w = world({ map: CORRIDOR, player: { hp: 2, maxHp: 40 }, monsters: [{ grid: { x: 4, y: 1 }, race: "Grip, Farmer Maggot's Dog", level: 30 }] });
    const persona = defaultPersona("Careful");
    persona.sliders.strength = 100;
    persona.sliders.volatility = 0;
    persona.sliders.selfpreservation = 100;
    const p = withPersona(w, persona);
    const q = asked(p.ask(w.view));
    const answers: Readonly<Record<string, Answer>> = {
      goal: { type: "choice", choice: "retreat", confidence: 0.6, probabilities: { retreat: 0.6, fight: 0.4 } },
      in_character: { type: "choice", choice: "fight", confidence: 1, probabilities: { fight: 1 } },
    };
    const choice = p.choose(answers, q.context, w.view);
    expect("plan" in choice && choice.plan.label).toBe("back away");
    expect(q.context.trace?.removed).toContain("fight");
  });

  it("picks up everything when compulsive", () => {
    const w = suppliedWorld({ map: ["#####", "#@*.#", "#####"] });
    w.moveTo({ x: 2, y: 1 });
    const persona = defaultPersona("Magpie");
    persona.quirks.compulsive.on = true;
    const p = withPersona(w, persona);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("explore"), q.context, w.view);
    expect("plan" in choice && choice.plan.label).toBe("pick up");
  });
});

describe("town goals", () => {
  it("retains refused shop routes across interruptions in the same town visit", () => {
    const w = world({ map: ["#######", "#>@..A#", "#######"], player: { depth: 0, gold: 100 }, pack: [] });
    const cell = w.view.cell;
    Object.assign(w.view, { cell: (x: number, y: number) => {
      const square = cell(x, y);
      return square !== null && y === 1 && x === 3 ? { ...square, known: false, inView: true } : square;
    } });
    const p = planner(w).p;
    const shop = () => {
      const q = p.ask(w.view);
      if ("handBack" in q) throw new Error(q.handBack);
      const choice = p.choose(pick("shop"), q.context, w.view);
      if (!("plan" in choice)) throw new Error("expected a shop plan");
      return choice.plan;
    };
    const first = shop();
    expect(first.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.advance(10);
    const resumed = shop();
    expect(resumed.step(w.view, w.act)).toBeNull();
  });

  it("offers recall to town when dungeon supplies run low", () => {
    const w = world({ map: CORRIDOR, player: { depth: 6, maxDepth: 6, gold: 300 }, pack: ["a Scroll of Word of Recall"] });
    const q = asked(planner(w).p.ask(w.view));
    expect(q.context.offers.find((offer) => offer.goal === "recall_town")?.criteria).toContain("low on Cure Light Wounds");
  });

  it("does not read recall again while one is under way", () => {
    const w = world({ map: CORRIDOR, player: { depth: 6, maxDepth: 6, gold: 300 }, pack: ["a Scroll of Word of Recall", "a Scroll of Word of Recall"] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("recall_town"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(asked(p.ask(w.view)).context.offers.map((offer) => offer.goal)).not.toContain("recall_town");
  });

  it("offers to wait out a recall already read", () => {
    const w = world({ map: CORRIDOR, player: { depth: 6, maxDepth: 6, gold: 300, recall: 12 } as never, pack: ["a Scroll of Word of Recall"] });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toContain("wait");
    expect(goals).not.toContain("recall_town");
  });

  it("waits out a pending recall in one errand, not one decision per turn", () => {
    /* The Rogue's soak shape: level 2, full health on dungeon level 1, nothing in sight, recall read, nothing left to explore; it once asked 25 times in a row. */
    const w = suppliedWorld({ map: ["#####", "#@..#", "#####"], player: { cls: "Rogue", level: 2, depth: 1, maxDepth: 1, hp: 24, maxHp: 24, recall: 20 } as never });
    const { p } = planner(w, true);
    const decided = p.ask(w.view);
    expect("reflex" in decided && decided.context.offers.map((o) => o.goal)).toEqual(["wait"]);
    if (!("reflex" in decided)) throw new Error("expected a reflex");
    let holds = 0;
    for (let turn = 0; turn < 20; turn += 1) {
      const command = decided.plan.step(w.view, w.act);
      if (command === null) break;
      expect(command).toMatchObject({ code: "hold" });
      holds += 1;
      w.advance(10);
      w.setPlayer({ recall: 19 - turn } as never);
    }
    expect(holds).toBe(20);
    w.setPlayer({ recall: 0, depth: 0 } as never);
    expect(decided.plan.step(w.view, w.act)).toBeNull();
  });

  it("trusts the recall timer when the game reports one", () => {
    expect(recallPending({ depth: 6, recall: 12 }, null, 0)).toBe(true);
    expect(recallPending({ depth: 6, recall: 0 }, { turn: 0, depth: 6 }, 10)).toBe(false);
    expect(recallPending({ depth: 6 }, { turn: 0, depth: 6 }, 10)).toBe(true);
    expect(recallPending({ depth: 0 }, { turn: 0, depth: 6 }, 10)).toBe(false);
    expect(recallPending({ depth: 6 }, { turn: 0, depth: 6 }, RECALL_WAIT_TURNS + 1)).toBe(false);
  });

  it("recalls for an affordable purchase and continues when gold cannot fund the trip", () => {
    const pack = ["a Scroll of Word of Recall", "a Potion of Cure Light Wounds", "a Scroll of Phase Door"];
    for (const player of [{ depth: 2, maxDepth: 2, gold: 300 }, { depth: 6, maxDepth: 6, gold: 10 }]) {
      const w = world({ map: CORRIDOR, player, pack });
      expect(offered(planner(w).p.ask(w.view)).includes("recall_town")).toBe(player.gold === 300);
    }
  });

  it("recalls home from near the surface once no healing or escape is left", () => {
    const w = world({ map: CORRIDOR, player: { depth: 2, maxDepth: 2, gold: 300 }, pack: ["a Scroll of Word of Recall"] });
    expect(asked(planner(w).p.ask(w.view)).context.offers.map((offer) => offer.goal)).toContain("recall_town");
  });

  it("offers shopping from mapped entrances without reading store stock", () => {
    const w = world({ map: ["#####", "#@.A#", "#####"], player: { depth: 0, maxDepth: 5 } });
    const view = { ...w.view, stores: () => { throw new Error("stock read outside store"); } };
    const q = asked(planner(w).p.ask(view));
    expect(q.context.offers.map((offer) => offer.goal)).toContain("shop");
    expect(q.context.offers.map((offer) => offer.goal)).not.toContain("recall_dungeon");
  });

  it("offers recall back down when shopping is finished", () => {
    const w = suppliedWorld({ map: ["###", "#@#", "###"], player: { depth: 0, maxDepth: 5, level: 6, maxLevel: 6 }, pack: ["a Scroll of Word of Recall"] });
    const q = asked(planner(w).p.ask(w.view));
    expect(q.context.offers.find((offer) => offer.goal === "recall_dungeon")?.criteria).toContain("250 ft");
  });

  it("offers town stairs when there is no scroll or gold", () => {
    const w = suppliedWorld({ map: ["#####", "#@>##", "#####"], player: { depth: 0, gold: 0 } });
    expect(asked(planner(w).p.ask(w.view)).context.offers.map((offer) => offer.goal)).toContain("descend");
  });

  it("offers town stairs without resting for a healthy Blackguard with no mana", () => {
    const w = suppliedWorld({ map: ["#####", "#@>##", "#####"], player: { depth: 0, cls: "Blackguard", hp: 60, maxHp: 60, sp: 0, maxSp: 3 } });
    w.moveTo({ x: 2, y: 1 });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).not.toContain("rest");
    expect(goals).toContain("descend");
  });

  it("offers rest for a healthy Mage in town with missing mana", () => {
    const w = suppliedWorld({ map: ["#####", "#@>##", "#####"], player: { depth: 0, cls: "Mage", hp: 60, maxHp: 60, sp: 0, maxSp: 3 } });
    expect(offered(planner(w).p.ask(w.view))).toContain("rest");
  });

  it("offers rest for a hurt Blackguard in town with no mana", () => {
    const w = suppliedWorld({ map: ["#####", "#@>##", "#####"], player: { depth: 0, cls: "Blackguard", hp: 30, maxHp: 60, sp: 0, maxSp: 3 } });
    expect(offered(planner(w).p.ask(w.view))).toContain("rest");
  });

  it("offers town stairs after a shop has no stock to read", () => {
    const w = suppliedWorld({ map: ["######", "#@>A##", "######"], player: { depth: 0, gold: 100 }, pack: ["a Scroll of Word of Recall", "6 Flasks of Oil"] });
    const { p } = planner(w);
    w.setPack(["2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "5 Rations of Food", "6 Flasks of Oil"]);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("shop");
    expect(offered(q)).not.toContain("descend");
    const choice = p.choose(pick("shop"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a shop plan");
    w.moveTo({ x: 3, y: 1 });
    expect(choice.plan.step(w.view, w.act)?.code).toBe("shop-exit");
    const goals = offered(p.ask(w.view));
    expect(goals).not.toContain("shop");
    expect(goals).toContain("descend");
  });

  it("keeps affordable supplies ahead of a reduced departure after one shop step failed", () => {
    const w = suppliedWorld({ map: ["######", "#@>A##", "######"], player: { depth: 0, cls: "Blackguard", hp: 30, maxHp: 60, sp: 0, maxSp: 3 }, pack: ["6 Flasks of Oil"] });
    const { p } = planner(w);
    w.setPack(["2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "5 Rations of Food", "6 Flasks of Oil"]);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("shop"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a shop plan");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    expect(p.trigger(w.view, choice.plan)).not.toBeNull();
    const goals = offered(p.ask(w.view));
    expect(goals).toContain("rest");
    expect(goals).not.toContain("shop");
    expect(goals).not.toContain("descend");
    w.setPlayer({ hp: 60 });
    expect(offered(p.ask(w.view))).not.toContain("descend");
    w.setPlayer({ gold: 0 });
    expect(offered(p.ask(w.view))).toContain("descend");
  });

  it("keeps exploring town when every visible grid is explored but the stairs are unknown", () => {
    const w = world({ map: ["#####", "#...#", "#.@.#", "#...#", "#####"], player: { depth: 0, gold: 0, light: 0 } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.map((offer) => offer.goal)).toContain("explore");
    const choice = p.choose(pick("explore"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected an explore plan");
    expect(choice.plan.step(w.view, w.act)?.code).toBe("walk");
  });

  it("takes the town stairs with a recall scroll but no depth to return to", () => {
    const w = suppliedWorld({ map: ["#####", "#@>##", "#####"], player: { depth: 0, maxDepth: 0, gold: 0 }, pack: ["a Scroll of Word of Recall"] });
    const goals = asked(planner(w).p.ask(w.view)).context.offers.map((offer) => offer.goal);
    expect(goals).toContain("descend");
    expect(goals).not.toContain("recall_dungeon");
  });
});

describe("gear and detection", () => {
  /** The fake derives only a visible, fully known change; no hidden item fields are used. */
  function simulatedView(w: ReturnType<typeof world>, acChange: number, afterEquipment = w.view.equipment(), manaChange = 0): AgentView {
    const before = w.view.player();
    const after = { ...before, ac: before.ac + acChange, maxSp: before.maxSp + manaChange };
    const simulation = {
      before: { player: before, equipment: w.view.equipment(), stats: { resists: [], resistElements: [] } },
      after: { player: after, equipment: afterEquipment, stats: { resists: [], resistElements: [] } },
      delta: { ac: acChange, toH: 0, toD: 0, blows: 0, shots: 0, speed: 0, maxHp: 0, maxSp: manaChange, light: 0, resists: [] },
      placements: [{ slot: 0, worn: w.view.inventory()[0], displaced: w.view.equipment()[0] ?? null }],
      unresolved: [],
    } as unknown as LoadoutSimulation;
    return { ...w.view, simulateLoadout: () => simulation };
  }

  it("offers a clear upgrade and wears it once", () => {
    const w = world({ map: CORRIDOR, pack: ["Leather Armour [8,+2]"], worn: ["Leather Armour [2,+0]"] });
    const view = simulatedView(w, 6);
    const { p } = planner(w);
    const q = asked(p.ask(view));
    expect(q.context.offers.find((o) => o.goal === "wear")?.criteria).toContain("armour class 16 instead of 10");
    const choice = p.choose(pick("wear"), q.context, view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(view, w.act)).toEqual({ code: "wield", args: { handle: 1 } });
    expect(choice.plan.step(view, w.act)).toBeNull();
  });

  it("does not offer a worse known item", () => {
    const w = suppliedWorld({ map: CORRIDOR, pack: ["Leather Armour [2,+0]"], worn: ["Leather Armour [8,+2]"] });
    expect(offered(planner(w).p.ask(simulatedView(w, -6)))).not.toContain("wear");
    const curious = defaultPersona();
    curious.sliders.curiosity = 90;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona: curious, reflex: false });
    expect(offered(p.ask(w.view))).not.toContain("wear");
  });

  it("counts a caster's mana loss against an armour gain", () => {
    const w = world({ map: CORRIDOR, pack: ["Leather Armour [8,+2]"], worn: ["Leather Armour [2,+0]"], player: { sp: 10, maxSp: 10 } });
    expect(gearCandidates(simulatedView(w, 6, w.view.equipment(), -10))).toEqual([]);
  });

  it("uses the shown name when a loadout simulation is unavailable", () => {
    const w = world({ map: CORRIDOR, pack: ["Leather Armour [8,+2]"], worn: ["Leather Armour [2,+0]"] });
    const view: AgentView = { ...w.view, simulateLoadout: () => null };
    expect(gearCandidates(view)[0]).toMatchObject({ unknown: true, handle: 1 });
  });

  it("tries an unknown item only when curious and never simulates its runes", () => {
    const w = suppliedWorld({ map: CORRIDOR, pack: ["Leather Shield [8] {??}"], worn: ["Leather Shield [4,+0]"] });
    const view: AgentView = { ...w.view, simulateLoadout: () => { throw new Error("unknown runes were simulated"); } };
    expect(offered(planner(w).p.ask(view))).not.toContain("wear");
    const curious = defaultPersona();
    curious.sliders.curiosity = 50;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona: curious, reflex: false });
    expect(asked(p.ask(view)).context.offers.find((o) => o.goal === "wear")?.criteria).toContain("unknown Leather Shield");
    const magical = suppliedWorld({ map: CORRIDOR, pack: ["Leather Shield [8,+2] {magical}"] });
    const magicalView: AgentView = { ...magical.view, simulateLoadout: () => { throw new Error("magical mark was simulated"); } };
    expect(gearCandidates(magicalView)[0]?.unknown).toBe(true);
  });

  it("does not replace a visibly cursed shield", () => {
    const w = world({ map: CORRIDOR, pack: ["Leather Shield [8,+3]"], worn: ["Leather Shield [4,+0] {cursed}"] });
    expect(gearCandidates(simulatedView(w, 8))).toEqual([]);
  });

  it("keeps the only launcher while carrying ammunition", () => {
    const w = world({ map: CORRIDOR, pack: ["Long Bow (x3) (+4,+4)", "20 Arrows"], worn: ["Short Bow (x2) (+0,+0)"] });
    const view = simulatedView(w, 8, []);
    expect(gearCandidates(view)).toEqual([]);
  });

  it("offers detection on arrival once and reads the scroll", () => {
    const w = suppliedWorld({ map: CORRIDOR, pack: ["a Scroll of Magic Mapping"] });
    const { p } = planner(w);
    const q = reflexed(p.ask(w.view));
    expect(q.context.offers.map((o) => o.goal)).toContain("detect");
    expect(offered(p.ask(w.view))).not.toContain("detect");
    const choice = p.choose(pick("detect"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "read", args: { handle: 1 } });
    w.setPlayer({ depth: 2 });
    expect(offered(p.ask(w.view))).toContain("detect");
  });

  it("waits to survey when an awake creature is in sight", () => {
    const w = world({ map: CORRIDOR, pack: ["a Rod of Detection"], monsters: [{ grid: { x: 5, y: 1 } }] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("detect");
  });

  it("zaps a known detection rod or casts a learned detection spell", () => {
    const rod = world({ map: CORRIDOR, pack: ["a Rod of Treasure Location"] });
    const rodPlanner = planner(rod).p;
    const rodChoice = rodPlanner.choose(pick("detect"), asked(rodPlanner.ask(rod.view)).context, rod.view);
    if (!("plan" in rodChoice)) throw new Error("expected a plan");
    expect(rodChoice.plan.step(rod.view, rod.act)).toEqual({ code: "zap-rod", args: { handle: 1 } });

    const mage = world({ map: CORRIDOR, player: { sp: 5, maxSp: 5 }, spells: [{ name: "Find Traps, Doors & Stairs", sidx: 7 }] });
    const magePlanner = planner(mage).p;
    const mageChoice = magePlanner.choose(pick("detect"), asked(magePlanner.ask(mage.view)).context, mage.view);
    if (!("plan" in mageChoice)) throw new Error("expected a plan");
    expect(mageChoice.plan.step(mage.view, mage.act)).toEqual({ code: "cast", args: { spell: 7 } });
    expect(goalOfCommand({ code: "cast", args: { spell: 7 } }, mage.view)).toBe("detect");
  });

  it("maps wear and detection commands from the player", () => {
    const w = world({ map: CORRIDOR, pack: ["Leather Shield [8]", "a Rod of Detection"] });
    expect(goalOfCommand({ code: "wield", args: { handle: 1 } }, w.view)).toBe("wear");
    expect(goalOfCommand({ code: "zap-rod", args: { handle: 2 } }, w.view)).toBe("detect");
    const scroll = world({ map: CORRIDOR, pack: ["a Scroll of Magic Mapping"] });
    expect(goalOfCommand({ code: "read", args: { handle: 1 } }, scroll.view)).toBe("detect");
    expect(goalLabel("wear")).toBe("wear gear");
  });
});

describe("dreaded creatures", () => {
  it("rate a kind that killed an ancestor as dangerous at least", () => {
    expect(threatIndex({ level: 0, raceFlags: [], race: "mean-looking mercenary" }, 1, 10)).toBe(0);
    expect(threatIndex({ level: 0, raceFlags: [], race: "mean-looking mercenary" }, 1, 10, new Set(["mean-looking mercenary"]))).toBe(2);
  });
});

describe("fear, swarms and refused commands", () => {
  const ROOM = ["##########", "#<@......#", "#........#", "#........#", "##########"];
  const worms = (n: number) => Array.from({ length: n }, (_, i) => ({ grid: { x: 3 + i, y: 3 }, race: "green worm mass", level: 1, raceFlags: ["MULTIPLY"] }));
  const goals = (w: ReturnType<typeof world>, dreaded: readonly string[] = []) =>
    offered(createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => undefined, dreaded: () => new Set(dreaded) }).ask(w.view));

  it("offers no melee to an afraid character, and offers a way out instead", () => {
    const w = world({ map: CORRIDOR, player: { status: { afraid: 10 } } as never, pack: ["a Scroll of Phase Door"], monsters: [{ grid: { x: 3, y: 1 }, race: "acolyte", level: 2 }] });
    expect(String(asked(planner(w).p.ask(w.view)).request.state["status"])).toContain("cannot attack in melee");
    const offered = goals(w);
    expect(offered).not.toContain("fight");
    expect(offered).toContain("phase");
    expect(offered).toContain("retreat");
  });

  it("offers to leave when the clearing forecast exceeds the loss budget", () => {
    expect(goals(world({ map: ROOM, player: { depth: 2, level: 6 }, pack: ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "5 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"], monsters: worms(3) }))).toContain("leave_level");
    expect(goals(world({ map: ROOM, player: { depth: 2, level: 6 }, monsters: worms(4) }))).toContain("leave_level");
  });

  it("leaves sooner when a breeder of that kind has hurt the line before", () => {
    expect(goals(world({ map: ROOM, player: { depth: 2 }, monsters: worms(3) }), ["green worm mass"])).toContain("leave_level");
  });

  it("walks to the nearest stairs to leave a swarm", () => {
    const w = suppliedWorld({ map: ROOM, player: { depth: 2 }, monsters: worms(6) });
    const { p } = planner(w);
    const choice = p.choose(pick("leave_level"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ dir: 4 });
  });

  it("does not stop a plan for one more of a breeder already seen, but does for anything else", () => {
    const w = suppliedWorld({ map: ["###########", "#<@....... ", "#........##", "#........#", "##########"], player: { depth: 2, level: 6 }, monsters: worms(2) });
    const { p } = planner(w);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([...worms(3)]);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
    w.setMonsters([...worms(3), { grid: { x: 8, y: 1 }, race: "jackal", level: 1 }]);
    expect(p.trigger(w.view, choice.plan)).not.toBeNull();
  });

  it("does not stop a plan for a breeder already counted whose blow costs less than a tenth of the character's hit points", () => {
    const biters = (n: number) => [{ x: 3, y: 1 }, { x: 3, y: 2 }, { x: 2, y: 2 }].slice(0, n).map((grid) => ({ grid, race: "green worm mass", level: 1, raceFlags: ["MULTIPLY"] }));
    const w = suppliedWorld({ map: ["###########", "#<@....... ", "#........##", "#........#", "##########"], player: { depth: 2, level: 6, hp: 60, maxHp: 60 }, monsters: biters(2), monsterRecall: () => "It can crawl to poison (1d3)." });
    const { p } = planner(w);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters(biters(3));
    expect(p.trigger(w.view, choice.plan)).toBeNull();
  });

  it("does not interrupt the stair search on a marked breeder level", () => {
    /* Record shape: each explore choice on the marked level was interrupted with 0 commands. */
    const w = suppliedWorld({ map: ["##########", "#.@,,,,,,#", "##########"], player: { level: 2, hp: 36, maxHp: 36 }, monsters: worms(3) });
    const { p } = planner(w);
    p.ask(w.view);
    w.setMonsters([]);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("explore");
    const choice = p.choose(pick("explore"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    w.advance(1);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
  });

  it("offers a search for the down staircase to a ready Warrior with none known", () => {
    const row = `#<@${".".repeat(27)}${",".repeat(7)}#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Warrior", level: 3, maxLevel: 3, hp: 54, maxHp: 54 } });
    expect(createJourney(w.terrain).searching(w.view)).toBe(true);
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toContain("explore");
    expect(q.context.offers.find((offer) => offer.goal === "explore")?.criteria).toContain("staircase onward");
  });

  it("walks a ready character to the down stairs and issues the descent", () => {
    const row = `#<@${".".repeat(27)}>#`;
    const wall = "#".repeat(row.length);
    const w = suppliedWorld({ map: [wall, row, wall], player: { cls: "Warrior", level: 3, maxLevel: 3, hp: 54, maxHp: 54 }, pack: ["6 Flasks of Oil"] });
    const { p } = planner(w);
    const q = reflexed(p.ask(w.view));
    expect(offered(q)).toContain("descend");
    const choice = q;
    if (!("plan" in choice)) throw new Error("expected a descent plan");
    const step: Readonly<Record<number, readonly [number, number]>> = { 1: [-1, 1], 2: [0, 1], 3: [1, 1], 4: [-1, 0], 6: [1, 0], 7: [-1, -1], 8: [0, -1], 9: [1, -1] };
    let command = choice.plan.step(w.view, w.act);
    let guard = 0;
    while (command !== null && command.code !== "descend" && guard < 60) {
      if (command.code === "walk") {
        const dir = step[(command as { readonly dir?: number }).dir ?? 0];
        if (dir !== undefined) w.moveTo({ x: w.view.player().grid.x + dir[0], y: w.view.player().grid.y + dir[1] });
      }
      guard += 1;
      command = choice.plan.step(w.view, w.act);
    }
    expect(command).toEqual({ code: "descend" });
  });

  it("gives up an errand whose commands pass no game time", () => {
    const w = world({ map: CORRIDOR, monsters: [{ grid: { x: 6, y: 1 }, race: "cave orc", level: 3 }] });
    const { p, logged } = planner(w);
    const choice = p.choose(pick("fight"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    let issued = 0;
    while (choice.plan.step(w.view, w.act) !== null && issued < 10) issued += 1;
    expect(issued).toBeLessThanOrEqual(3);
    expect(logged.join("\n")).toContain("no time passed");
  });

  it("sees missiles in the quiver", () => {
    const w = world({ map: CORRIDOR, worn: ["a Sling (x2)"], quiver: ["20 Iron Shots"], monsters: [{ grid: { x: 6, y: 1 }, race: "cave orc", level: 3 }] });
    expect(goals(w)).toContain("shoot");
  });
});

describe("soak findings", () => {
  it("refreshes a cleared DL1 for a level 1 Blackguard instead of waiting", () => {
    const w = suppliedWorld({ map: ["#########", "#<...@.>#", "#########"], player: { cls: "Blackguard", depth: 1, maxDepth: 1, level: 1, maxLevel: 1, hp: 21, maxHp: 21, sp: 5, maxSp: 8 } });
    const p = refreshPlanner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("leave_level");
    expect(offered(q)).not.toContain("wait");
    const choice = p.choose(pick("leave_level"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a level refresh");
    for (let x = 5; x > 1; x -= 1) {
      expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
      w.moveTo({ x: x - 1, y: 1 });
      w.advance(10);
    }
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it("offers a checked refresh beyond the tactical escape search budget", () => {
    const wall = "#".repeat(102);
    const map = [wall, `#@${".".repeat(98)}<#`, ...Array.from({ length: 49 }, () => `#${".".repeat(100)}#`), wall];
    const w = suppliedWorld({ map, player: { cls: "Blackguard", depth: 1, maxDepth: 1, level: 1, maxLevel: 1, hp: 21, maxHp: 21 } });
    const p = refreshPlanner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("leave_level");
    expect(offered(q)).not.toContain("wait");
    const choice = p.choose(pick("leave_level"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a checked refresh");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "walk" });
  });

  it.each([false, true])("offers the weak Blackguard town descent with no purchases and missing reserves %s", (missing) => {
    const w = suppliedWorld({ map: ["#########", "#.@....>#", "#########"], player: { cls: "Blackguard", depth: 0, maxDepth: 1, level: 1, maxLevel: 1, hp: 21, maxHp: 21, gold: 0 } });
    if (missing) w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("descend");
    expect(offered(q)).not.toContain("shop");
    expect(offered(q)).not.toContain("wait");
    const choice = p.choose(pick("descend"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected town departure");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("keeps hunting a visible sleeper when a cleared floor cannot refresh past it", () => {
    const w = suppliedWorld({ map: ["##########", "#<.@.....#", "##########"], player: { cls: "Blackguard", depth: 1, maxDepth: 1, level: 1, maxLevel: 1, hp: 21, maxHp: 21 }, monsters: [{ grid: { x: 6, y: 1 }, race: "giant white mouse", level: 1, asleep: true }] });
    const { p } = planner(w);
    for (let turn = 0; turn < 8; turn += 1) {
      const q = asked(p.ask(w.view));
      expect(offered(q)).toContain("fight");
      expect(offered(q)).not.toContain("wait");
      w.advance(10);
    }
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("fight"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected sleeper pursuit");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it.each([false, true])("bounds repeated Blackguard exploration when steps fail with low supplies %s", (low) => {
    const w = suppliedWorld({ map: ["############", "#.@.....,,,#", "############"], player: { cls: "Blackguard", depth: 1, maxDepth: 1, level: 3, maxLevel: 3, hp: 38, maxHp: 38, sp: 0, maxSp: 4, gold: 71 } });
    if (low) w.setPack(["a Ration of Food", "2 Wooden Torches (5000 turns)"]);
    const logged: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (message) => logged.push(message), reflex: false, townCall: () => "a restock it chose before supplies ran low" });
    for (let round = 0; round < 2; round += 1) {
      const q = asked(p.ask(w.view));
      expect(offered(q)).toContain("explore");
      const choice = p.choose(pick("explore"), q.context, w.view);
      if (!("plan" in choice)) throw new Error("expected exploration");
      expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
      w.advance(10);
    }
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("explore"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected the final exploration attempt");
    expect(choice.plan.step(w.view, w.act)).toBeNull();
    w.advance(10);
    const next = p.ask(w.view);
    if (low && !("handBack" in next)) expect(offered(next)).not.toContain("explore");
    if (!low) expect(offered(next)).toEqual(expect.arrayContaining(["step_aside", "wait"]));
  });

  it("offers the level 3 Blackguard a ready descent with an early restock choice and no frontier", () => {
    const w = suppliedWorld({ map: ["########", "#.@...>#", "########"], player: { cls: "Blackguard", depth: 1, maxDepth: 1, level: 3, maxLevel: 3, hp: 38, maxHp: 38, sp: 0, maxSp: 4, gold: 71 }, pack: ["6 Flasks of Oil"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, townCall: () => "a restock it chose before supplies ran low" });
    const q = reflexed(p.ask(w.view));
    expect(offered(q)).toContain("descend");
    const choice = q;
    if (!("plan" in choice)) throw new Error("expected descent");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("widens to exploration before waiting for a fight that passed no game time", () => {
    const row = `#.@${".".repeat(23)},#`;
    const w = suppliedWorld({ map: ["#".repeat(row.length), row, `###....${"#".repeat(row.length - 7)}`, "#".repeat(row.length)], player: { cls: "Blackguard", level: 1, maxLevel: 1, hp: 21, maxHp: 21, sp: 0, maxSp: 4 }, monsters: [{ grid: { x: 5, y: 1 }, race: "giant white mouse", level: 1, asleep: true }] });
    const { p } = planner(w);
    const first = asked(p.ask(w.view));
    expect(offered(first)).toEqual(["fight", "explore"]);
    const fight = p.choose(pick("fight"), first.context, w.view);
    if (!("plan" in fight)) throw new Error("expected a fight");
    let command = fight.plan.step(w.view, w.act);
    for (let step = 0; command !== null && step < 5; step += 1) command = fight.plan.step(w.view, w.act);
    expect(command).toBeNull();
    const next = asked(p.ask(w.view));
    expect(offered(next)).toContain("explore");
    expect(offered(next)).not.toContain("wait");
    const choice = p.choose(pick("explore"), next.context, w.view);
    if (!("plan" in choice)) throw new Error("expected exploration after the stalled fight");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("passes a turn when a frightened character has no usable attack or escape", () => {
    const w = world({ map: ["#####", "#@.##", "#####"], player: { hp: 3, maxHp: 20, status: { afraid: 10 } }, monsters: [{ grid: { x: 2, y: 1 }, level: 30, speed: 140 }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("endure");
    const choice = p.choose({}, q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a last resort wait");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "hold" });
  });
  it.each(["Rogue", "Mage"])("explores beyond the initial stair leash when a level 1 %s cannot descend", (cls) => {
    const w = suppliedWorld({ map: ["#######################", "#<@..................,#", "#######################"], player: { cls, level: 1, maxLevel: 1, depth: 1, maxDepth: 1 } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("explore");
    expect(offered(q)).not.toContain("descend");
    const choice = p.choose({}, q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected wider exploration");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 17, y: 1 });
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("keeps exploration below the persona training minimum", () => {
    const w = suppliedWorld({ map: ["#######################", "#<@>.................,#", "#######################"], player: { cls: "Rogue", level: 1, maxLevel: 1, depth: 1, maxDepth: 1, hp: 14, maxHp: 14 } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).not.toContain("descend");
    expect(offered(q)).toContain("explore");
    const choice = p.choose(pick("none_of_these"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected wider exploration");
    expect(choice.plan.label).toBe("explore");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 18, y: 1 });
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("keeps a badly hurt character inside the leash when the descent is held back", () => {
    const w = suppliedWorld({ map: ["#######################", "#<@>.................,#", "#######################"], player: { cls: "Rogue", level: 2, maxLevel: 2, depth: 1, maxDepth: 1, hp: 6, maxHp: 20 } });
    const { p } = planner(w);
    expect(offered(asked(p.ask(w.view)))).not.toContain("explore");
  });

  it("holds when poison alone could kill the character, so game time passes", () => {
    const w = world({ map: ["#######", "#..@..#", "#######"], player: { cls: "Rogue", level: 2, maxLevel: 2, depth: 2, maxDepth: 2, hp: 1, maxHp: 20, status: { poisoned: 10 } } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toEqual(["endure"]);
    const choice = p.choose(pick("endure"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a hold");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "hold" });
  });

  it("lets the town Warrior walk to the stairs after refusing every offer", () => {
    const w = suppliedWorld({ map: ["########", "#.@..>.#", "########"], player: { cls: "Warrior", level: 1, maxLevel: 1, depth: 0, maxDepth: 0, hp: 20, maxHp: 20, gold: 0 } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("descend");
    const choice = p.choose(pick("none_of_these"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a trip to the stairs");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("expires damage memory when a creature stays outside perception after a fight", () => {
    const w = suppliedWorld({ map: ["########", "#.@..>.#", "########"], player: { depth: 0, maxDepth: 0 }, monsters: [{ grid: { x: 3, y: 1 }, race: "singing, happy drunk" }] });
    const { p } = planner(w);
    p.ask(w.view);
    w.setMonsters([]);
    w.advance(51);
    const q = asked(p.ask(w.view));
    expect(String(q.request.state["incoming"])).toContain("Up to 0 HP damage in one action (none) and 0 in two (none)");
  });

  const BREEDER_DOOR = ["##########", "#<.@/....#", "##########"];
  const doorBreeders = [5, 6, 7].map((x) => ({ grid: { x, y: 1 }, race: "white worm mass", level: 1, raceFlags: ["MULTIPLY"] }));

  it("offers and rechecks a door that delays the breeders while leaving the exit open", () => {
    const w = suppliedWorld({ map: BREEDER_DOOR, player: { level: 2, hp: 16, maxHp: 16 }, monsters: doorBreeders });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("close_door");
    expect(offered(q)).not.toContain("fight");
    const choice = p.choose(pick("close_door"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "close", dir: 6 });
    expect(goalOfCommand({ code: "close", dir: 6 }, w.view)).toBe("close_door");
    expect(goalLabel("close_door")).toBe("close a door");
  });

  it("does not close a door when the action is lethal, occupied or cannot slow a breeder", () => {
    const lethal = suppliedWorld({ map: BREEDER_DOOR, player: { level: 2, hp: 1, maxHp: 16 }, monsters: [{ ...doorBreeders[0]!, grid: { x: 2, y: 1 } }, ...doorBreeders.slice(1)] });
    expect(offered(planner(lethal).p.ask(lethal.view))).not.toContain("close_door");
    const occupied = suppliedWorld({ map: BREEDER_DOOR, player: { level: 2 }, monsters: [{ ...doorBreeders[0]!, grid: { x: 4, y: 1 } }, ...doorBreeders.slice(1)] });
    expect(offered(planner(occupied).p.ask(occupied.view))).not.toContain("close_door");
    const passing = suppliedWorld({ map: BREEDER_DOOR, player: { level: 2 }, monsters: doorBreeders.map((monster) => ({ ...monster, raceFlags: ["MULTIPLY", "PASS_WALL"] })) });
    expect(offered(planner(passing).p.ask(passing.view))).not.toContain("close_door");
    const blockedExit = suppliedWorld({ map: ["##########", "###@/.>..#", "##########"], player: { level: 2 }, monsters: doorBreeders });
    expect(offered(planner(blockedExit).p.ask(blockedExit.view))).toContain("phase");
  });

  it("rechecks door safety before executing an already chosen closure", () => {
    const w = suppliedWorld({ map: BREEDER_DOOR, player: { level: 2, hp: 16, maxHp: 16 }, monsters: doorBreeders });
    const { p } = planner(w);
    const choice = p.choose(pick("close_door"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setPlayer({ hp: 1 });
    w.setMonsters([{ ...doorBreeders[0]!, grid: { x: 2, y: 1 } }, ...doorBreeders.slice(1)]);
    expect(choice.plan.step(w.view, w.act)).toBeNull();
  });

  const TWO_STAIRS = ["##########", "#<@.....>#", "#........#", "#........#", "##########"];
  const planOf = (p: ReturnType<typeof planner>["p"], w: ReturnType<typeof world>, goal: string) => {
    const choice = p.choose(pick(goal), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    return choice.plan;
  };

  it("takes the nearer up staircase when the down route crosses a swarm", () => {
    const worms = Array.from({ length: 6 }, (_, i) => ({ grid: { x: 2 + i, y: 3 }, race: "white worm mass", level: 1, raceFlags: ["MULTIPLY"] }));
    const w = suppliedWorld({ map: TWO_STAIRS, player: { depth: 1 }, monsters: worms });
    const { p } = planner(w);
    expect(asked(p.ask(w.view)).context.offers.find((o) => o.goal === "leave_level")?.criteria).toContain("up or down");
    expect(planOf(planner(w).p, w, "leave_level").step(w.view, w.act)).toMatchObject({ dir: 4 });
  });

  it("retreats at full health from a fair fight only down the stairs, never back up to town", () => {
    /* The soak's warrior at full health on level 1, beside the up staircase, with a worm mass awake. */
    const worm = [{ grid: { x: 4, y: 3 }, race: "white worm mass", level: 1, raceFlags: ["MULTIPLY"] }];
    const w = world({ map: TWO_STAIRS, player: { level: 1, depth: 1 }, monsters: worm, monsterRecall: () => "It can bite to hurt (1d1, 50%)." });
    w.moveTo({ x: 1, y: 1 });
    const offer = asked(planner(w).p.ask(w.view)).context.offers.find((o) => o.goal === "retreat");
    expect(offer?.criteria).toContain("down staircase");
    const step = planOf(planner(w).p, w, "retreat").step(w.view, w.act);
    expect(step?.code).toBe("walk");
    const upOnly = world({ map: ["##########", "#<@......#", "#........#", "#........#", "##########"], player: { level: 1, depth: 1 }, monsters: worm });
    upOnly.moveTo({ x: 1, y: 1 });
    expect(offered(planner(upOnly).p.ask(upOnly.view))).not.toContain("retreat");
  });

  it("still takes the nearest staircase when the danger is pressing", () => {
    const mouse = [{ grid: { x: 2, y: 2 }, race: "giant white mouse", level: 1, raceFlags: ["MULTIPLY"] }];
    const w = world({ map: TWO_STAIRS, player: { level: 1, depth: 1, hp: 7, maxHp: 13 }, monsters: mouse });
    w.moveTo({ x: 1, y: 1 });
    expect(planOf(planner(w).p, w, "retreat").step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it("takes the town's down staircase as an escape when hurt, since no townsperson follows", () => {
    /* The soak's priest in town at 7 of 13 hit points, standing on the staircase with a townsperson beside it. */
    const w = world({
      map: ["##########", "#........#", "#...>@...#", "#........#", "##########"],
      player: { level: 1, cls: "Priest", depth: 0, maxDepth: 1, hp: 7, maxHp: 13 },
      monsters: [{ grid: { x: 5, y: 2 }, race: "mean-looking mercenary", level: 0, speed: 100 }],
    });
    w.moveTo({ x: 4, y: 2 });
    const offer = asked(planner(w).p.ask(w.view)).context.offers.find((o) => o.goal === "retreat");
    expect(offer?.criteria).toContain("down staircase");
    expect(planOf(planner(w).p, w, "retreat").step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it("only steps away from a townsperson at good health, without taking the town's staircase", () => {
    const w = world({
      map: ["##########", "#........#", "#...>@...#", "#........#", "##########"],
      player: { level: 5, cls: "Priest", depth: 0, maxDepth: 1, hp: 13, maxHp: 13 },
      monsters: [{ grid: { x: 6, y: 2 }, race: "mean-looking mercenary", level: 0, speed: 100 }],
    });
    w.moveTo({ x: 4, y: 2 });
    const offer = asked(planner(w).p.ask(w.view)).context.offers.find((o) => o.goal === "retreat");
    if (offer !== undefined) expect(offer.criteria).not.toContain("staircase");
  });

  it("does not walk up to a mercenary in town at the first levels, and takes the stairs instead", () => {
    const w = world({
      map: ["##########", "#........#", "#...>@...#", "#........#", "##########"],
      player: { level: 1, cls: "Priest", depth: 0, maxDepth: 1, hp: 13, maxHp: 13 },
      monsters: [{ grid: { x: 8, y: 2 }, race: "mean-looking mercenary", level: 0, speed: 100 }],
    });
    w.moveTo({ x: 4, y: 2 });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).not.toContain("fight");
    expect(goals).not.toContain("throw_oil");
    expect(goals).toContain("retreat");
  });

  it("leaves a goal out once it has started three times on one game turn", () => {
    /* The soak's priest chose retreat about 1,500 times at game turn 3011. */
    const w = world({ map: TWO_STAIRS, player: { level: 1, cls: "Priest", depth: 1, hp: 7, maxHp: 13 }, monsters: [{ grid: { x: 2, y: 2 }, race: "giant white mouse", level: 1 }] });
    w.moveTo({ x: 1, y: 1 });
    const { p, logged } = planner(w);
    for (let i = 0; i < 3; i += 1) {
      const q = asked(p.ask(w.view));
      expect(offered(q)).toContain("retreat");
      p.choose(pick("retreat"), q.context, w.view);
    }
    expect(offered(p.ask(w.view))).not.toContain("retreat");
    expect(logged.join("\n")).toContain("retreat is left out until game time passes");
    w.advance(1);
    expect(offered(p.ask(w.view))).toContain("retreat");
  });

  it("keeps exploring when another weak worm leaves a health reserve", () => {
    const worm = (x: number, y: number) => ({ grid: { x, y }, race: "white worm mass", level: 1, raceFlags: ["MULTIPLY"], asleep: true });
    const w = suppliedWorld({ map: ["###########", "#<@....... ", "#........##", "#........#", "##########"], player: { depth: 1 }, monsters: [worm(6, 3)] });
    const { p } = planner(w);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([worm(6, 3), worm(3, 2)]);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
  });

  it("rests rather than waits while a recall is pending, hurt and out of mana", () => {
    /* The soak's mage waited 32 times in a row at 5 of 10 hit points and no mana. */
    const w = world({ map: CORRIDOR, player: { cls: "Mage", level: 1, depth: 1, hp: 5, maxHp: 10, sp: 0, maxSp: 2, recall: 12 } as never });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "rest" });
    expect(q.reflex).toBe("routine upkeep");
  });

  it("offers to leave a walked-out floor with no way down known", () => {
    const w = world({ map: ["########", "#<@....#", "########"], player: { depth: 1 } });
    expect(offered(planner(w).p.ask(w.view))).toContain("leave_level");
  });

  it("takes the up stairs from a walked-out Rogue floor despite known down stairs", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>.#", "########"], player: { cls: "Rogue", depth: 1, level: 1, maxLevel: 1, hp: 7, maxHp: 7 } });
    const p = refreshPlanner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.find((offer) => offer.goal === "leave_level")?.criteria).toContain("up staircase");
    expect(offered(q)).not.toContain("descend");
    const choice = p.choose(pick("leave_level"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected an exit plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
    w.moveTo({ x: 1, y: 1 });
    w.advance(10);
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "ascend" });
    expect(w.issued.some((command) => command.code === "descend")).toBe(false);
  });

  it("takes down stairs under attack despite preparation debt", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>.#", "########"], player: { cls: "Rogue", depth: 1, level: 1, maxLevel: 1, hp: 7, maxHp: 7 } });
    const { p } = planner(w);
    w.moveTo({ x: 5, y: 1 });
    w.setMonsters([{ grid: { x: 6, y: 1 }, level: 1 }]);
    const choice = p.choose(pick("leave_level"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected an exit plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "descend" });
    expect(w.issued.some((command) => command.code === "descend")).toBe(true);
  });

  it("keeps an unprepared ordinary descent behind the training minimum", () => {
    const w = suppliedWorld({ map: ["########", "#.@..>.#", "########"], player: { cls: "Rogue", depth: 1, level: 1, maxLevel: 1 } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).not.toContain("leave_level");
    expect(offered(q)).not.toContain("descend");
    const choice = p.choose({ ...pick("descend"), ready_to_descend: { type: "noul", p: 0.1 } }, q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.label).not.toContain("down");
    expect(w.issued.some((command) => command.code === "descend")).toBe(false);
  });

  it("rechecks readiness before taking the down stairs in a leave plan", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>.#", "########"], player: { cls: "Rogue", depth: 1, level: 2, maxLevel: 2 }, messages: ["Omens of death haunt this place."] });
    const { p } = planner(w);
    const choice = p.choose(pick("leave_level"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected an exit plan");
    w.moveTo({ x: 5, y: 1 });
    w.setPlayer({ maxHp: 14 });
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
    expect(w.issued.some((command) => command.code === "descend")).toBe(false);
  });
});

describe("harmless creatures", () => {
  const TOWN = ["############", "#..........#", "#..@.......#", "#..........#", "############"];
  /* The soak Mage in town: full health, no mana, and Farmer Maggot six steps
   * away with his attacks not yet known. Each time he came into view the rest
   * ended and the Mage backed away, 56 times in 12 minutes. */
  const maggot = (x: number, flags: string[] = ["UNIQUE", "RAND_25"]) => ({ grid: { x, y: 2 }, race: "Farmer Maggot", level: 2, speed: 120, raceFlags: flags });
  const mage = { level: 1, cls: "Mage", depth: 0, hp: 10, maxHp: 10, sp: 0, maxSp: 2 };

  it("rests with a wandering townsman in view instead of backing away from him", () => {
    const w = world({ map: TOWN, player: mage, monsters: [maggot(9)] });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toContain("rest");
    expect(goals).not.toContain("retreat");
    expect(goals).not.toContain("phase");
    expect(goals).toContain("fight");
  });

  it("does not end a plan when a wandering townsman comes into view", () => {
    const w = world({ map: TOWN, player: mage });
    const { p } = planner(w);
    const choice = p.choose(pick("rest"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([maggot(9)]);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
  });

  it("does not count a creature as new when it steps back into view on the same level", () => {
    const jackal = { grid: { x: 6, y: 1 }, race: "jackal", level: 1 };
    const w = suppliedWorld({ map: CORRIDOR, player: { depth: 1 }, monsters: [jackal] });
    const { p } = planner(w);
    p.ask(w.view);
    w.setMonsters([]);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([jackal]);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
  });

  it("still stops a plan for a new creature of another kind on a reused id", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { depth: 1 }, monsters: [{ grid: { x: 6, y: 1 }, race: "jackal", level: 1, visible: false }] });
    const { p } = planner(w);
    w.setMonsters([{ grid: { x: 6, y: 1 }, race: "jackal", level: 1 }]);
    p.ask(w.view);
    w.setMonsters([{ grid: { x: 6, y: 1 }, race: "cave spider", level: 2, visible: false }]);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([{ grid: { x: 6, y: 1 }, race: "cave spider", level: 2 }]);
    expect(p.trigger(w.view, choice.plan)).toBe("Cave spider came into view.");
  });

  it("does not end a plan for a creature that never strikes", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { depth: 2 } });
    const { p } = planner(w);
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([{ grid: { x: 6, y: 1 }, race: "floating eye", level: 1, raceFlags: ["NEVER_MOVE", "NEVER_BLOW"] }]);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
  });

  it("stops backing away from a townsman who has stood beside the character without a blow, until he lands one", () => {
    const w = world({ map: TOWN, player: { ...mage, cls: "Warrior", hp: 20, maxHp: 20, maxSp: 0 }, monsters: [maggot(5, ["UNIQUE"])] });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).toContain("retreat");
    w.setMonsters([maggot(4, ["UNIQUE"])]);
    for (let i = 0; i < 3; i += 1) {
      w.advance(10);
      p.ask(w.view);
    }
    w.setMonsters([maggot(5, ["UNIQUE"])]);
    w.advance(10);
    expect(offered(p.ask(w.view))).not.toContain("retreat");
    w.setMonsters([maggot(4, ["UNIQUE"])]);
    w.advance(10);
    w.setPlayer({ hp: 18 });
    p.ask(w.view);
    w.setMonsters([maggot(5, ["UNIQUE"])]);
    w.advance(10);
    expect(offered(p.ask(w.view))).toContain("retreat");
  });

  it("never calls a creature harmless once its recall shows a damaging blow or spell", () => {
    const bite = world({ map: TOWN, player: mage, monsters: [maggot(9)], monsterRecall: () => "He can bite to hurt (1d3)." });
    expect(harmlessKind(bite.view.monsters()[0]!, bite.view)).toBe(false);
    const caster = world({ map: TOWN, player: mage, monsters: [{ ...maggot(9), spellFlags: ["BLIND"] }], monsterRecall: () => "He may cast spells which blind." });
    /* Flags the character has not seen used are not evidence either way. */
    const unseen = world({ map: TOWN, player: mage, monsters: [{ ...maggot(9), spellFlags: ["BLIND"] }] });
    expect(harmlessKind(unseen.view.monsters()[0]!, unseen.view)).toBe(true);
    expect(harmlessKind(caster.view.monsters()[0]!, caster.view)).toBe(false);
    const deep = world({ map: TOWN, player: { ...mage, depth: 1 }, monsters: [maggot(9)] });
    expect(harmlessKind(deep.view.monsters()[0]!, deep.view)).toBe(false);
    expect(harmlessKind(deep.view.monsters()[0]!, world({ map: TOWN, player: mage, monsters: [maggot(9)] }).view)).toBe(true);
  });
});

describe("a wait the persona weighs", () => {
  function seeded(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* A recall already read, nothing awake, and explore beside it: the routine wait competes. */
  function pendingRecall(persona: ReturnType<typeof defaultPersona>, rng: () => number) {
    const w = suppliedWorld({ map: ["#########", "#..@...,#", "#########"], player: { depth: 2, maxDepth: 2, recall: 12 } as never });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: true, persona, rng, strategy: () => ({ aims: [], tripAllowed: () => false, pursuits: pursuitsFor(persona, 2) }) });
    return { w, p };
  }

  it("draws a competing routine wait in code, with no wait fact or slider facts in the question", () => {
    const persona = archetype("scholar");
    const { w, p } = pendingRecall(persona, () => 1);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("wait");
    expect(q.context.offers.some((o) => o.goal !== "wait" && o.routine !== true)).toBe(true);
    expect(q.request.state["wait"]).toBeUndefined();
    expect((q.request.state["persona"] as Record<string, unknown> | undefined)?.["patience"]).toBeUndefined();
    const own = reflexed(p.rules!(w.view, "own rules"));
    expect(own.reflex).toBe("routine upkeep");
    expect(own.answers["goal"]).toMatchObject({ choice: "wait" });
  });

  it("lets a patient persona wait more often than a restless one with a seeded rng", () => {
    const waits = (persona: ReturnType<typeof defaultPersona>, seed: number) => {
      const { w, p } = pendingRecall(persona, seeded(seed));
      let n = 0;
      for (let i = 0; i < 300; i += 1) {
        w.advance(1);
        const q = p.ask(w.view);
        const goal = "reflex" in q ? q.answers["goal"] : undefined;
        if ("reflex" in q && q.reflex === "routine upkeep" && goal?.type === "choice" && goal.choice === "wait") n += 1;
      }
      return n;
    };
    const patient = { ...defaultPersona(), sliders: { ...defaultPersona().sliders, patience: 90 } };
    const restless = { ...defaultPersona(), sliders: { ...defaultPersona().sliders, patience: 10 } };
    expect(waits(patient, 7)).toBeGreaterThan(waits(restless, 7));
  }, 10000);

  it("keeps the competing wait as routine upkeep when there is no persona to draw from", () => {
    const { w, p } = pendingRecall(null as never, () => 1);
    const q = p.ask(w.view);
    expect(reflexed(q).reflex).toBe("routine upkeep");
    expect(reflexed(q).answers["goal"]).toMatchObject({ choice: "wait" });
  });

  it("keeps the routine wait when nothing else is on offer", () => {
    const w = world({ map: ["#####", "#.@.#", "#####"], player: { depth: 1, recall: 12 } as never });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: true });
    const q = p.ask(w.view);
    expect(reflexed(q).answers["goal"]).toMatchObject({ choice: "wait" });
  });
});

describe("the leave_level label", () => {
  it("names the up stairs when the journey reroutes the walk away from nearer down stairs", () => {
    const w = world({ map: ["##########", "#<....@.>#", "##########"], player: { level: 1, maxLevel: 1, depth: 2, maxDepth: 2, hp: 10, maxHp: 10 } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("leave_level");
    const choice = p.choose(pick("leave_level"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.label).toBe("take the stairs up");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  });
});

describe("defensible positions", () => {
  /* A room with a one-square dead end two steps from the character: walls above,
   * below and right, open to the room on the left. */
  const SUMMON_ROOM = [
    "##########",
    "#..#.#...#",
    "#..@......#",
    "#........#",
    "##########",
  ];
  const summoner = { grid: { x: 7, y: 2 }, race: "novice summoner", level: 2, spellFlags: ["S_MONSTER"] };
  const summons = () => "It may cast spells which summon a monster.";
  /* An open room whose corners sit five steps out, past the few-step reach. */
  const OPEN_ROOM = [
    "#############",
    "#...........#",
    "#...........#",
    "#...........#",
    "#...........#",
    "#...........#",
    "#.....@.....#",
    "#...........#",
    "#...........#",
    "#...........#",
    "#...........#",
    "#...........#",
    "#############",
  ];
  /* A corridor whose only choke point is a dead end, with a dangerous
   * never-moving creature beside the one route to it. */
  const AMBUSH_CORRIDOR = [
    "######.######",
    "######.######",
    "#####...#####",
    "######.######",
    "#.....@.....#",
    "#...........#",
    "#...........#",
    "#############",
  ];
  const STEP: Readonly<Record<number, readonly [number, number]>> = { 1: [-1, 1], 2: [0, 1], 3: [1, 1], 4: [-1, 0], 6: [1, 0], 7: [-1, -1], 8: [0, -1], 9: [1, -1] };

  it("offers a defensible square against a summoner and the plan reaches the corridor", () => {
    const w = world({ map: SUMMON_ROOM, monsters: [summoner], monsterRecall: summons });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("take_position");
    const choice = p.choose(pick("take_position"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a position plan");
    let command = choice.plan.step(w.view, w.act);
    let guard = 0;
    let holds = 0;
    while (command !== null && guard < 20) {
      if (command.code === "hold") holds += 1;
      if (command.code === "walk") {
        const delta = STEP[(command as { readonly dir?: number }).dir ?? 0];
        if (delta !== undefined) w.moveTo({ x: w.view.player().grid.x + delta[0], y: w.view.player().grid.y + delta[1] });
      }
      guard += 1;
      command = choice.plan.step(w.view, w.act);
    }
    expect(w.at()).toEqual({ x: 4, y: 1 });
    expect(holds).toBe(1);
  });

  it("offers no position in an open room with nowhere better to stand", () => {
    const w = world({ map: OPEN_ROOM, monsters: [{ ...summoner, grid: { x: 2, y: 2 } }] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("take_position");
  });

  it("offers no move to a character already standing in a choke point", () => {
    const w = world({ map: SUMMON_ROOM, monsters: [summoner], monsterRecall: summons });
    w.moveTo({ x: 4, y: 1 });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("take_position");
  });

  it("refuses a position whose route passes next to a dangerous creature", () => {
    const dangerous = { grid: { x: 5, y: 2 }, race: "cave troll", level: 5, raceFlags: ["NEVER_MOVE"] };
    const w = world({
      map: AMBUSH_CORRIDOR,
      player: { hp: 200, maxHp: 200 },
      monsters: [{ ...summoner, grid: { x: 2, y: 4 } }, dangerous],
      monsterRecall: () => "It can bite to hurt (4d6, 50%).",
    });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("take_position");
  });

  it("weighs the position lower for a bold persona than a cautious one with a seeded rng", () => {
    const seeded = (seed: number): (() => number) => {
      let s = seed >>> 0;
      return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };
    const weight = (sliders: Partial<ReturnType<typeof defaultPersona>["sliders"]>): number => {
      const persona = defaultPersona("Weigher");
      persona.sliders = { ...persona.sliders, ...sliders, strength: 35, volatility: 0 };
      const w = world({ map: SUMMON_ROOM, player: { hp: 200, maxHp: 200 }, monsters: [summoner], monsterRecall: summons });
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona, rng: seeded(7), reflex: false });
      const q = asked(p.ask(w.view));
      const answers: Readonly<Record<string, Answer>> = {
        goal: { type: "choice", choice: "fight", confidence: 0.6, probabilities: { fight: 0.6, take_position: 0.4 } },
      };
      p.choose(answers, q.context, w.view);
      return q.context.trace?.blended["take_position"] ?? 0;
    };
    const cautious = weight({ selfpreservation: 100, patience: 100, boldness: 0, impulsiveness: 0 });
    const bold = weight({ selfpreservation: 0, patience: 0, boldness: 100, impulsiveness: 100 });
    expect(cautious).toBeGreaterThan(bold);
  });

  it("ends on the spot and does not offer another move from there", () => {
    const w = world({ map: SUMMON_ROOM, monsters: [summoner], monsterRecall: summons });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("take_position"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a position plan");
    let command = choice.plan.step(w.view, w.act);
    let guard = 0;
    let holds = 0;
    while (command !== null && guard < 20) {
      if (command.code === "hold") holds += 1;
      if (command.code === "walk") {
        const delta = STEP[(command as { readonly dir?: number }).dir ?? 0];
        if (delta !== undefined) w.moveTo({ x: w.view.player().grid.x + delta[0], y: w.view.player().grid.y + delta[1] });
      }
      guard += 1;
      command = choice.plan.step(w.view, w.act);
    }
    expect(command).toBeNull();
    expect(w.at()).toEqual({ x: 4, y: 1 });
    expect(holds).toBe(1);
    expect(offered(planner(w).p.ask(w.view))).not.toContain("take_position");
  });

  it("drops the offer once the character stands in the choke, even with an ally beside it", () => {
    const w = world({ map: SUMMON_ROOM, monsters: [summoner], monsterRecall: summons });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const choice = p.choose(pick("take_position"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a position plan");
    let command = choice.plan.step(w.view, w.act);
    let guard = 0;
    while (command !== null && guard < 20) {
      if (command.code === "walk") {
        const delta = STEP[(command as { readonly dir?: number }).dir ?? 0];
        if (delta !== undefined) w.moveTo({ x: w.view.player().grid.x + delta[0], y: w.view.player().grid.y + delta[1] });
      }
      guard += 1;
      command = choice.plan.step(w.view, w.act);
    }
    /* An ally now stands beside the choke; the character is already in it, so no move is offered. */
    w.setMonsters([summoner, { ...summoner, grid: { x: 7, y: 3 } }]);
    expect(offered(planner(w).p.ask(w.view))).not.toContain("take_position");
  });

  it("walks the checked route when the short route is the dangerous one", () => {
    /* Two three-step routes reach the choke point at (3,4): the one through
     * (3,6) runs beside a dangerous creature, the one through (4,6) is clear.
     * The check prices the clear route, so the plan must walk that one. */
    const TWO_ROUTES = [
      "########",
      "####...#",
      "####...#",
      "##.#...#",
      "###....#",
      "#......#",
      "#......#",
      "#...@..#",
    ];
    const dangerous = { grid: { x: 2, y: 6 }, race: "cave troll", level: 5, raceFlags: ["NEVER_MOVE"] };
    const w = world({
      map: TWO_ROUTES,
      player: { hp: 200, maxHp: 200 },
      monsters: [{ ...summoner, grid: { x: 6, y: 1 } }, dangerous],
      monsterRecall: () => "It can bite to hurt (4d6, 50%).",
    });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("take_position");
    const choice = p.choose(pick("take_position"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a position plan");
    const visited: { x: number; y: number }[] = [];
    let command = choice.plan.step(w.view, w.act);
    let guard = 0;
    let holds = 0;
    while (command !== null && guard < 20) {
      if (command.code === "hold") holds += 1;
      if (command.code === "walk") {
        const delta = STEP[(command as { readonly dir?: number }).dir ?? 0];
        if (delta !== undefined) {
          const to = { x: w.view.player().grid.x + delta[0], y: w.view.player().grid.y + delta[1] };
          w.moveTo(to);
          visited.push(to);
        }
      }
      guard += 1;
      command = choice.plan.step(w.view, w.act);
    }
    expect(w.at()).toEqual({ x: 3, y: 4 });
    /* Three steps fill the plan's three actions, so the wait at the spot is left to the next decision. */
    expect(guard).toBe(3);
    expect(holds).toBe(0);
    for (const cell of visited) expect(Math.max(Math.abs(cell.x - 2), Math.abs(cell.y - 6))).toBeGreaterThan(1);
  });
});

describe("take_position offer and the rules-only choice", () => {
  /* A room with a one-square dead end two steps from the character: walls above,
   * below and right, open to the room on the left. */
  const GROUP_ROOM = [
    "##########",
    "#..#.#...#",
    "#..@.....#",
    "#........#",
    "##########",
  ];
  const group = [
    { grid: { x: 7, y: 2 }, race: "cave orc", level: 10 },
    { grid: { x: 8, y: 2 }, race: "cave orc", level: 10 },
  ];

  it("offers the take_position move against a group in the open with a choke one step away", () => {
    const w = world({ map: GROUP_ROOM, player: { level: 1 }, monsters: group });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).toContain("take_position");
  });

  it.each(["confused", "afraid", "blind"] as const)("offers no position while %s", (status) => {
    const w = world({ map: GROUP_ROOM, player: { level: 1, status: { [status]: 5 } } as never, monsters: group });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).not.toContain("take_position");
  });

  it("offers no position to a character already standing in the choke point", () => {
    const w = world({ map: GROUP_ROOM, player: { level: 1 }, monsters: group });
    w.moveTo({ x: 4, y: 1 });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).not.toContain("take_position");
  });

  it("walks a rules-only character to the choke point rather than fighting in the open", () => {
    const w = world({ map: GROUP_ROOM, player: { level: 1, hp: 30, maxHp: 30 }, monsters: group });
    const { p } = planner(w);
    const q = reflexed(p.rules!(w.view, "own rules"));
    expect(q.answers["goal"]).toMatchObject({ choice: "take_position" });
    expect(q.plan.step(w.view, w.act)).toMatchObject({ code: "walk" });
  });
});

describe("early experience and recovery", () => {
  it("does not send an 8-HP caster into melee without a ranged attack", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { cls: "Mage", level: 1, maxLevel: 1, depth: 1, hp: 8, maxHp: 8 }, monsters: [{ grid: { x: 5, y: 1 }, race: "small kobold", level: 1 }] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("fight");
  });

  it("uses Phase Door before the next ordinary blow consumes most remaining HP", () => {
    const w = world({ map: ["#####", "##@.#", "#####"], player: { cls: "Mage", level: 1, depth: 1, hp: 12, maxHp: 16 }, monsters: [{ grid: { x: 3, y: 1 }, race: "small kobold", level: 1 }], monsterRecall: () => "It can hit to hurt (1d8).", pack: ["a Scroll of Phase Door"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "phase" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("read");
  });

  it.each(["Fang, Farmer Maggot's Dog", "Grip, Farmer Maggot's Dog"])("leaves %s before a fragile level 4 character closes to melee", (race) => {
    const w = world({ map: ["########", "#<@....#", "########"], player: { cls: "Rogue", level: 4, depth: 1, hp: 25, maxHp: 25 }, monsters: [{ grid: { x: 5, y: 1 }, race, level: 2, speed: 120, raceFlags: ["UNIQUE"] }], pack: ["a Scroll of Phase Door"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(offered(q)).not.toContain("fight");
    expect(q.answers["goal"]).toMatchObject({ choice: expect.stringMatching(/^(leave_level|retreat|phase)$/) });
  });

  it.each([0, 1])("cures poison before travel even above the recovery line on depth %i", (depth) => {
    const w = suppliedWorld({ map: ["########", "#<@...>#", "########"], player: { depth, level: 3, hp: 28, maxHp: 30, status: { poisoned: 5 } } });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "heal" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("quaff");
  });

  it.each([0, 12])("waits out a short poison timer on safe ground with Recall timer %i", (recall) => {
    const w = world({ map: ["########", "#<@...>#", "########"], player: { depth: 1, hp: 25, maxHp: 30, recall, status: { poisoned: 5 } } });
    const p = planner(w, true).p;
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "wait" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "hold" });
    w.advance(10);
    w.setPlayer({ hp: 24, status: { poisoned: 4 } });
    const next = reflexed(p.ask(w.view));
    expect(next.answers["goal"]).toMatchObject({ choice: "wait" });
    expect(next.plan.step(w.view, w.act)).toEqual({ code: "hold" });
  });

  it("does not wait out poison that exceeds the health reserve", () => {
    const w = world({ map: ["########", "#<@...>#", "########"], player: { depth: 1, hp: 5, maxHp: 30, status: { poisoned: 10 } } });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("wait");
  });

  const sleeper = { id: 1, grid: { x: 5, y: 1 }, race: "giant white centipede", level: 1, hp: 2, maxHp: 2, asleep: true, knownCombat: { blows: [], averageHp: 2, health: "unhurt" as const, status: [], spellFrequency: null, innateFrequency: null } };
  const weakMage = { cls: "Mage", depth: 1, level: 1, maxLevel: 1, hp: 12, maxHp: 12 };
  const lore = () => "It can bite to hurt (1d1).";

  it("keeps pursuing an awake weak target across decisions on an explored-out DL1", () => {
    const w = suppliedWorld({ map: ["###########", "#<@......>#", "###########"], player: { cls: "Rogue", depth: 1, level: 1, maxLevel: 1, hp: 15, maxHp: 15, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ ...sleeper, grid: { x: 8, y: 1 }, asleep: false }], monsterRecall: lore });
    const p = planner(w, true).p;
    for (let x = 2; x <= 7; x += 1) {
      const q = reflexed(p.ask(w.view));
      expect(q.answers["goal"]).toMatchObject({ choice: "fight" });
      expect(offered(q)).not.toContain("leave_level");
      expect(q.plan.step(w.view, w.act)).toEqual({ code: x < 7 ? "walk" : "melee", dir: 6 });
      if (x < 7) w.moveTo({ x: x + 1, y: 1 });
      w.advance(10);
      expect(p.trigger(w.view, q.plan)).toBeNull();
    }
    w.setPlayer({ hp: 14 });
    const hurt = reflexed(p.ask(w.view));
    expect(hurt.answers["goal"]).toMatchObject({ choice: "fight" });
    expect(hurt.plan.step(w.view, w.act)).toEqual({ code: "melee", dir: 6 });
    w.setMonsters([]);
    w.advance(10);
    expect(hurt.plan.step(w.view, w.act)).toBeNull();
    expect(offered(p.ask(w.view))).not.toContain("leave_level");
  });

  it("continues approaching its chosen sleeper when the target wakes", () => {
    const w = suppliedWorld({ map: ["##########", "#<@.....>#", "##########"], player: { ...weakMage, cls: "Rogue", hp: 15, maxHp: 15 }, monsters: [{ ...sleeper, grid: { x: 6, y: 1 } }], monsterRecall: lore });
    const p = planner(w, true).p;
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "fight" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 3, y: 1 });
    w.setMonsters([{ ...sleeper, grid: { x: 6, y: 1 }, asleep: false }]);
    w.advance(10);
    expect(p.trigger(w.view, q.plan)).toBeNull();
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("keeps a reachable hunt available after a futile fight and explore cycle", () => {
    const w = suppliedWorld({ map: ["##########", "#<@.....>#", "##########"], player: { ...weakMage, cls: "Rogue", hp: 15, maxHp: 15, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ ...sleeper, grid: { x: 6, y: 1 }, asleep: false }], monsterRecall: lore });
    const memory = createDecisionMemory();
    for (let i = 0; i < stuckThresholds(null).futile; i += 1) {
      for (const goal of ["fight", "explore"] as const) {
        memory.begin(goal, w.view);
        w.advance(10);
        memory.finish(w.view);
      }
    }
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, decisionMemory: memory });
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "fight" });
    expect(offered(q)).not.toContain("leave_level");
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("abandons a committed hunt when health crosses the escape line", () => {
    const w = suppliedWorld({ map: ["##########", "#<@.....>#", "##########"], player: { ...weakMage, cls: "Rogue", hp: 15, maxHp: 15, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ ...sleeper, grid: { x: 6, y: 1 }, asleep: false }], monsterRecall: lore });
    const p = planner(w, true).p;
    expect(reflexed(p.ask(w.view)).answers["goal"]).toMatchObject({ choice: "fight" });
    w.setPlayer({ hp: 5 });
    w.advance(10);
    const q = reflexed(p.ask(w.view));
    expect(q.reflex).toBe("below the persona's recovery line");
    expect(q.answers["goal"]).not.toMatchObject({ choice: "fight" });
  });

  it("throws oil at a visible weak sleeper for a 12-HP Mage before exploring", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: weakMage, pack: ["5 Flasks of Oil"], monsters: [sleeper], monsterRecall: lore });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.reflex).toBe("safe experience in sight");
    expect(q.answers["goal"]).toMatchObject({ choice: "throw_oil" });
    expect(offered(q)).not.toContain("fight");
    expect(q.plan.step(w.view, w.act)?.code).toBe("throw");
  });

  it("chooses a weak sleeper past a closer dangerous sleeper", () => {
    const w = suppliedWorld({ map: ["########", "#.@....#", "#......#", "########"], player: weakMage, pack: ["5 Flasks of Oil"], monsters: [{ ...sleeper, id: 2, grid: { x: 3, y: 2 }, race: "orc", level: 10 }, sleeper], monsterRecall: lore });
    const q = asked(planner(w).p.ask(w.view));
    expect(q.context.offers.find((offer) => offer.goal === "throw_oil")?.criteria).toContain("giant white centipede");
  });

  it("chooses the affordable target on DL2 and binds the oil throw to it", () => {
    const w = suppliedWorld({ map: ["##########", "#<@......#", "#........#", "##########"], player: { ...weakMage, depth: 2, level: 2, maxLevel: 2 },
      pack: ["5 Flasks of Oil"], monsters: [{ id: 2, grid: { x: 5, y: 2 }, race: "orc", level: 10, hp: 120, maxHp: 120 }, sleeper], monsterRecall: lore });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "throw_oil" });
    expect(q.context.offers.find((offer) => offer.goal === "throw_oil")?.action?.target).toBe(sleeper.id);
    expect(q.plan.step(w.view, w.act)?.code).toBe("throw");
  });

  it("prices the offered sleeper attack in the shallow travel decision", () => {
    const w = world({ map: ["#########", "#<@...,.#", "#########"], player: { ...weakMage, depth: 2, level: 2, maxLevel: 2, gold: 0 },
      pack: ["3 Rations of Food", "5 Flasks of Oil"], worn: ["a Wooden Torch (5000 turns)"], monsters: [{ ...sleeper, raceFlags: ["NEVER_BLOW"] }] });
    const { p, logged } = planner(w, true);
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "throw_oil" });
    const target = vi.spyOn(w.act, "setTargetMonster");
    expect(q.plan.step(w.view, w.act)?.code).toBe("throw");
    expect(target).toHaveBeenCalledWith(sleeper.id);
    const decision = logged.filter((line) => line.includes('"event":"descent-decision"')).map((line) => JSON.parse(line)).at(-1);
    expect(decision).toMatchObject({ decision: "fight", candidates: expect.arrayContaining([["fight", expect.any(Number), null]]) });
  });

  it("lets a fragile caster approach a harmless training target without oil or mana", () => {
    const w = world({ map: ["#########", "#<@...,.#", "#########"], player: { ...weakMage, depth: 2, level: 2, maxLevel: 2, blows: 100, sp: 0, gold: 0 },
      pack: ["3 Rations of Food"], worn: ["a Dagger (1d4) (+0,+0)", "a Wooden Torch (5000 turns)"], monsters: [{ ...sleeper, raceFlags: ["NEVER_BLOW"] }] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "fight" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("scales the hunting distance with persona range", () => {
    const hunts = (boldness: number) => {
      const w = suppliedWorld({ map: ["################", "#<@...........>#", "################"], player: { ...weakMage, cls: "Warrior", blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ ...sleeper, grid: { x: 12, y: 1 } }], monsterRecall: lore });
      const persona = defaultPersona();
      persona.sliders.range = boldness;
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona });
      const q = p.ask(w.view);
      return "reflex" in q && q.reflex === "safe experience in sight";
    };
    expect(hunts(100)).toBe(true);
    expect(hunts(0)).toBe(false);
  });

  it("does not hunt an unseen creature or a dangerous sleeper", () => {
    for (const monster of [{ ...sleeper, visible: false }, { ...sleeper, level: 10 }, { ...sleeper, raceFlags: ["MULTIPLY"] }]) {
      const w = suppliedWorld({ map: CORRIDOR, player: weakMage, monsters: [monster], monsterRecall: lore });
      const q = planner(w, true).p.ask(w.view);
      expect("reflex" in q ? q.reflex : null).not.toBe("safe experience in sight");
    }
  });

  it("removes recovery from the shallow comparison when hunger makes rest unusable", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>,#", "########"],
      player: { depth: 3, level: 6, maxLevel: 6, hp: 56, maxHp: 58, gold: 0, status: { food: 1000 } } });
    const logs: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (line) => logs.push(line) });
    expect(reflexed(p.ask(w.view)).answers["goal"]).toMatchObject({ choice: "eat" });
    const travel = logs.filter((line) => line.includes('"event":"descent-decision"')).map((line) => JSON.parse(line)).at(-1);
    expect(travel.candidates).toContainEqual(["recover", expect.any(Number), "no-safe-recovery"]);
    expect(travel.candidates).toContainEqual(["descend", expect.any(Number), "eat-first"]);
  });

  it("rests below 80 percent HP, then takes a seen down staircase", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>,#", "########"], player: { ...weakMage, level: 3, maxLevel: 3, hp: 9 }, pack: ["5 Flasks of Oil"] });
    const p = planner(w, true).p;
    const q = reflexed(p.ask(w.view));
    expect(offered(q)).toContain("rest");
    expect(offered(q)).not.toContain("explore");
    expect(q.answers["goal"]).toMatchObject({ choice: "rest" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "rest" });
    w.advance(10);
    expect(reflexed(p.ask(w.view)).answers["goal"]).toMatchObject({ choice: "rest" });
    w.setPlayer({ hp: 12 });
    expect(reflexed(p.ask(w.view)).answers["goal"]).toMatchObject({ choice: "descend" });
  });

  it("escapes below the persona's health line before fighting an easy creature", () => {
    const w = world({ map: ["########", "#<@....#", "########"], player: { ...weakMage, hp: 6 }, pack: [], monsters: [{ ...sleeper, grid: { x: 3, y: 1 }, speed: 90, asleep: false }], monsterRecall: lore });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.reflex).toBe("below the persona's recovery line");
    expect(q.answers["goal"]).toMatchObject({ choice: expect.stringMatching(/^(leave_level|retreat)$/) });
  });

  it("scales the recovery line with the persona", () => {
    const recovering = (name: "coward" | "berserker") => {
      const w = world({ map: ["########", "#<@....#", "########"], player: { ...weakMage, hp: 9 }, monsters: [{ ...sleeper, grid: { x: 4, y: 1 }, speed: 90, asleep: false }], monsterRecall: lore });
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona: archetype(name) });
      const q = p.ask(w.view);
      return "reflex" in q && q.reflex === "below the persona's recovery line";
    };
    expect(recovering("coward")).toBe(true);
    expect(recovering("berserker")).toBe(false);
  });

  it("rests before refreshing a walked-out level", () => {
    const w = suppliedWorld({ map: ["########", "#<@....#", "########"], player: { ...weakMage, hp: 11 }, pack: ["5 Flasks of Oil"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(offered(q)).not.toContain("leave_level");
    expect(q.answers["goal"]).toMatchObject({ choice: "rest" });
  });

  it("uses the common shallow decision despite an obsolete readiness answer", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>.#", "########"], player: { ...weakMage, level: 3, maxLevel: 3 }, pack: ["6 Flasks of Oil"] });
    const p = refreshPlanner(w);
    const q = reflexed(p.ask(w.view));
    const digest = { ...q.context, offers: q.context.offers.filter((offer) => offer.goal === "descend") };
    const choice = p.choose({ ...pick("descend"), ready_to_descend: { type: "noul", p: 0.1 } }, digest, w.view);
    if (!("plan" in choice)) throw new Error("expected a refresh plan");
    expect(digest.fallback).toBeUndefined();
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 5, y: 1 });
    w.advance(10);
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it("keeps shallow descent executable without a separate readiness answer", () => {
    const w = suppliedWorld({ map: ["########", "#.@.>.,#", "########"], player: { ...weakMage, level: 3, maxLevel: 3 }, pack: ["6 Flasks of Oil"] });
    const p = planner(w).p;
    const q = reflexed(p.ask(w.view));
    const digest = { ...q.context, offers: q.context.offers.filter((offer) => offer.goal === "descend") };
    const choice = p.choose({ ...pick("descend"), ready_to_descend: { type: "noul", p: 0.1 } }, digest, w.view);
    if (!("plan" in choice)) throw new Error("expected an exploration plan");
    expect(digest.fallback).toBeUndefined();
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });
});

describe("the readiness answer", () => {
  const spec = { map: ["########", "#<@..>.#", "########"], player: { cls: "Warrior", depth: 10, level: 30, maxLevel: 30, hp: 100, maxHp: 100, objectFlags: ["SEE_INVIS"] }, pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)", "3 Scrolls of Phase Door", "2 Scrolls of Teleportation", "3 Potions of Cure Critical Wounds"] };
  const unstocked = () => {
    const w = suppliedWorld(spec);
    w.setPack(spec.pack);
    return w;
  };

  it("asks whether the character is ready only when the descent has soft gaps", () => {
    const w = unstocked();
    const q = asked(planner(w).p.ask(w.view));
    expect(q.request.questions["ready_to_descend"]).toMatchObject({ type: "noul" });
    expect(q.request.state["gaps"]).toBe("For dungeon level 11 (middle depths) the character still lacks: usable Word of Recall.");
    expect((q.request.questions["ready_to_descend"] as { instructions: string }).instructions).toBe("The character is on dungeon level 10 (middle depths) and could go down to level 11 (middle depths), but it lacks: usable Word of Recall. Is it ready to go down anyway?");
    const ready = suppliedWorld({ ...spec, pack: [...spec.pack, "a Scroll of Word of Recall"], player: { ...spec.player, level: 30, maxLevel: 30 } });
    const plain = asked(planner(ready).p.ask(ready.view));
    expect(plain.request.questions["ready_to_descend"]).toBeUndefined();
    expect(plain.request.state["gaps"]).toBe("The character is prepared for dungeon level 11 (middle depths).");
  });

  it("goes down only when the answer clears the persona's threshold", () => {
    for (const [p, down] of [[0.3, false], [0.7, true]] as const) {
      const w = unstocked();
      const planned = planner(w);
      const q = asked(planned.p.ask(w.view));
      planned.p.choose({ ...pick("descend"), ready_to_descend: { type: "noul", p } }, q.context, w.view);
      expect(q.context.readiness).toEqual({ p, threshold: readinessThreshold(null, spec.player.depth) });
      expect(planned.logged.some((line) => line.startsWith("goal: not ready to go down"))).toBe(!down);
    }
  });

  it("holds a cautious persona back where a driven one goes", () => {
    expect(readinessThreshold(archetype("coward"))).toBeGreaterThan(readinessThreshold(null));
    expect(readinessThreshold(archetype("berserker"))).toBeLessThan(readinessThreshold(null));
    const answers = (p: number) => ({ ...pick("descend"), in_character: { type: "choice" as const, choice: "descend", confidence: 0.9, probabilities: { descend: 0.9 } }, ready_to_descend: { type: "noul" as const, p } });
    const picks = (name: "coward" | "berserker") => {
      const w = unstocked();
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, rng: () => 0.5, persona: archetype(name) });
      const q = asked(p.ask(w.view));
      p.choose(answers(0.6), q.context, w.view);
      return q.context.trace?.pick;
    };
    expect(picks("berserker")).toBe("descend");
    expect(picks("coward")).not.toBe("descend");
  });

  it("never descends past a gap without an answer, by reflex or by its own rules", () => {
    const w = unstocked();
    const planned = planner(w, true);
    const q = asked(planned.p.ask(w.view));
    const choice = planned.p.choose({}, q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(q.context.readiness?.p).toBeNull();
    expect(w.issued.some((command) => command.code === "descend")).toBe(false);
  });
});

describe("tactical safety", () => {
  const ROOM = ["##########", "#........#", "#..@.....#", "#........#", "#........#", "##########"];
  const eyeLore = "It does not deign to chase intruders. It can gaze to paralyze.";
  const dogLore = "It can bite to hurt (1d3).";
  const eye = { grid: { x: 4, y: 2 }, race: "floating eye", raceIndex: 1, level: 1, hp: 11, maxHp: 11 };
  const dogs = [{ x: 7, y: 4 }, { x: 8, y: 4 }, { x: 8, y: 3 }].map((grid) => ({ grid, race: "wild dog", raceIndex: 2, level: 1, hp: 5, maxHp: 5 }));
  const lore = (index: number) => index === 1 ? eyeLore : dogLore;
  const criteria = (q: Question<GoalDigest>, goal: string) => q.context.offers.find((offer) => offer.goal === goal)?.criteria ?? "";

  it("steps away from the floating eye before approaching a wild dog", () => {
    const w = world({ map: ROOM, player: { depth: 1, level: 5, hp: 40, maxHp: 40 }, monsters: [eye, ...dogs], monsterRecall: lore });
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).not.toContain("fight");
    expect(offered(q)).toContain("step_aside");
  });

  it("never offers melee against a floating eye, and offers oil instead", () => {
    const w = world({ map: ROOM, player: { depth: 1, level: 5, hp: 40, maxHp: 40 }, monsters: [eye], monsterRecall: lore, pack: ["5 Flasks of Oil"] });
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).not.toContain("fight");
    expect(offered(q)).toContain("throw_oil");
    expect(criteria(q, "throw_oil")).toMatch(/for about [\d.]+ damage \([\w ]+\) when it lands/);
  });

  it("takes the staircase it stands on when a floating eye seals the only way out and the level is too deep for it", () => {
    const w = world({ map: ["###", "#>#", "#.#", "#.#", "###"], player: { depth: 1, level: 1, hp: 17, maxHp: 17 },
      monsters: [{ ...eye, grid: { x: 1, y: 2 } }], monsterRecall: lore });
    w.moveTo({ x: 1, y: 1 });
    const { p } = planner(w);
    const rounds: string[][] = [];
    /* The world does not change level after a descent, so the same-turn limit ends the walk-through after six asks. */
    for (let round = 0; round < 6; round += 1) {
      const q = asked(p.ask(w.view));
      rounds.push(offered(q));
      const choice = p.choose(pick(offered(q)[0]!), q.context, w.view);
      if (!("plan" in choice)) throw new Error("expected a plan");
      expect(choice.plan.step(w.view, w.act)).toEqual({ code: "descend" });
    }
    expect(rounds.flat()).not.toContain("swing_unseen");
    expect(rounds.flat()).toContain("leave_level");
  });

  it("says a creature never moves and that stepping away from it is safe", () => {
    const w = world({ map: ROOM, player: { depth: 1, level: 1, hp: 12, maxHp: 12 }, monsters: [eye], monsterRecall: lore });
    const q = asked(planner(w).p.ask(w.view));
    expect(String(q.request.state["creatures"])).toContain("never moves");
    expect(criteria(q, "step_aside")).toContain("Step out of reach");
  });

  it("stops an errand that loses turns beside a creature, and does not offer melee against it after", () => {
    const lurker = { grid: { x: 4, y: 2 }, race: "cave lurker", raceIndex: 3, level: 1, hp: 5, maxHp: 5 };
    const w = world({ map: ROOM, player: { depth: 1, level: 5, hp: 40, maxHp: 40 }, monsters: [lurker] });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).toContain("fight");
    const choice = p.choose(pick("fight"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ dir: 6 });
    w.advance(60);
    expect(p.trigger(w.view, choice.plan)).toMatch(/lost about \d+ turns \([\w ]+\) beside the cave lurker/);
    expect(offered(p.ask(w.view))).not.toContain("fight");
  });

  it("counts turns lost after studying a spell, which takes one action", () => {
    const w = suppliedWorld({ map: CORRIDOR, pack: ["a Book of Magic Spells [Magic for Beginners]"], spells: [{ name: "Magic Missile", sidx: 0, learned: false }] });
    const { p } = planner(w);
    const choice = p.choose(pick("study"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "study" });
    w.advance(60);
    expect(p.trigger(w.view, choice.plan)).toMatch(/lost about \d+ turns \([\w ]+\) without acting/);
  });

  it("stops an errand once a creature already in view can kill the character before its next action", () => {
    const brute = { grid: { x: 10, y: 3 }, race: "cave orc", raceIndex: 4, level: 7, hp: 30, maxHp: 30, asleep: true };
    const w = suppliedWorld({ map: ["############", "#,@........#", "#..........#", "#..........#", "############"], player: { depth: 2, level: 3, hp: 30, maxHp: 30 }, monsters: [brute], monsterRecall: () => "It can hit to hurt (6d8)." });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).toContain("explore");
    const choice = p.choose(pick("explore"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setMonsters([{ ...brute, asleep: false, grid: { x: 3, y: 1 } }]);
    expect(p.trigger(w.view, choice.plan)).toMatch(/can now kill the character/);
  });

  it("gives a poisoned character with no cure real ways out", () => {
    const w = world({ map: ["#########", "#.@....<#", "#########"], player: { depth: 2, hp: 8, maxHp: 30, status: { poisoned: 10 } },
      pack: ["a Light Blue Potion", "a Scroll titled \"abra ka\""] });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).toContain("quaff_unknown");
    expect(goals).not.toContain("read_unknown");
    expect(goals).not.toContain("leave_level");
  });

  it("lights a carried torch before it studies", () => {
    const spells = [{ name: "Magic Missile", sidx: 0, learned: false }];
    const lit = world({ map: CORRIDOR, pack: ["a Magic for Beginners"], worn: ["a Wooden Torch (5000 turns)"], spells });
    expect(offered(planner(lit).p.ask(lit.view))).toContain("study");
    const dark = world({ map: CORRIDOR, pack: ["a Magic for Beginners", "a Wooden Torch (5000 turns)"], spells });
    const goals = offered(planner(dark).p.ask(dark.view));
    expect(goals).toContain("wear");
    expect(goals).not.toContain("study");
  });

  it("holds a poisoned character when nothing carried cures it", () => {
    const w = world({ map: ["#########", "#.@....<#", "#########"], player: { depth: 2, hp: 8, maxHp: 30, status: { poisoned: 10 } } });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("endure");
    const choice = p.choose(pick("endure"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "hold" });
  });

  it("does not descend below the survival floor while poison is lethal", () => {
    const w = world({ map: ["#########", "#.@....>#", "#########"], player: { depth: 2, hp: 1, maxHp: 30, status: { poisoned: 10 } },
      pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).not.toContain("descend");
    const choice = p.choose(pick("endure"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(p.trigger(w.view, choice.plan)).toBeNull();
    expect(choice.plan.step(w.view, w.act)?.code).toBe("hold");
  });

  it("holds rather than swinging at nothing when poison is the only harm", () => {
    const w = world({ map: ["#####", "#.@.#", "#####"], player: { depth: 2, hp: 1, maxHp: 30, status: { poisoned: 10 } } });
    const goals = offered(planner(w).p.ask(w.view));
    expect(goals).not.toContain("swing_unseen");
    expect(goals).toContain("endure");
  });

  it("gives every number in the state a word for its size", () => {
    const w = world({ map: ROOM, player: { depth: 2, cls: "Mage", hp: 20, maxHp: 20, sp: 6, maxSp: 8 }, monsters: [{ grid: { x: 4, y: 2 }, race: "kobold", raceIndex: 7, level: 2 }], monsterRecall: () => "It can hit to hurt (1d8)." });
    const state = asked(planner(w).p.ask(w.view)).request.state;
    expect(state["mana"]).toBe("over half: 6 of 8");
    expect(String(state["incoming"])).toMatch(/^Up to 7 HP damage in one action \(a quarter to half of current HP\)/);
  });

  it("stops offering to explore a town it has walked end to end", () => {
    const town = ["#######", "#.@...#", "#######"];
    const w = world({ map: town, player: { depth: 0, level: 1 } });
    const { p } = planner(w);
    expect(offered(p.ask(w.view))).toContain("explore");
    for (const x of [1, 3, 4, 5]) {
      w.moveTo({ x, y: 1 });
      p.ask(w.view);
    }
    expect(reflexed(p.ask(w.view)).plan.step(w.view, w.act)).not.toBeNull();
  });

  it("withholds a walk to the stairs that a creature in view can end in one round", () => {
    const merc = { grid: { x: 4, y: 1 }, race: "mean-looking mercenary", raceIndex: 5, level: 1, hp: 15, maxHp: 15 };
    const w = world({ map: ["##########", "#.@.....>#", "##########"], player: { depth: 0, level: 1, cls: "Mage", hp: 10, maxHp: 10 }, monsters: [merc], monsterRecall: () => "It can hit to hurt (1d10)." });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("descend");
  });

  it("passes over a fallback that lost hit points on each of its last two tries", () => {
    const none: Readonly<Record<string, Answer>> = { goal: { type: "choice", choice: "none_of_these", confidence: 0.8, probabilities: { none_of_these: 0.8 } } };
    const w = world({ map: CORRIDOR, player: { level: 2, hp: 3, maxHp: 25 }, monsters: [{ grid: { x: 3, y: 1 }, race: "cutpurse", raceIndex: 6, level: 2 }], pack: ["3 Potions of Cure Light Wounds", "a Scroll of Phase Door"] });
    const { p } = planner(w);
    const first = asked(p.ask(w.view));
    const taken = p.choose(none, first.context, w.view);
    if (!("plan" in taken)) throw new Error("expected a plan");
    const goal = first.context.fallback;
    expect(goal).toBeDefined();
    w.setPlayer({ hp: 2 });
    const second = asked(p.ask(w.view));
    p.choose(none, second.context, w.view);
    expect(second.context.fallback).toBe(goal);
    w.setPlayer({ hp: 1 });
    const third = asked(p.ask(w.view));
    p.choose(none, third.context, w.view);
    expect(third.context.fallback).toBeDefined();
    expect(third.context.fallback).not.toBe(goal);
  });
});


describe("tactical pack scenarios", () => {
  const SUPPLIES = ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "5 Flasks of Oil", "5 Rations of Food"];
  const choice = (probabilities: Record<string, number>, confidence = 0.8): Answer => {
    const top = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]![0];
    return { type: "choice", choice: top, confidence, probabilities };
  };
  const escapeAt = (p: number): Answer => ({ type: "noul", p });
  /** Answers one question and returns the plan Squire took and the pack as it was logged. */
  function answer(w: ReturnType<typeof world>, goal: Answer, escape: number) {
    const logged: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (m) => logged.push(m), reflex: false });
    const q = asked(p.ask(w.view));
    const made = p.choose({ goal, escape: escapeAt(escape) }, q.context, w.view);
    if (!("plan" in made)) throw new Error("expected a plan");
    return { goal: (made.plan as { goal?: string }).goal, pack: q.context.pack, logged, plan: made.plan, offers: q.context.offers };
  }

  const duel = () => suppliedWorld({ map: CORRIDOR, player: { depth: 3, level: 8, hp: 40, maxHp: 60, blows: 200, toDam: 3 }, worn: ["a Dagger (1d4) (+0,+0)"], pack: SUPPLIES,
    monsters: [{ grid: { x: 3, y: 1 }, race: "cave orc", raceIndex: 4, level: 7, hp: 11, maxHp: 11 }], monsterRecall: () => "It can hit to hurt (1d8)." });

  it("corridor duel: prunes the oil the free blow beats, asks the gate beside the choice, and lets a low answer fight on", () => {
    const w = duel();
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toEqual(["fight", "heal", "phase", "retreat"]);
    expect(q.context.pack).toEqual({ pruned: [{ goal: "throw_oil", by: "fight" }], gate: { low: 0.55, high: 0.78 } });
    expect(Object.keys(q.request.questions)).toEqual(["goal", "escape"]);
    expect(q.request.questions["escape"]).toMatchObject({ type: "noul", instructions: expect.stringMatching(/^The character has \d+ of \d+ hit points \([a-z ]+\) and could take up to \d+ damage \(.+\) before its next action\. Should the character break off what it is doing now and use an escape or a heal before anything else\?$/) });
    const low = answer(duel(), choice({ fight: 0.7, phase: 0.2, heal: 0.1 }), 0.2);
    expect(low.goal).toBe("fight");
    expect(low.pack?.gate).toMatchObject({ p: 0.2, band: "stay" });
  });

  it("corridor duel: a middle answer shrinks the choice to safe moves without picking one, and a high answer leaves only the escapes and heals", () => {
    const middle = answer(duel(), choice({ fight: 0.5, heal: 0.3, phase: 0.2 }), 0.65);
    expect(middle.pack?.gate).toMatchObject({ band: "consider", allowed: ["heal", "phase", "retreat"] });
    expect(middle.goal).toBe("heal");
    expect(answer(duel(), choice({ fight: 0.5, heal: 0.2, phase: 0.3 }), 0.65).goal).toBe("phase");
    const high = answer(duel(), choice({ fight: 0.5, heal: 0.4, phase: 0.1 }), 0.9);
    expect(high.pack?.gate).toMatchObject({ band: "get_out", allowed: ["heal", "phase", "retreat"] });
    expect(high.goal).toBe("heal");
    expect(high.logged.some((line) => /escape gate 0\.90 against 0\.55 and 0\.78 \(get_out\)/.test(line))).toBe(true);
  });

  const caster = () => suppliedWorld({ map: ["##########", "#........#", "#.@..#...#", "#........#", "##########"], player: { depth: 5, level: 8, hp: 20, maxHp: 50 },
    pack: ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "a Scroll of Teleportation"],
    monsters: [{ grid: { x: 7, y: 1 }, race: "dark elven mage", raceIndex: 8, level: 10, hp: 20, maxHp: 20, speed: 120 }],
    monsterRecall: () => "It may cast spells which produce blindness, confusion or magic missiles (2d4)." });

  it("fast caster with one pillar between: keeps both teleports, since the long one costs the last scroll, and gates them", () => {
    const w = caster();
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toEqual(["fight", "phase", "teleport"]);
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    expect(q.context.offers.find((o) => o.goal === "teleport")).toMatchObject({ costNote: "the last one carried" });
    const out = answer(caster(), choice({ fight: 0.9, phase: 0.05, teleport: 0.05 }), 0.85);
    expect(out.pack?.gate).toMatchObject({ band: "get_out", allowed: ["phase", "teleport"] });
    expect(["phase", "teleport"]).toContain(out.goal);
  });

  it("summoner: offers the defensible square and the escape, and the middle band keeps both", () => {
    const w = suppliedWorld({ map: ["##########", "#..#.#...#", "#..@.....#", "#........#", "##########"], player: { depth: 3, level: 6, hp: 30, maxHp: 40 },
      monsters: [{ grid: { x: 7, y: 2 }, race: "novice summoner", level: 2, spellFlags: ["S_MONSTER"] }], monsterRecall: () => "It may cast spells which summon a monster." });
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toEqual(["fight", "phase", "take_position"]);
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    const middle = answer(w, choice({ fight: 0.6, take_position: 0.3, phase: 0.1 }), 0.6);
    expect(middle.pack?.gate?.allowed).toEqual(["phase", "take_position"]);
    expect(["phase", "take_position"]).toContain(middle.goal);
  });

  it("hound pack: with melee hopeless, the gate is still asked and a high answer takes the escape", () => {
    const hounds = [{ x: 4, y: 1 }, { x: 4, y: 2 }, { x: 4, y: 3 }, { x: 5, y: 2 }].map((grid) => ({ grid, race: "Zephyr hound", raceIndex: 9, level: 8, hp: 15, maxHp: 15, speed: 110 }));
    const w = suppliedWorld({ map: ["##########", "#........#", "#..@.....#", "#........#", "##########"], player: { depth: 8, level: 10, hp: 50, maxHp: 70 }, monsters: hounds, monsterRecall: () => "It can bite to hurt (1d8). It may breathe frost." });
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toEqual(["fight", "phase"]);
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    expect(answer(w, choice({ fight: 0.8, phase: 0.2 }), 0.8).goal).toBe("phase");
  });

  it("poisoned with no cure: the gambles remain available and stairs stay forbidden", () => {
    const w = world({ map: ["#########", "#.@....<#", "#########"], player: { depth: 2, hp: 8, maxHp: 30, status: { poisoned: 10 } }, pack: ["a Light Blue Potion", "a Scroll titled \"abra ka\""] });
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toEqual(["quaff_unknown", "endure"]);
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    const middle = answer(w, choice({ quaff_unknown: 0.6, leave_level: 0.4 }), 0.6);
    expect(middle.pack?.gate?.allowed).toEqual(["quaff_unknown"]);
    expect(middle.goal).toBe("quaff_unknown");
    expect(answer(w, choice({ quaff_unknown: 0.6, leave_level: 0.4 }), 0.9).goal).not.toBe("leave_level");
  });

  it("unknown monster: says nothing the character has not learned about it, and gates the escapes like any other fight", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { depth: 4, level: 6, hp: 35, maxHp: 40 }, monsters: [{ grid: { x: 4, y: 1 }, race: "strange creature", raceIndex: 11, level: 9, hp: 30, maxHp: 30 }] });
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toEqual(["fight", "heal", "phase", "retreat"]);
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    expect(String(q.request.state["creatures"])).not.toMatch(/\bcan\b|\bmay\b/);
    const middle = answer(w, choice({ fight: 0.9, explore: 0.1 }), 0.7);
    expect(middle.pack?.gate?.allowed).toEqual(["heal", "phase", "retreat"]);
    expect(["heal", "phase", "retreat"]).toContain(middle.goal);
  });

  it("breeder level: offers the way out beside the fight, and the gate turns a fight answer into leaving", () => {
    const ROOM = ["##########", "#<@......#", "#........#", "#........#", "##########"];
    const worms = Array.from({ length: 5 }, (_, i) => ({ grid: { x: 3 + i, y: 3 }, race: "green worm mass", level: 1, raceFlags: ["MULTIPLY"] }));
    const w = suppliedWorld({ map: ROOM, player: { depth: 2, level: 4, hp: 25, maxHp: 30 }, monsters: worms });
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toContain("leave_level");
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    expect(answer(w, choice({ fight: 0.8, leave_level: 0.2 }), 0.85).goal).toBe("leave_level");
  });

  const HALL = ["##########", "#.@......#", "#.######.#", "##########"];
  const hit = () => "It can hit to hurt (1d8).";
  const ORC_NEXT = { grid: { x: 3, y: 1 }, race: "cave orc", raceIndex: 4, level: 7, hp: 11, maxHp: 11 };
  const mage = (fail: number, status: Record<string, number> = {}, pack: readonly string[] = [], orc = ORC_NEXT) => suppliedWorld({ map: HALL, player: { cls: "Mage", depth: 3, level: 8, hp: 25, maxHp: 60, sp: 10, maxSp: 10, status }, spells: [{ name: "Phase Door", sidx: 2, mana: 2, fail }], pack, monsters: [orc], monsterRecall: hit });
  const byGoal = (offers: readonly { readonly goal: string }[], goal: string) => offers.find((o) => o.goal === goal) as { readonly risk: number; readonly survival?: number; readonly cost?: number; readonly criteria: string } | undefined;

  it("escape spell with a real fail chance against a sure scroll: both stay on offer, the spell's fail chance in its risk; a spell that never fails prunes the dearer scroll", () => {
    const q = asked(planner(mage(35)).p.ask(mage(35).view));
    expect(offered(q)).toEqual(["fight", "heal", "phase", "cast_escape", "retreat"]);
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    const spell = byGoal(q.context.offers, "cast_escape")!;
    const scroll = byGoal(q.context.offers, "phase")!;
    expect(spell.criteria).toContain("35% chance to fail");
    expect(spell.risk).toBeGreaterThan(scroll.risk);
    expect(spell.survival!).toBeLessThan(scroll.survival!);
    expect(spell.cost!).toBeLessThan(scroll.cost!);
    const sure = asked(planner(mage(0)).p.ask(mage(0).view));
    expect(offered(sure)).toEqual(["fight", "heal", "cast_escape", "retreat"]);
    expect(sure.context.pack?.pruned).toEqual([{ goal: "phase", by: "cast_escape" }]);
    const low = answer(mage(35), choice({ fight: 0.6, cast_escape: 0.3, phase: 0.1 }), 0.2);
    expect(low.pack?.gate).toMatchObject({ band: "stay" });
    expect(low.goal).toBe("fight");
    const high = answer(mage(35), choice({ fight: 0.6, phase: 0.25, cast_escape: 0.15 }), 0.9);
    expect(high.pack?.gate).toMatchObject({ band: "get_out", allowed: ["heal", "phase", "cast_escape", "retreat"] });
    expect(high.goal).toBe("phase");
    const w = mage(35);
    expect(answer(w, choice({ fight: 0.6, cast_escape: 0.25, phase: 0.15 }), 0.9).plan.step(w.view, w.act)).toEqual({ code: "cast", args: { spell: 2 } });
  });

  it.each([
    ["confused", { confused: 10 }, ["heal", "teleport"], []],
    ["blind", { blind: 10 }, ["heal", "teleport", "retreat"], []],
    ["stunned", { stun: 20 }, ["heal", "teleport", "teleport_other", "retreat"], [{ goal: "phase", by: "teleport" }, { goal: "cast_escape", by: "teleport" }]],
  ] as const)("%s: what the state forbids is never offered, and the rest is pruned and gated as usual", (_name, status, offers, pruned) => {
    const dazed = () => mage(5, status, ["a Staff of Teleportation (3 charges)", "a Wand of Teleport Other (4 charges)"], { ...ORC_NEXT, grid: { x: 5, y: 1 } });
    const q = asked(planner(dazed()).p.ask(dazed().view));
    expect(offered(q)).toEqual(offers);
    expect(q.context.pack?.pruned).toEqual(pruned);
    /* Confusion stops reading, casting, aiming and walking where the character means to; blindness stops reading, casting and aiming. */
    if ("confused" in status) for (const goal of ["phase", "cast_escape", "teleport_other", "break_sight", "retreat"]) expect(offered(q)).not.toContain(goal);
    if ("blind" in status) for (const goal of ["phase", "cast_escape", "teleport_other"]) expect(offered(q)).not.toContain(goal);
    expect(offers).toContain(answer(dazed(), choice({ fight: 0.7, teleport: 0.2, heal: 0.1 }), 0.2).goal);
    const w = dazed();
    const high = answer(w, choice({ fight: 0.7, teleport: 0.2, heal: 0.1 }), 0.9);
    expect(high.pack?.gate?.band).toBe("get_out");
    expect(high.goal).toBe("teleport");
    expect(high.plan.step(w.view, w.act)).toEqual({ code: "use", args: { handle: 1 } });
  });

  const dying = () => suppliedWorld({ map: HALL, player: { depth: 3, level: 8, hp: 8, maxHp: 60 }, pack: ["a Scroll of Teleportation"], monsters: [ORC_NEXT], monsterRecall: hit });

  it("low hit points with both a cure and a teleport: both are offered side by side, neither ranked first, and the answer picks", () => {
    const q = asked(planner(dying()).p.ask(dying().view));
    expect(offered(q)).toEqual(["fight", "heal", "phase", "teleport", "retreat"]);
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    expect(answer(dying(), choice({ fight: 0.6, heal: 0.25, teleport: 0.15 }), 0.2).goal).toBe("fight");
    const teleport = answer(dying(), choice({ fight: 0.6, teleport: 0.25, heal: 0.15 }), 0.9);
    expect(teleport.pack?.gate).toMatchObject({ band: "get_out", allowed: ["heal", "phase", "teleport", "retreat"] });
    expect(teleport.goal).toBe("teleport");
    expect(answer(dying(), choice({ fight: 0.6, heal: 0.25, teleport: 0.15 }), 0.9).goal).toBe("heal");
  });

  const LAVA = ["#########", "#.......#", "#.@~~~>.#", "#.......#", "#########"];
  const burning = () => suppliedWorld({ map: LAVA, player: { depth: 3, level: 8, hp: 20, maxHp: 60 }, monsters: [{ ...ORC_NEXT, grid: { x: 1, y: 2 }, race: "black orc", level: 13, hp: 30, maxHp: 30, speed: 100 }], monsterRecall: () => "It can hit to hurt (2d8)." });
  const WALK: Readonly<Record<number, readonly [number, number]>> = { 1: [-1, 1], 2: [0, 1], 3: [1, 1], 4: [-1, 0], 6: [1, 0], 7: [-1, -1], 8: [0, -1], 9: [1, -1] };

  it("burning ground on the shortest way to the stairs: the state names it, and the walk out goes round it and never onto it", () => {
    const q = asked(planner(burning()).p.ask(burning().view));
    expect(offered(q)).toEqual(["fight", "heal", "leave_level", "retreat"]);
    expect(q.context.pack?.pruned).toEqual([{ goal: "phase", by: "leave_level" }]);
    expect(String(q.request.state["geometry"])).toContain("Hazards on the way: burning ground 1 step (adjacent) east");
    expect(answer(burning(), choice({ fight: 0.6, leave_level: 0.4 }), 0.2).goal).toBe("fight");
    const w = burning();
    const out = answer(w, choice({ fight: 0.6, leave_level: 0.4 }), 0.9);
    expect(out.pack?.gate).toMatchObject({ band: "get_out", allowed: ["heal", "leave_level", "retreat"] });
    expect(out.goal).toBe("leave_level");
    const walked: string[] = [];
    let command = out.plan.step(w.view, w.act);
    for (let guard = 0; command !== null && command.code === "walk" && guard < 12; guard += 1) {
      const [dx, dy] = WALK[command.dir ?? 0]!;
      const to = { x: w.at().x + dx, y: w.at().y + dy };
      walked.push(LAVA[to.y]![to.x]!);
      w.moveTo(to);
      w.advance(10);
      command = out.plan.step(w.view, w.act);
    }
    expect(command).toEqual({ code: "descend" });
    expect(w.at()).toEqual({ x: 6, y: 2 });
    expect(walked).not.toContain("~");
  });

  const bullroarer = { grid: { x: 4, y: 2 }, race: "Bullroarer the Hobbit", raceIndex: 20, level: 10, hp: 200, maxHp: 200, speed: 120, raceFlags: ["UNIQUE", "MALE"] };
  const cornered = () => suppliedWorld({ map: ["##########", "#........#", "#..@.....#", "#........#", "##########"], player: { depth: 5, level: 10, hp: 40, maxHp: 80, status: { afraid: 10, poisoned: 5 } },
    pack: ["a Wand of Teleport Other (2 charges)", "5 Flasks of Oil"], inspect: (ref) => ref === 1 ? "When aimed, it teleports a monster away. Your chance of success is 82.0%." : null,
    monsters: [bullroarer], monsterRecall: () => "He can hit to hurt (1d10) and hit to hurt (1d10)." });

  it("next to a strong unique while afraid and poisoned: no melee, no walking off from a faster creature, and Teleport Other stands beside the other ways out", () => {
    const q = asked(planner(cornered()).p.ask(cornered().view));
    expect(offered(q)).toEqual(["throw_oil", "heal", "phase", "teleport_other"]);
    expect(q.context.pack).toEqual({ pruned: [], gate: { low: 0.55, high: 0.78 } });
    expect(byGoal(q.context.offers, "teleport_other")).toMatchObject({ criteria: "Aim a Wand of Teleport Other (2 charges) at Bullroarer the Hobbit to send it far away across the level; it is the only awake creature in sight. It has a 18% chance to fail (usually works); a failed use leaves Bullroarer the Hobbit where it is.", costNote: "a wand charge" });
    expect(answer(cornered(), choice({ throw_oil: 0.5, teleport_other: 0.3, phase: 0.2 }), 0.2).goal).toBe("phase");
    const w = cornered();
    const high = answer(w, choice({ throw_oil: 0.5, teleport_other: 0.3, phase: 0.2 }), 0.9);
    expect(high.pack?.gate).toMatchObject({ band: "get_out", allowed: ["heal", "phase", "teleport_other"] });
    expect(high.goal).toBe("teleport_other");
    const target = vi.spyOn(w.act, "setTargetMonster");
    expect(high.plan.step(w.view, w.act)).toEqual({ code: "aim", args: { handle: 1 } });
    expect(target).toHaveBeenCalledWith(1);
  });
});

describe("escape tools", () => {
  const ORC = { grid: { x: 4, y: 1 }, race: "cave orc", raceIndex: 4, level: 7, hp: 11, maxHp: 11 };
  const fighting = (pack: readonly string[], extra: Partial<WorldSpec> = {}) => suppliedWorld({ map: ["##########", "#.@......#", "#.######.#", "##########"], player: { depth: 3, level: 8, hp: 25, maxHp: 60 }, pack, monsters: [ORC], monsterRecall: () => "It can hit to hurt (1d8).", ...extra });

  it("offers Teleportation and Teleport Level as two options, each built from its own scroll", () => {
    const w = fighting(["a Scroll of Teleportation", "a Scroll of Teleport Level"]);
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toEqual(expect.arrayContaining(["teleport", "teleport_level"]));
    expect(q.context.offers.find((o) => o.goal === "teleport_level")?.criteria).toBe("Read a Scroll of Teleport Level to leave this level at once, going one level up or down; every creature here is left behind.");
    const level = p.choose(pick("teleport_level"), q.context, w.view);
    if (!("plan" in level)) throw new Error("expected a plan");
    expect(level.plan.step(w.view, w.act)).toEqual({ code: "read", args: { handle: 2 } });
    const far = planner(w).p;
    const farPlan = far.choose(pick("teleport"), asked(far.ask(w.view)).context, w.view);
    if (!("plan" in farPlan)) throw new Error("expected a plan");
    expect(farPlan.plan.step(w.view, w.act)).toEqual({ code: "read", args: { handle: 1 } });
  });

  it.each([
    ["a Scroll of Teleport Other", "read", "the last one carried"],
    ["a Wand of Teleport Other (3 charges)", "aim", "a wand charge"],
    ["a Rod of Teleport Other", "zap-rod", "a rod charge, which recharges"],
  ])("sends the creature away with %s, aimed at it, at its own cost", (item, code, costNote) => {
    const w = fighting([item]);
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(q.context.offers.find((o) => o.goal === "teleport_other")).toMatchObject({ costNote });
    const made = p.choose(pick("teleport_other"), q.context, w.view);
    if (!("plan" in made)) throw new Error("expected a plan");
    const target = vi.spyOn(w.act, "setTargetMonster");
    expect(made.plan.step(w.view, w.act)).toEqual({ code, args: { handle: 1 } });
    expect(target).toHaveBeenCalledWith(1);
  });

  it("does not offer Teleport Other at a sleeping creature", () => {
    const awake = fighting(["a Wand of Teleport Other (3 charges)"]);
    expect(offered(planner(awake).p.ask(awake.view))).toContain("teleport_other");
    const asleep = fighting(["a Wand of Teleport Other (3 charges)"], { monsters: [{ ...ORC, asleep: true }] });
    expect(offered(planner(asleep).p.ask(asleep.view))).not.toContain("teleport_other");
  });

  const GRIP = { grid: { x: 8, y: 1 }, race: "Grip, Farmer Maggot's Dog", raceIndex: 20, level: 10, hp: 200, maxHp: 200, speed: 110, raceFlags: ["UNIQUE"] };
  const corner = () => suppliedWorld({ map: ["##########", "#........#", "#..@.....#", "###.######", "###.######", "##########"], player: { depth: 5, level: 10, hp: 60, maxHp: 80 }, worn: ["a Dagger (1d4) (+0,+0)"],
    monsters: [GRIP], monsterRecall: () => "He may cast spells which produce magic missiles (3d4). He can bite to hurt (1d10)." });

  it("breaks line of sight in two steps, and against a unique it cannot kill quickly waits round the corner to strike, in three actions at most", () => {
    const w = corner();
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("break_sight");
    expect(q.context.offers.find((o) => o.goal === "break_sight")?.criteria).toBe("Hit and run against Grip, Farmer Maggot's Dog: walk 2 steps (close) south to a square it cannot see, wait one turn there, and strike as it comes round the corner. Out of its sight it cannot cast at the character or shoot it.");
    expect(String(q.request.state["geometry"])).toContain("Line of sight breaks from every awake creature in view: 2 steps (close) south, 2 turns (soon).");
    const made = p.choose(pick("break_sight"), q.context, w.view);
    if (!("plan" in made)) throw new Error("expected a plan");
    const commands: unknown[] = [];
    let command = made.plan.step(w.view, w.act);
    while (command !== null && commands.length < 6) {
      commands.push(command);
      if (command.code === "walk") w.moveTo({ x: w.at().x, y: w.at().y + 1 });
      w.advance(10);
      command = made.plan.step(w.view, w.act);
    }
    expect(commands).toEqual([{ code: "walk", dir: 2 }, { code: "walk", dir: 2 }, { code: "hold" }]);
  });

  it("keeps Teleport Other beside a hiding place, since hiding lasts only until the creature comes round the corner", () => {
    const w = suppliedWorld({ map: ["##########", "#........#", "#..@.....#", "###.######", "###.######", "##########"], player: { depth: 5, level: 10, hp: 60, maxHp: 80 }, worn: ["a Dagger (1d4) (+0,+0)"],
      pack: ["a Wand of Teleport Other (4 charges)"], inspect: (ref) => ref === 1 ? "When aimed, it teleports a monster away. Your chance of success is 90.0%." : null,
      monsters: [GRIP], monsterRecall: () => "He may cast spells which produce magic missiles (3d4). He can bite to hurt (1d10)." });
    const q = asked(planner(w).p.ask(w.view));
    expect(offered(q)).toEqual(expect.arrayContaining(["break_sight", "teleport_other"]));
    expect(q.context.offers.find((o) => o.goal === "break_sight")).toMatchObject({ uncertain: true });
    /* With other creatures awake, sending this one away settles less, and hiding still does not stand in for it. */
    const crowded = q.context.offers.map((o) => o.goal === "teleport_other" ? { ...o, progress: 0.5 } : o);
    expect(pruneDominated(crowded, false).kept.map((o) => o.goal)).toContain("teleport_other");
  });

  it("takes stairs one step away as an escape like the others", () => {
    const w = fighting([], { map: ["##########", "#.@>.....#", "#.######.#", "##########"], monsters: [{ ...ORC, grid: { x: 1, y: 1 }, race: "black orc", level: 13, hp: 30, maxHp: 30, speed: 100 }] });
    const q = asked(planner(w).p.ask(w.view));
    expect(q.context.offers.find((o) => o.goal === "leave_level")?.criteria).toBe("Step onto the staircase next to the character and take it, leaving the creatures on this level behind.");
  });

  it("re-plans once a command sequence keeps failing, with the tactic and why it failed in the next question", () => {
    const w = fighting([]);
    const { p, logged } = planner(w);
    /* The game refuses the read each time and no game time passes; each try is from a different square. */
    for (const x of [2, 3, 2]) {
      w.moveTo({ x, y: 1 });
      const q = asked(p.ask(w.view));
      const made = p.choose(pick("phase"), q.context, w.view);
      if (!("plan" in made)) throw new Error("expected a plan");
      expect(made.plan.step(w.view, w.act)?.code).toBe("read");
      expect(made.plan.step(w.view, w.act)).toBeNull();
      w.advance(10);
    }
    const replan = asked(p.ask(w.view));
    expect(replan.context.loop).toMatchObject({ kind: "failed_sequence", tactic: "phase" });
    expect(String(replan.request.state["loop"])).toMatch(/^Squire is going in circles: it tried read for phase 3 times and it failed each time\. Choosing phase again has not worked here: the game refused it.*; pick something else unless nothing else can help\.$/);
    expect(logged.some((line) => line.startsWith("goal: loop detected (failed_sequence:"))).toBe(true);
  });
});

describe("tactical geometry", () => {
  it("sends the ground within a few steps instead of the level as a whole when the question is tactical, and the level otherwise", () => {
    const fight = suppliedWorld({ map: ["##########", "#.@......#", "#.######>#", "##########"], player: { depth: 3, level: 8, hp: 25, maxHp: 60 }, monsters: [{ grid: { x: 3, y: 1 }, race: "cave orc", raceIndex: 4, level: 7, hp: 11, maxHp: 11 }], monsterRecall: () => "It can hit to hurt (1d8)." });
    const tactical = asked(planner(fight).p.ask(fight.view));
    expect(Object.keys(tactical.request.questions)).toContain("escape");
    expect(tactical.request.state["level"]).toBeUndefined();
    expect(String(tactical.request.state["geometry"])).toBe("Next to the character: north wall, north-east wall, east creature (cave orc), south-east wall, south wall, south-west floor, west floor, north-west wall. Line of sight: no square within two steps is hidden from the awake creatures in view. Stairs: no up staircase is known; the nearest down staircase is 6 steps (near) away, 7 turns (a short wait) to reach and take. The character stands in a choke point now. Choke points: none within a few steps along a checked route. Hazards: none known within 5 steps.");
    const calm = suppliedWorld({ map: ["##########", "#.@......#", "#.######>#", "##########"], player: { depth: 3, level: 8, hp: 60, maxHp: 60 } });
    const quiet = asked(planner(calm).p.ask(calm.view));
    expect(quiet.request.state["geometry"]).toBeUndefined();
    expect(quiet.request.state["level"]).toBeDefined();
  });
});

describe("tactical pack rules", () => {
  const ORC = [{ grid: { x: 3, y: 1 }, race: "cave orc", raceIndex: 4, level: 7, hp: 11, maxHp: 11 }];
  const fightWorld = () => suppliedWorld({ map: CORRIDOR, player: { depth: 3, level: 8, hp: 40, maxHp: 60 }, monsters: ORC, monsterRecall: () => "It can hit to hurt (1d8)." });
  const withPersona = (id: "berserker" | "coward") => {
    const w = fightWorld();
    return asked(createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, persona: archetype(id), rng: () => 0.5 }).ask(w.view));
  };

  it("asks a bold persona the gate as often as a careful one, and only moves its edges", () => {
    const bold = withPersona("berserker");
    const careful = withPersona("coward");
    expect(Object.keys(bold.request.questions)).toContain("escape");
    expect(Object.keys(careful.request.questions)).toContain("escape");
    expect(bold.context.pack!.gate!.low).toBeGreaterThan(careful.context.pack!.gate!.low);
    expect(bold.context.pack!.gate!.high).toBeGreaterThan(careful.context.pack!.gate!.high);
  });

  it("does not ask the gate with nothing in sight and nothing ailing", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { depth: 3, hp: 40, maxHp: 60 } });
    const q = asked(planner(w).p.ask(w.view));
    expect(Object.keys(q.request.questions)).not.toContain("escape");
    expect(q.context.pack).toBeUndefined();
  });

  it("falls back to the safest escape when the answer is unsure and the gate leans out, and to the safest attack otherwise", () => {
    const w = fightWorld();
    const { p, logged } = planner(w);
    const q = asked(p.ask(w.view));
    p.choose({ goal: { type: "choice", choice: "explore", confidence: 0.2, probabilities: { explore: 0.3, fight: 0.25 } }, escape: { type: "noul", p: 0.6 } }, q.context, w.view);
    expect(q.context.pack?.lowConfidence).toBe("phase");
    expect(logged.some((line) => line.includes("the answer was unsure (0.20), so the safest escape option"))).toBe(true);
    const again = fightWorld();
    const second = planner(again);
    const q2 = asked(second.p.ask(again.view));
    second.p.choose({ goal: { type: "choice", choice: "explore", confidence: 0.2, probabilities: { explore: 0.3 } }, escape: { type: "noul", p: 0.1 } }, q2.context, again.view);
    expect(q2.context.pack?.lowConfidence).toBe("fight");
  });

  describe("goal gate", () => {
    /* The orc world offers one attack, so a second, safer one is added to give the gate something to price. */
    const priced = (mode: "off" | "shadow" | "acting", confidence: number) => {
      const w = fightWorld();
      const logged: string[] = [];
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (m) => logged.push(m), reflex: false, confidenceFloor: 0, goalGate: mode });
      const q = asked(p.ask(w.view));
      const fight = q.context.offers.find((o) => o.goal === "fight")!;
      const offers = [...q.context.offers.filter((o) => o.goal !== "fight"), { ...fight, risk: 0.5 }, { ...fight, goal: "shoot" as const, risk: 0.1 }];
      const digest = { ...q.context, offers };
      const made = p.choose({ goal: { type: "choice", choice: "fight", confidence, probabilities: { fight: 0.6, shoot: 0.3 } } }, digest, w.view);
      return { digest, made, logged };
    };
    const labelOf = (made: ReturnType<typeof priced>["made"]): string => ("plan" in made ? made.plan.label : "");

    it("prices the pick and changes nothing in shadow", () => {
      const { digest, made, logged } = priced("shadow", 0.3);
      expect(digest.regret).toMatchObject({ pick: "fight", safest: "shoot", unsure: true, acted: false });
      expect(logged.some((line) => line.includes("(shadow, followed)"))).toBe(true);
      expect(labelOf(made)).toBe(labelOf(priced("off", 0.3).made));
    });

    it("takes the safest option of the class when acting and the answer is under the price", () => {
      const { digest, logged } = priced("acting", 0.3);
      expect(digest.regret).toMatchObject({ pick: "fight", safest: "shoot", unsure: true, acted: true });
      expect(logged.some((line) => line.includes(", so shoot"))).toBe(true);
    });

    it("follows a sure answer even when acting", () => {
      const { digest } = priced("acting", 0.95);
      expect(digest.regret).toMatchObject({ unsure: false, acted: false });
    });

    it("does nothing when off", () => {
      expect(priced("off", 0.1).digest.regret).toBeUndefined();
    });

    it("reads the mode at each answer", () => {
      let mode: "off" | "acting" = "off";
      const w = fightWorld();
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, confidenceFloor: 0, goalGate: () => mode });
      const answer = { goal: { type: "choice", choice: "fight", confidence: 0.2, probabilities: { fight: 0.6 } } } as const;
      const run = () => {
        const q = asked(p.ask(w.view));
        const fight = q.context.offers.find((o) => o.goal === "fight")!;
        const digest = { ...q.context, offers: [{ ...fight, risk: 0.5 }, { ...fight, goal: "shoot" as const, risk: 0.1 }] };
        p.choose(answer, digest, w.view);
        return digest.regret;
      };
      expect(run()).toBeUndefined();
      mode = "acting";
      expect(run()?.acted).toBe(true);
    });
  });

  it("follows an unsure answer when the backend sets no floor", () => {
    const w = fightWorld();
    const logged: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (m) => logged.push(m), reflex: false, confidenceFloor: 0 });
    const q = asked(p.ask(w.view));
    p.choose({ goal: { type: "choice", choice: "fight", confidence: 0.05, probabilities: { fight: 0.3, phase: 0.25 } }, escape: { type: "noul", p: 0.6 } }, q.context, w.view);
    expect(q.context.pack?.lowConfidence).toBeUndefined();
    expect(logged.some((line) => line.includes("the answer was unsure"))).toBe(false);
  });

  it("reads the floor at each answer, so a change of server takes effect at once", () => {
    let floor = 0.7;
    const w = fightWorld();
    const logged: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (m) => logged.push(m), reflex: false, confidenceFloor: () => floor });
    const unsureAfter = (confidence: number) => {
      logged.length = 0;
      const q = asked(p.ask(w.view));
      p.choose({ goal: { type: "choice", choice: "fight", confidence, probabilities: { fight: 0.3, phase: 0.25 } }, escape: { type: "noul", p: 0.6 } }, q.context, w.view);
      return logged.some((line) => line.includes("the answer was unsure"));
    };
    expect(unsureAfter(0.5)).toBe(true);
    floor = 0;
    expect(unsureAfter(0.5)).toBe(false);
  });

  it("takes a sole option without asking, whatever its risk", () => {
    const w = world({ map: ["#####", "#.@.#", "#####"], player: { depth: 2, hp: 1, maxHp: 30, status: { poisoned: 10 } } });
    const q = planner(w, true).p.ask(w.view);
    expect(offered(q)).toEqual(["endure"]);
    /* Risky as it is, asking could only return it. */
    expect(reflexed(q).context.offers[0]!.risk).toBeGreaterThan(0.3);
    expect(reflexed(q).reflex).toBe("the only option");
  });

  it("ties each option's purpose to the near-term goal, naming only what differs", () => {
    const w = suppliedWorld({ map: ["########", "#.@...,#", "#......#", "########"], player: { depth: 3, level: 11, maxLevel: 11, hp: 40, maxHp: 60 }, monsters: ORC.map((monster) => ({ ...monster, grid: { x: 4, y: 1 } })), monsterRecall: () => "It can hit to hurt (1d8)." });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, strategy: () => ({ aims: [], tripAllowed: () => false, nearGoal: "Explore this level.", nearKind: "explore" }) });
    const q = asked(p.ask(w.view));
    const criteria = (q.request.questions["goal"] as ChoiceQuestion).criteria;
    expect(criteria["explore"]).toMatch(/Purpose: serves the near goal of exploring this level[;.]/);
    expect(criteria["phase"]).toMatch(/Purpose: serves survival; .*costs 1 of 3 carried/);
    expect(criteria["fight"]).toMatch(/Purpose: serves the fight; .*costs nothing/);
    expect(criteria["none_of_these"]).not.toContain("Purpose");
  });

  it("names a birth option in the purpose of each option it limits", () => {
    const w = suppliedWorld({ map: ["########", "#<@..>.#", "########"], player: { cls: "Warrior", depth: 10, level: 30, maxLevel: 30, hp: 100, maxHp: 100, objectFlags: ["SEE_INVIS"] }, pack: ["6 Flasks of Oil"] });
    const make = (birthOptions?: () => readonly { name: string; value: boolean }[]) => createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, rng: () => 0.5, ...(birthOptions === undefined ? {} : { birthOptions }) });
    const criteriaOf = (p: ReturnType<typeof make>) => (asked(p.ask(w.view)).request.questions["goal"] as ChoiceQuestion).criteria;
    const forced = criteriaOf(make(() => [{ name: "birth_force_descend", value: true }, { name: "birth_connect_stairs", value: false }]));
    expect(forced["descend"]).toContain("birth option: connected stairs is off, so no staircase waits under the character on the next level; birth option: forced descent is on, so there is no way back up afterwards.");
    expect(Object.entries(forced).filter(([goal, text]) => goal !== "descend" && text?.includes("birth option") === true)).toEqual([]);
    expect(criteriaOf(make())["descend"]).not.toContain("birth option");
    expect(criteriaOf(make(() => { throw new Error("options unavailable"); }))["descend"]).not.toContain("birth option");
  });

  const fightAnswer = (): Readonly<Record<string, Answer>> => ({ goal: { type: "choice", choice: "fight", confidence: 0.9, probabilities: { fight: 0.9 } }, escape: { type: "noul", p: 0.1 } });

  it("finds a choice repeated in an unchanging state, re-plans once with the failed tactic named, then falls back without it", () => {
    const w = fightWorld();
    const { p, logged } = planner(w);
    for (let i = 0; i < 3; i++) {
      const q = asked(p.ask(w.view));
      expect(q.context.loop).toBeUndefined();
      p.choose(fightAnswer(), q.context, w.view);
      w.advance(10);
    }
    const replan = asked(p.ask(w.view));
    expect(replan.context.loop).toMatchObject({ kind: "repeat", tactic: "fight" });
    expect(String(replan.request.state["loop"])).toContain("Choosing fight again has not worked here");
    expect(logged.some((line) => line.startsWith("goal: loop detected (repeat:"))).toBe(true);
    const made = p.choose(fightAnswer(), replan.context, w.view);
    if (!("plan" in made)) throw new Error("expected a plan");
    expect((made.plan as { goal?: string }).goal).not.toBe("fight");
    expect(replan.context.loop?.fellBack).toBe(true);
    expect(logged).toContain("goal: fight again after the loop, so Squire picks without it");
    expect(asked(p.ask(w.view)).context.loop).toBeUndefined();
  });

  it("keeps a re-plan that picks something else", () => {
    const w = fightWorld();
    const { p } = planner(w);
    for (let i = 0; i < 3; i++) {
      p.choose(fightAnswer(), asked(p.ask(w.view)).context, w.view);
      w.advance(10);
    }
    const replan = asked(p.ask(w.view));
    expect(replan.context.loop?.tactic).toBe("fight");
    const made = p.choose({ goal: { type: "choice", choice: "phase", confidence: 0.9, probabilities: { phase: 0.9 } }, escape: { type: "noul", p: 0.3 } }, replan.context, w.view);
    if (!("plan" in made)) throw new Error("expected a plan");
    expect((made.plan as { goal?: string }).goal).toBe("phase");
    expect(replan.context.loop?.fellBack).toBeUndefined();
  });

  it("never lets a reflex repeat the tactic a loop showed failing", () => {
    const w = world({ map: ["#####", "#.@.#", "#####"], player: { depth: 2, hp: 1, maxHp: 30, status: { cut: 10 } } });
    const { p } = planner(w, true);
    for (let i = 0; i < 3; i++) {
      expect(reflexed(p.ask(w.view)).reflex).toBe("the only option");
      w.advance(10);
    }
    const replan = asked(p.ask(w.view));
    expect(replan.context.loop).toMatchObject({ kind: "repeat", tactic: "step_aside" });
  });
});

describe("command discipline", () => {
  const STAIRS = (() => {
    const row = `#<@${".".repeat(27)}>#`;
    const wall = "#".repeat(row.length);
    return [wall, row, wall];
  })();
  const OFFSET: Readonly<Record<number, readonly [number, number]>> = { 1: [-1, 1], 2: [0, 1], 3: [1, 1], 4: [-1, 0], 6: [1, 0], 7: [-1, -1], 8: [0, -1], 9: [1, -1] };
  function descent() {
    const w = suppliedWorld({ map: STAIRS, player: { cls: "Warrior", level: 3, maxLevel: 3, hp: 54, maxHp: 54 }, pack: ["6 Flasks of Oil"] });
    const { p } = planner(w);
    const choice = reflexed(p.ask(w.view));
    if (!("plan" in choice)) throw new Error("expected a descent plan");
    return { w, p, plan: choice.plan };
  }
  /** Carry out a walk the way the game would: one step, one turn. */
  function walked(w: ReturnType<typeof world>, command: { readonly code: string; readonly dir?: number } | null): void {
    const dir = command?.code === "walk" ? OFFSET[command.dir ?? 0] : undefined;
    if (dir !== undefined) w.moveTo({ x: w.at().x + dir[0], y: w.at().y + dir[1] });
    w.advance(1);
  }

  it("walks to the stairs without a new decision while nothing changes", () => {
    const { w, p, plan } = descent();
    for (let i = 0; i < 5; i += 1) {
      const command = plan.step(w.view, w.act);
      expect(command).toMatchObject({ code: "walk" });
      walked(w, command);
      expect(p.trigger(w.view, plan)).toBeNull();
    }
  });

  it("stops safe travel at the first fixed interrupt: an object coming into view", () => {
    const { w, p, plan } = descent();
    walked(w, plan.step(w.view, w.act));
    expect(p.trigger(w.view, plan)).toBeNull();
    w.setFloor([{ x: 8, y: 1, name: "a Flask of Oil" }]);
    walked(w, plan.step(w.view, w.act));
    expect(p.trigger(w.view, plan)).toBe("An object came into view.");
  });

  it("stops the plan when the game refuses a command, and tells the next decision", () => {
    const { w, p, plan } = descent();
    expect(plan.step(w.view, w.act)).toMatchObject({ code: "walk" });
    expect(p.trigger(w.view, plan)).toBe("The game refused the walk command, and no game time passed.");
    w.advance(1);
    expect(String(asked(p.ask(w.view)).request.state["last"])).toContain("refused the walk command");
  });

  it("stops the plan when a step onto open ground leaves the character where it was", () => {
    const { w, p, plan } = descent();
    expect(plan.step(w.view, w.act)).toMatchObject({ code: "walk" });
    w.advance(1);
    expect(p.trigger(w.view, plan)).toBe("The step left the character where it was.");
  });

  it("stops a failed pickup and refuses that pile for the rest of the floor", () => {
    const w = suppliedWorld({ map: CORRIDOR, floor: [{ x: 2, y: 1, name: "a Flask of Oil" }] });
    const { p } = planner(w);
    const choice = p.choose(pick("pick_up"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "pickup" });
    w.advance(1);
    expect(p.trigger(w.view, choice.plan)).toBe("The object is still on the floor after picking it up.");
    expect(offered(p.ask(w.view))).not.toContain("pick_up");
  });

  it("reads the danger again after a blow and stops when hit points fall a band", () => {
    const w = world({ map: CORRIDOR, player: { hp: 37, maxHp: 40 }, monsters: [{ grid: { x: 3, y: 1 }, race: "cave orc", level: 3 }] });
    const { p } = planner(w);
    const choice = p.choose(pick("fight"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    w.advance(1);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    w.setPlayer({ hp: 35 });
    w.advance(1);
    expect(p.trigger(w.view, choice.plan)).toBe("Hit points fell to 35 of 40 (lightly hurt).");
  });

  it("stops after a blow that wakes another creature in view, but not for waking the one struck", () => {
    const orc = { id: 1, grid: { x: 3, y: 1 }, race: "cave orc", level: 3, asleep: true };
    const sleeper = { id: 2, grid: { x: 6, y: 1 }, race: "snaga", level: 3, asleep: true };
    const w = world({ map: CORRIDOR, player: { hp: 40, maxHp: 40 }, monsters: [orc, sleeper] });
    const { p } = planner(w);
    const choice = p.choose(pick("fight"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ dir: 6 });
    w.setMonsters([{ ...orc, asleep: false }, sleeper]);
    w.advance(1);
    expect(p.trigger(w.view, choice.plan)).toBeNull();
    expect(choice.plan.step(w.view, w.act)).not.toBeNull();
    w.setMonsters([{ ...orc, asleep: false }, { ...sleeper, asleep: false }]);
    w.advance(1);
    expect(p.trigger(w.view, choice.plan)).toBe("The snaga is awake and in view.");
  });

  it("stops when a creature wakes after a potion, even one targeted by an earlier shot", () => {
    const sleeper = { id: 2, grid: { x: 6, y: 1 }, race: "snaga", level: 3, asleep: true };
    const w = world({ map: CORRIDOR, player: { hp: 15, maxHp: 40 }, pack: ["a Potion of Cure Light Wounds"], monsters: [sleeper], target: { midx: 2, grid: sleeper.grid } });
    const { p } = planner(w);
    const choice = p.choose(pick("heal"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "quaff" });
    w.setMonsters([{ ...sleeper, asleep: false }]);
    w.advance(1);
    expect(p.trigger(w.view, choice.plan)).toBe("The snaga is awake and in view.");
  });
});

describe("the answer key", () => {
  it("names the model, the question pack, the state hash and the goal policy", () => {
    expect(QUESTION_PACK_VERSION).toBeGreaterThanOrEqual(1);
    expect(GOAL_POLICY_VERSION).toBeGreaterThanOrEqual(1);
    expect(answerKeyOf("jev-1.13.0", "00ff00ff00ff00ff")).toBe(`jev-1.13.0|questions ${String(QUESTION_PACK_VERSION)}|00ff00ff00ff00ff|policy ${String(GOAL_POLICY_VERSION)}`);
    expect(answerKeyOf(null, "00ff00ff00ff00ff")).toContain("unknown model");
  });

  it("is stored with the answered question, from the state as sent and the model that answered", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 20, maxHp: 20, sp: 0, maxSp: 10 } });
    const { p } = planner(w, true);
    const q = asked(p.ask(w.view));
    p.choose(pick("rest"), q.context, w.view, "jev-1.13.0");
    expect(q.context.answerKey).toBe(answerKeyOf("jev-1.13.0", q.context.stateHash!));
  });

  it("reuses an answer only while the model that gave it is still the one answering", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { hp: 20, maxHp: 20, sp: 0, maxSp: 10 } });
    const { p } = planner(w, true);
    p.choose(pick("rest"), asked(p.ask(w.view)).context, w.view, "jev-1.13.0");
    w.advance(10);
    expect(reflexed(p.ask(w.view)).reflex).toBe("same situation as the last answer");
    const other = suppliedWorld({ map: CORRIDOR, player: { hp: 20, maxHp: 20, sp: 0, maxSp: 10 } });
    const second = planner(other, true).p;
    const first = asked(second.ask(other.view));
    second.choose(pick("rest"), first.context, other.view, "jev-1.13.0");
    /* An answer from another model that Squire could not follow still makes that model the current one. */
    second.choose({}, first.context, other.view, "jev-1.14.0");
    other.advance(10);
    expect("reflex" in second.ask(other.view)).toBe(false);
  });
});

describe("identifying worn preparation", () => {
  it.each(["scroll", "spell"] as const)("records a player's targeted identification with a %s", (source) => {
    const w = world({ map: CORRIDOR, worn: ["a Ring {??}"], pack: ["a Scroll of Identify Rune"], spells: [{ name: "Identify Rune", sidx: 2, mana: 2 }] });
    const command = { code: source === "scroll" ? "read" : "cast", args: { ...(source === "scroll" ? { handle: 1 } : { spell: 2 }), tgtitem: { handle: 100 } } };
    expect(goalOfCommand(command, w.view)).toBe("identify");
    expect(goalOfCommand({ ...command, args: { ...command.args, tgtitem: { handle: 999 } } }, w.view)).toBeNull();
    expect(goalOfCommand({ code: command.code, args: source === "scroll" ? { handle: 1 } : { spell: 2 } }, w.view)).toBeNull();
  });

  it.each(["scroll", "spell"] as const)("identifies unknown worn gear with a known %s", (source) => {
    const w = suppliedWorld({ map: CORRIDOR, player: { depth: 19, maxLevel: 30, hp: 100, maxHp: 100, sp: 5, maxSp: 5 }, worn: ["a Ring {??}"],
      pack: source === "scroll" ? ["a Scroll of Identify Rune"] : [], spells: source === "spell" ? [{ name: "Identify Rune", sidx: 2, mana: 2 }] : [] });
    const persona = defaultPersona();
    persona.sliders.curiosity = 100;
    persona.sliders.paranoia = 100;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona, reflex: false });
    const q = asked(p.ask(w.view));
    expect(q.context.offers.find((offer) => offer.goal === "identify")?.criteria).toContain("unknown runes could explain the missing protection");
    const choice = p.choose(pick("identify"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: source === "scroll" ? "read" : "cast", args: { ...(source === "scroll" ? { handle: 1 } : { spell: 2 }), tgtitem: { handle: 100 } } });
  });

  it("cancels identification when the worn target is replaced", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { depth: 19, maxLevel: 30, hp: 100, maxHp: 100 }, worn: ["a Ring {??}"], pack: ["a Scroll of Identify Rune"] });
    let replaced = false;
    const view: AgentView = { ...w.view, equipment: () => w.view.equipment().map((item) => !replaced || item === null || item.handle !== 100 ? item : { ...item, tval: item.tval + 1 }) };
    const persona = defaultPersona();
    persona.sliders.curiosity = 100;
    persona.sliders.paranoia = 100;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona, reflex: false });
    const choice = p.choose(pick("identify"), asked(p.ask(view)).context, view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    replaced = true;
    expect(choice.plan.step(view, w.act)).toBeNull();
  });

  it.each(["scroll", "spell"] as const)("reconsiders after each %s identification and stops when the runes are known", (source) => {
    const w = suppliedWorld({ map: CORRIDOR, player: { depth: 19, maxLevel: 30, hp: 100, maxHp: 100, sp: 5, maxSp: 5 }, worn: ["a Ring {??}"],
      pack: source === "scroll" ? ["3 Scrolls of Identify Rune"] : [], spells: source === "spell" ? [{ name: "Identify Rune", sidx: 2, mana: 2 }] : [] });
    let known = false;
    const view: AgentView = { ...w.view, equipment: () => w.view.equipment().map((item) => known && item?.handle === 100 ? { ...item, name: "a Ring of Free Action" } : item) };
    const persona = defaultPersona();
    persona.sliders.curiosity = 100;
    persona.sliders.paranoia = 100;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, persona, reflex: false });
    for (let rune = 0; rune < 2; rune++) {
      const q = asked(p.ask(view));
      expect(offered(q)).toContain("identify");
      const choice = p.choose(pick("identify"), q.context, view);
      if (!("plan" in choice)) throw new Error("expected identification");
      expect(choice.plan.step(view, w.act)?.code).toBe(source === "scroll" ? "read" : "cast");
      w.advance(10);
      expect(choice.plan.step(view, w.act)).toBeNull();
    }
    known = true;
    w.setPlayer({ objectFlags: ["FREE_ACT"] });
    expect(offered(asked(p.ask(view)))).not.toContain("identify");
  });
});

describe("bound prompt targets", () => {
  const orc = { grid: { x: 3, y: 1 }, race: "cave orc", level: 7 };

  it("retains a learned key across a volley and rejects a later key change", () => {
    const w = suppliedWorld({ map: CORRIDOR, pack: ["a Wand of Magic Missile (5 charges)"], monsters: [{ grid: { x: 6, y: 1 }, hp: 100, maxHp: 100, level: 1 }], projectionPath: (to) => [to] });
    let kindKey = "flavor:7";
    const view: AgentView = { ...w.view, inventory: () => w.view.inventory().map((item) => item.handle !== 1 ? item : { ...item, objectId: 17, aware: !kindKey.startsWith("flavor:"), kindKey, sval: kindKey.startsWith("flavor:") ? -7 : 4 }) };
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false });
    const choice = p.choose(pick("aim_wand"), asked(p.ask(view)).context, view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    kindKey = "kind:42";
    expect(choice.plan.step(view, w.act)?.code).toBe("aim");
    w.advance(10);
    expect(choice.plan.step(view, w.act)?.code).toBe("aim");
    w.advance(10);
    kindKey = "kind:43";
    expect(choice.plan.step(view, w.act)).toBeNull();
  });

  it("reads the scroll the option was chosen for, and cancels when that scroll is gone", () => {
    const w = world({ map: CORRIDOR, player: { hp: 8, maxHp: 30 }, pack: ["a Scroll of Phase Door"], monsters: [orc] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("phase");
    const kept = p.choose(pick("phase"), q.context, w.view);
    if (!("plan" in kept)) throw new Error("expected a plan");
    expect(kept.plan.step(w.view, w.act)).toEqual({ code: "read", args: { handle: 1 } });
    const choice = p.choose(pick("phase"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    /* The same handle now names another object: the prompt would be answered with the wrong item. */
    w.setPack(["a Potion of Cure Light Wounds"]);
    expect(choice.plan.step(w.view, w.act)).toBeNull();
    w.advance(1);
    expect(String(asked(p.ask(w.view)).request.state["last"])).toContain("phase away cancelled: the item it was chosen for (a Scroll of Phase Door) is no longer carried.");
  });

  it.each(["potion", "scroll"] as const)("keeps only the same unknown %s after its flavour becomes known", (kind) => {
    const name = kind === "potion" ? "a Smoky Potion" : "a Scroll titled 'FOO BAR'";
    const known = kind === "potion" ? "a Potion of Cure Light Wounds" : "a Scroll of Phase Door";
    const goal = kind === "potion" ? "quaff_unknown" : "read_unknown";
    const code = kind === "potion" ? "quaff" : "read";
    const w = kind === "potion" ? world({ map: CORRIDOR, player: { hp: 2, maxHp: 30 }, pack: [name], monsters: [orc] })
      : suppliedWorld({ map: CORRIDOR, player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 15, maxLevel: 15 }, pack: [name] });
    let aware = false;
    let objectId = 17;
    const view: AgentView = { ...w.view, inventory: () => w.view.inventory().map((item) => ({ ...item, objectId, aware, kindKey: aware ? "kind:42" : "flavor:7", sval: aware ? 4 : -7, itemKey: `gear:${String(item.handle)}` })) };
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false });
    const q = asked(p.ask(view));
    expect(offered(q)).toContain(goal);
    const choice = p.choose(pick(goal), q.context, view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    const replaced = p.choose(pick(goal), q.context, view);
    if (!("plan" in replaced)) throw new Error("expected a plan");
    w.setPack([known, ...w.view.inventory().slice(1).map((item) => item.label)]);
    aware = true;
    expect(choice.plan.step(view, w.act)).toEqual({ code, args: { handle: 1 } });
    objectId = 18;
    expect(replaced.plan.step(view, w.act)).toBeNull();
  });

  it("rejects a different unknown flavour at the chosen handle", () => {
    const w = world({ map: CORRIDOR, player: { hp: 2, maxHp: 30 }, pack: ["a Smoky Potion"], monsters: [orc] });
    let flavour = 7;
    const view: AgentView = { ...w.view, inventory: () => w.view.inventory().map((item) => ({ ...item, aware: false, kindKey: `flavor:${String(flavour)}`, sval: -flavour })) };
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false });
    const choice = p.choose(pick("quaff_unknown"), asked(p.ask(view)).context, view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    flavour = 8;
    expect(choice.plan.step(view, w.act)).toBeNull();
  });

  it("cancels a spell the character can no longer pay for", () => {
    const w = world({ map: CORRIDOR, player: { hp: 8, maxHp: 30, sp: 5, maxSp: 5 }, spells: [{ name: "Phase Door", sidx: 2, mana: 2 }], monsters: [orc] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("cast_escape");
    const choice = p.choose(pick("cast_escape"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    w.setPlayer({ sp: 1 });
    expect(choice.plan.step(w.view, w.act)).toBeNull();
    w.advance(1);
    expect(String(asked(p.ask(w.view)).request.state["last"])).toContain("cancelled: the character no longer has the mana for Phase Door.");
  });

  it("aims only at the creature the option named, and sends nothing once it is out of sight", () => {
    const w = world({ map: CORRIDOR, player: { sp: 5, maxSp: 5 }, monsters: [{ grid: { x: 5, y: 1 }, race: "cave orc", level: 3 }], spells: [{ name: "Magic Missile", sidx: 0 }] });
    const { p } = planner(w);
    const choice = p.choose(pick("cast_attack"), asked(p.ask(w.view)).context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    const target = vi.spyOn(w.act, "setTargetMonster");
    w.setMonsters([{ id: 9, grid: { x: 6, y: 1 }, race: "snaga", level: 3 }]);
    expect(choice.plan.step(w.view, w.act)).toBeNull();
    expect(target).not.toHaveBeenCalledWith(9);
    expect(w.issued.some((command) => command.code === "cast")).toBe(false);
  });
});

describe("the safety focus an errand plans with", () => {
  function focused(w: ReturnType<typeof world>) {
    return createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, focus: () => SAFETY_GOALS });
  }

  it("offers only what keeps the character alive, leaving the errand's own work out", () => {
    const spec = { map: CORRIDOR, floor: [{ x: 5, y: 1, name: "a Potion of Cure Light Wounds" }], monsters: [{ grid: { x: 6, y: 1 }, race: "cave orc" }] };
    const open = suppliedWorld(spec);
    expect(offered(planner(open).p.ask(open.view))).toEqual(expect.arrayContaining(["fight", "retreat", "fetch", "explore"]));
    const w = suppliedWorld(spec);
    const goals = offered(focused(w).ask(w.view));
    expect(goals).toEqual(expect.arrayContaining(["fight", "retreat"]));
    for (const goal of goals) expect(SAFETY_GOALS.has(goal as never)).toBe(true);
  });

  it("waits rather than exploring when nothing threatens", () => {
    const w = suppliedWorld({ map: CORRIDOR });
    expect(offered(focused(w).ask(w.view))).toEqual(["wait"]);
  });
});

describe("the health share under which escapes are offered", () => {
  it("is lower for a bold persona than a timid one, and higher at the first levels", () => {
    expect(escapeShare(null, 20)).toBe(0.7);
    expect(escapeShare(archetype("berserker"), 20)).toBeLessThan(escapeShare(defaultPersona(), 20));
    expect(escapeShare(defaultPersona(), 20)).toBeLessThan(escapeShare(archetype("coward"), 20));
    expect(escapeShare(defaultPersona(), 2)).toBeGreaterThan(escapeShare(defaultPersona(), 20));
  });
});

describe("town as an errand for a young character", () => {
  it("targets the known damaging cat instead of Farmer Maggot when cornered in town", () => {
    const w = world({ map: ["#####", "##.##", "#.@##", "#####"],
      player: { cls: "Necromancer", depth: 0, level: 1, maxLevel: 1, hp: 3, maxHp: 12 },
      monsters: [{ id: 5, raceIndex: 5, grid: { x: 1, y: 2 }, race: "Farmer Maggot", level: 0 },
        { id: 6, raceIndex: 6, grid: { x: 2, y: 1 }, race: "scrawny cat", level: 0 }],
      monsterRecall: (race) => race === 6 ? "It can claw to hurt (1d1)." : "It has no physical attacks." });
    const { p } = planner(w, true);
    const q = p.ask(w.view);
    if ("handBack" in q) throw new Error(q.handBack);
    expect(q.context.offers.find((offer) => offer.goal === "fight")?.forecast?.endpoint).toBe("kill:6");
    expect(reflexed(q).plan.step(w.view, w.act)).toEqual({ code: "melee", dir: 8 });
  });

  it("holds in town below a level that falls as boldness rises, and never in the dungeon", () => {
    expect(townErrand(defaultPersona(), 0, 1)).toBe(true);
    expect(townErrand(defaultPersona(), 0, 4)).toBe(true);
    expect(townErrand(defaultPersona(), 0, 5)).toBe(false);
    expect(townErrand(defaultPersona(), 1, 1)).toBe(false);
    expect(townErrand(archetype("berserker"), 0, 4)).toBe(false);
    expect(townErrand(archetype("coward"), 0, 6)).toBe(true);
    expect(townErrand(null, 0, 4)).toBe(true);
  });
});

describe("explore that keeps looping on one level", () => {
  const pickExplore = (): Readonly<Record<string, Answer>> => ({ goal: { type: "choice", choice: "explore", confidence: 0.9, probabilities: { explore: 0.9 } } });

  it("keeps reachable exploration after loops instead of refreshing unfinished ground", () => {
    const w = suppliedWorld({ map: ["#######", "#<.@..#", "#.....#", "#...   ", "#######"], player: { cls: "Mage", depth: 1, level: 1, hp: 15, maxHp: 15 }, pack: ["5 Flasks of Oil"] });
    const { p } = planner(w);
    let exploreAfter: string[] | null = null;
    for (let round = 0; round < 12 && exploreAfter === null; round++) {
      const q = asked(p.ask(w.view));
      if (!offered(q).includes("explore")) {
        exploreAfter = offered(q);
        break;
      }
      p.choose(pickExplore(), q.context, w.view);
      w.advance(10);
    }
    expect(exploreAfter).toBeNull();
    expect(offered(p.ask(w.view))).toContain("explore");
    expect(offered(p.ask(w.view))).not.toContain("leave_level");
  });
});

describe("lab stall regressions", () => {
  const stalledMap = ["#######", "#<.@,,#", "###,###", "#######"];
  const stalledPlayer = { cls: "Warrior", depth: 3, maxDepth: 3, level: 4, maxLevel: 4, hp: 53, maxHp: 53 };

  function execute(w: ReturnType<typeof world>, p: ReturnType<typeof createGoalPlanner>, goal: string) {
    const q = p.ask(w.view);
    expect(offered(q)).toContain(goal);
    if ("reflex" in q) return q.plan;
    if ("handBack" in q) throw new Error(q.handBack);
    const choice = p.choose(pick(goal), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    return choice.plan;
  }

  function failProbeAndWait(w: ReturnType<typeof world>, p: ReturnType<typeof createGoalPlanner>) {
    const plan = execute(w, p, "explore");
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 2 });
    expect(p.trigger(w.view, plan)).toContain("refused the walk command");
    for (let i = 0; i < 3; i++) {
      const wait = execute(w, p, "wait");
      expect(wait.step(w.view, w.act)).toEqual({ code: "hold" });
      w.advance(10);
      expect(wait.step(w.view, w.act)).toBeNull();
    }
  }

  it("takes a different plain frontier step after three healthy waits, then uses stairs after the second refusal", () => {
    const w = suppliedWorld({ map: stalledMap, player: stalledPlayer });
    const { p } = planner(w);
    failProbeAndWait(w, p);
    const retry = execute(w, p, "explore");
    expect(retry.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    expect(p.trigger(w.view, retry)).toContain("refused the walk command");
    const stairs = execute(w, p, "leave_level");
    expect(stairs.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
    w.moveTo({ x: 1, y: 1 });
    w.advance(10);
    expect(stairs.step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it.each([true, false])("reads an escape after two failed probes with no staircase, with Deep Descent available %s", (descent) => {
    const w = suppliedWorld({ map: ["#######", "#..@,,#", "###,###", "#######"], player: stalledPlayer });
    const { p } = planner(w);
    failProbeAndWait(w, p);
    const retry = execute(w, p, "explore");
    expect(retry.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    expect(p.trigger(w.view, retry)).toContain("refused the walk command");
    if (descent) w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)", "3 Potions of Cure Light Wounds", "a Scroll of Phase Door", "a Scroll of Deep Descent"]);
    const escape = execute(w, p, "phase");
    const command = escape.step(w.view, w.act);
    expect(command?.code).toBe("read");
    const item = w.view.inventory().find((item) => item.handle === command?.args?.["handle"]);
    expect(item?.name).toContain("Phase Door");
  });

  it("ends quiet waiting after three decisions when no route or escape exists", () => {
    const w = suppliedWorld({ map: ["###", "#@#", "###"], player: stalledPlayer });
    w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    const { p } = planner(w);
    for (let i = 0; i < 3; i++) {
      const wait = execute(w, p, "wait");
      expect(wait.step(w.view, w.act)).toEqual({ code: "hold" });
      w.advance(10);
      expect(wait.step(w.view, w.act)).toBeNull();
    }
    expect(reflexed(p.ask(w.view)).plan.step(w.view, w.act)).not.toBeNull();
  });

  it("does not replace a refused wait with random swings when there is no unseen attacker", () => {
    const w = suppliedWorld({ map: ["###", "#@#", "###"], player: stalledPlayer });
    w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    const { p } = planner(w);
    const wait = execute(w, p, "wait");
    expect(wait.step(w.view, w.act)).toEqual({ code: "hold" });
    expect(p.trigger(w.view, wait)).toContain("refused the hold command");
    expect(offered(p.ask(w.view))).not.toContain("swing_unseen");
  });

  it("takes known down stairs after the persona training minimum", () => {
    const w = suppliedWorld({ map: ["#######", "#>.@,,#", "###,###", "#######"], player: { ...stalledPlayer, level: 5, maxLevel: 5 }, pack: ["6 Flasks of Oil"] });
    const { p } = planner(w);
    const plan = execute(w, p, "descend");
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
    w.moveTo({ x: 1, y: 1 });
    w.advance(10);
    expect(plan.step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it("allows more than three waits while a safe poison timer is recovering", () => {
    const w = suppliedWorld({ map: ["###", "#@#", "###"], player: { ...stalledPlayer, status: { poisoned: 5 } } });
    w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)", "3 Scrolls of Phase Door"]);
    const { p } = planner(w);
    for (let i = 0; i < 5; i++) {
      const wait = execute(w, p, "wait");
      expect(wait.step(w.view, w.act)).toEqual({ code: "hold" });
      w.advance(10);
      expect(wait.step(w.view, w.act)).toBeNull();
    }
  });

  const eye = { grid: { x: 5, y: 2 }, race: "floating eye", level: 1, raceFlags: ["NEVER_MOVE"] };

  it("routes exploration around a floating eye with a frontier beyond it", () => {
    const w = suppliedWorld({ map: ["##########", "#........#", "#.@.....,#", "#........#", "#........#", "##########"], player: { depth: 1, level: 4, hp: 62, maxHp: 62 }, monsters: [eye] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("explore");
    const chosen = p.choose(pick("explore"), q.context, w.view);
    if (!("plan" in chosen)) throw new Error("expected exploration");
    let moved = 0;
    for (let i = 0; i < 12; i++) {
      const command = chosen.plan.step(w.view, w.act);
      if (command === null) break;
      expect(command.code).toBe("walk");
      const direction = DIRECTIONS.find((entry) => entry.key === command.dir)!;
      const next = { x: w.at().x + direction.dx, y: w.at().y + direction.dy };
      expect(steps(next, eye.grid)).toBeGreaterThan(1);
      w.moveTo(next);
      w.advance(10);
      moved += 1;
      if (next.x >= 7) break;
    }
    expect(moved).toBeGreaterThan(0);
    expect(w.at().x).toBeGreaterThanOrEqual(7);
  });

  it("declines a frontier beside an eye that blocks the corridor", () => {
    const w = suppliedWorld({ map: ["#########", "#.@....,#", "#########"], player: { depth: 1, level: 4, hp: 62, maxHp: 62 }, monsters: [{ ...eye, grid: { x: 5, y: 1 } }] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("explore");
  });

  it("steps out of gaze reach before attacking or walking to stairs", () => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#<.@....#", "#.......#", "#########"], player: { depth: 1, level: 4, hp: 62, maxHp: 62 }, monsters: [{ ...eye, grid: { x: 4, y: 2 } }], pack: ["5 Flasks of Oil"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "step_aside" });
    const command = q.plan.step(w.view, w.act);
    expect(command?.code).toBe("walk");
    const direction = DIRECTIONS.find((entry) => entry.key === command?.dir)!;
    expect(steps({ x: w.at().x + direction.dx, y: w.at().y + direction.dy }, { x: 4, y: 2 })).toBeGreaterThan(1);
  });

  it("forces a step away after three lost-action interruptions within twenty actions", () => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"], player: { depth: 1, level: 4, hp: 62, maxHp: 62 }, monsters: [{ grid: { x: 4, y: 2 }, race: "cave lurker", level: 1 }] });
    const { p } = planner(w);
    for (let i = 0; i < 3; i++) {
      const q = asked(p.ask(w.view));
      const chosen = p.choose(pick(i === 0 ? "fight" : "step_aside"), q.context, w.view);
      if (!("plan" in chosen)) throw new Error("expected a plan");
      expect(chosen.plan.step(w.view, w.act)).not.toBeNull();
      w.advance(40);
      expect(p.trigger(w.view, chosen.plan)).toContain("without acting");
    }
    const q = reflexed(p.ask(w.view));
    expect(q.reflex).toContain("repeated lost turns");
    const command = q.plan.step(w.view, w.act);
    expect(command?.code).toBe("walk");
    const direction = DIRECTIONS.find((entry) => entry.key === command?.dir)!;
    expect(steps({ x: w.at().x + direction.dx, y: w.at().y + direction.dy }, { x: 4, y: 2 })).toBeGreaterThan(1);
  });

  const worms = [4, 5, 6].map((x) => ({ grid: { x, y: 2 }, race: "white worm mass", level: 1, hp: 3, maxHp: 3, raceFlags: ["MULTIPLY"] }));

  it("searches away from breeders without an exit and keeps the search running", () => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#,.....,#", "#.......#", "#########"], player: { cls: "Warrior", depth: 1, level: 4, hp: 45, maxHp: 45 }, monsters: worms });
    w.moveTo({ x: 2, y: 2 });
    const { p } = planner(w, true);
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "explore" });
    expect(p.trigger(w.view, q.plan)).toBeNull();
    const command = q.plan.step(w.view, w.act);
    expect(command?.code).toBe("walk");
    const direction = DIRECTIONS.find((entry) => entry.key === command?.dir)!;
    expect(w.at().x + direction.dx).toBeLessThan(w.at().x);
  });

  it("escapes an adjacent breeder when the clearing forecast loses", () => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#,.....,#", "#.......#", "#########"], player: { cls: "Warrior", depth: 1, level: 4, hp: 45, maxHp: 45 }, monsters: [{ ...worms[0]!, grid: { x: 3, y: 2 } }, ...worms.slice(1)], monsterRecall: () => "It can crawl to hurt (1d1)." });
    w.moveTo({ x: 2, y: 2 });
    const p = planner(w).p;
    const q = asked(p.ask(w.view));
    expect(offered(q)).toEqual(expect.arrayContaining(["phase", "retreat"]));
    const choice = p.choose(pick("phase"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected an escape plan");
    expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "read" });
  });

  it("does not suppress a breeder exit as a quiet stair refresh", () => {
    const w = suppliedWorld({ map: ["#########", "#<@....,#", "#########"], player: { cls: "Warrior", depth: 1, level: 4, hp: 45, maxHp: 45 }, monsters: worms.map((monster) => ({ ...monster, grid: { x: monster.grid.x, y: 1 } })) });
    const { p } = planner(w);
    p.ask(w.view);
    w.setMonsters([]);
    expect(offered(p.ask(w.view))).toContain("leave_level");
  });

  it.each(["<", ">"])('holds through dangerous poison on a "%s" stair without fighting or exploring', (stair) => {
    const w = suppliedWorld({ map: ["#######", `#..${stair}..#`, "#######"], player: { cls: "Warrior", depth: 2, level: 4, hp: 4, maxHp: 45, status: { poisoned: 10 } } });
    w.moveTo({ x: 3, y: 1 });
    w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    const { p } = planner(w, true);
    const q = reflexed(p.ask(w.view));
    for (const goal of ["fight", "explore", "rest", "descend", "leave_level"]) expect(offered(q)).not.toContain(goal);
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "hold" });
  });

  it("drinks a carried cure before lethal poison can prompt more travel", () => {
    const w = suppliedWorld({ map: ["#######", "#<@...#", "#######"], player: { depth: 2, level: 4, hp: 4, maxHp: 45, status: { poisoned: 10 } } });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "heal" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("quaff");
  });
});

describe("lab descent and breeder decisions", () => {
  it.each([1, 2, 3, 4])("takes the first prepared down staircase on DL%i", (depth) => {
    const w = suppliedWorld({ map: ["##########", "#<@....>,#", "##########"], player: { cls: "Warrior", depth, maxDepth: depth, level: 6, maxLevel: 6 }, pack: ["a Scroll of Word of Recall"] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "descend" });
    expect(q.reflex).toContain("checked down staircase");
    expect(q.plan.step(w.view, w.act)?.code).toBe("walk");
  });

  it("offers a caster's first staircase with oil and keeps exploration available without it", () => {
    const w = suppliedWorld({ map: ["##########", "#<@....>,#", "##########"], player: { cls: "Mage", depth: 1, level: 3, maxLevel: 3, hp: 20, maxHp: 20 }, pack: ["5 Flasks of Oil"] });
    expect(reflexed(planner(w, true).p.ask(w.view)).answers["goal"]).toMatchObject({ choice: "descend" });
    w.setPack(["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    expect(offered(planner(w, true).p.ask(w.view))).toContain("explore");
    expect(offered(planner(w, true).p.ask(w.view))).not.toContain("descend");
  });

  it("uses the checked shallow route without another readiness answer", () => {
    let time = 0;
    const w = suppliedWorld({ map: ["##########", "#<@....>,#", "##########"], player: { cls: "Warrior", depth: 5, maxDepth: 5, level: 7, maxLevel: 7 }, pack: ["a Scroll of Word of Recall", "6 Flasks of Oil"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, now: () => time });
    expect(reflexed(p.ask(w.view)).answers["goal"]).toMatchObject({ choice: "descend" });
    time += 120000;
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "descend" });
    w.moveTo({ x: 7, y: 1 });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "descend" });
    w.setPlayer({ hp: 47 });
    w.setMonsters([{ grid: { x: 6, y: 1 }, race: "cave orc", asleep: false }]);
    expect(q.plan.step(w.view, w.act)).toBeNull();
    expect(createJourney(w.terrain).stairCommand(w.view, w.act.descend())?.code).toBe("descend");
  });

  it.each([false, true])("saves cures and caps a louse escape answer with observed damage %s", (observed) => {
    const w = suppliedWorld({ map: ["########", "#<@....#", "########"], player: { depth: 3, level: 6, hp: 60, maxHp: 60 }, monsters: [{ grid: { x: 3, y: 1 }, race: "giant white louse", level: 1, raceFlags: ["MULTIPLY"] }], monsterRecall: () => observed ? "It breeds explosively." : "It can bite to hurt (1d1). It breeds explosively." });
    const { p, logged } = planner(w);
    p.ask(w.view);
    w.advance(10);
    w.setPlayer({ hp: 59 });
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("fight");
    expect(offered(q)).not.toContain("heal");
    expect(String(q.request.state["incoming"])).toContain("Up to 1 HP damage");
    const answer = { ...pick("fight"), escape: { type: "noul" as const, p: 0.85 } };
    const chosen = p.choose(answer, q.context, w.view);
    expect(q.context.pack?.gate?.p).toBeLessThan(0.1);
    expect(logged.some((line) => line.includes("escape estimate capped"))).toBe(true);
    if (!("plan" in chosen)) throw new Error("expected a fight");
    expect(chosen.plan.step(w.view, w.act)?.code).not.toBe("quaff");
    w.setPlayer({ hp: 3, status: { poisoned: 4 } });
    expect(offered(p.ask(w.view))).toContain("heal");
  });
});

describe("lab route and poison interruptions", () => {
  it("keeps a checked breeder stair walk past distant breeders and stops for a blocked step", () => {
    const worms = [5, 6, 7].map((x) => ({ grid: { x, y: 1 }, race: "white worm mass", raceFlags: ["MULTIPLY"] }));
    const w = suppliedWorld({ map: ["##########", "#<.@....,#", "##########"], player: { depth: 1, level: 4, hp: 45, maxHp: 45 }, monsters: worms });
    const { p } = planner(w);
    p.ask(w.view);
    w.setMonsters([]);
    const q = asked(p.ask(w.view));
    const chosen = p.choose(pick("leave_level"), q.context, w.view);
    if (!("plan" in chosen)) throw new Error("expected stairs");
    expect(chosen.plan.label).toBe("take the stairs up");
    expect(chosen.plan.step(w.view, w.act)).toMatchObject({ code: "walk", dir: 4 });
    w.moveTo({ x: 2, y: 1 });
    w.advance(10);
    w.setMonsters(worms);
    expect(p.trigger(w.view, chosen.plan)).toBeNull();
    expect(chosen.plan.step(w.view, w.act)).toMatchObject({ code: "walk", dir: 4 });
    w.setMonsters([...worms, { grid: { x: 1, y: 1 }, race: "soldier", level: 10 }]);
    expect(p.trigger(w.view, chosen.plan)).toContain("no unblocked known route reaches the staircase");
    expect(w.view.player().depth).toBe(1);
  });

  it("walks away from a stationary attacker while poisoned without a cure", () => {
    const w = suppliedWorld({ map: ["########", "#......#", "#..@...#", "#......#", "########"], player: { depth: 2, level: 4, hp: 4, maxHp: 45, status: { poisoned: 10 } }, monsters: [{ grid: { x: 4, y: 2 }, race: "green jelly", level: 2, raceFlags: ["NEVER_MOVE"] }], monsterRecall: () => "It can touch to poison (1d2)." });
    w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "step_aside" });
    const command = q.plan.step(w.view, w.act);
    expect(command?.code).toBe("walk");
    const direction = DIRECTIONS.find((entry) => entry.key === command?.dir)!;
    expect(steps({ x: w.at().x + direction.dx, y: w.at().y + direction.dy }, { x: 4, y: 2 })).toBeGreaterThan(1);
  });

  it("keeps stairs paths outside a floating eye's reach", () => {
    const w = suppliedWorld({ map: ["#########", "#<@....>#", "#########"], player: { depth: 1, level: 6, hp: 62, maxHp: 62 }, monsters: [{ grid: { x: 5, y: 1 }, race: "floating eye", raceFlags: ["NEVER_MOVE"] }], pack: ["6 Flasks of Oil"] });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("descend");
    w.setPlayer({ objectFlags: ["FREE_ACT"] });
    w.setMonsters([]);
    expect(offered(planner(w).p.ask(w.view))).toContain("descend");
  });
});

it("drinks the carried antidote before a cheaper wound potion while poisoned", () => {
  const w = world({ map: ["#######", "#<@...#", "#######"], player: { depth: 2, level: 4, hp: 4, maxHp: 45, status: { poisoned: 10 } },
    pack: ["a Potion of Cure Light Wounds", "a Potion of Neutralize Poison"] });
  const q = reflexed(planner(w, true).p.ask(w.view));
  expect(q.answers["goal"]).toMatchObject({ choice: "heal" });
  expect(q.plan.step(w.view, w.act)).toEqual({ code: "quaff", args: { handle: 2 } });
});

describe("early lab survival", () => {
  it("lets persona appetite distinguish a survivable duel from an exchange to leave", () => {
    const decisions = [archetype("coward"), archetype("diver")].map((persona) => {
      const w = suppliedWorld({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
        player: { depth: 1, level: 5, maxLevel: 5, hp: 40, maxHp: 40, blows: 100, toDam: 2 },
        worn: ["a Dagger (1d4) (+0,+0)"],
        monsters: [{ grid: { x: 4, y: 2 }, race: "kobold", level: 1,
          knownCombat: { blows: [], averageHp: 4, health: "unhurt", status: [], spellFrequency: null, innateFrequency: null } }],
        monsterRecall: () => "It can hit to hurt (1d4)." });
      const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona, log: () => {}, chaos: false });
      const q = reflexed(p.rules!(w.view, "duel"));
      return q.answers["goal"]?.type === "choice" ? q.answers["goal"].choice : null;
    });
    expect(decisions[0]).not.toBe("fight");
    expect(decisions[1]).toBe("fight");
  });

  it.each(["mean-looking mercenary", "battle-scarred veteran"])("walks away from an adjacent %s with unknown blows on a young town errand", (race) => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
      player: { depth: 0, cls: "Mage", level: 1, maxLevel: 1, hp: 12, maxHp: 12 },
      monsters: [{ grid: { x: 4, y: 2 }, race, glyph: "p", level: 0, hp: 40, maxHp: 40 }] });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(["retreat", "phase", "teleport"]).toContain(q.answers["goal"]?.type === "choice" ? q.answers["goal"].choice : null);
  });

  it.each(["Grip", "Fang"])("retains an escape from %s and its pack instead of an uncertain losing melee", (race) => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
      player: { depth: 1, cls: "Warrior", level: 1, maxLevel: 1, hp: 12, maxHp: 12 },
      monsters: [{ grid: { x: 4, y: 2 }, race, level: 2, hp: 30, maxHp: 30, speed: 120, raceFlags: ["UNIQUE"] },
        { grid: { x: 4, y: 3 }, race: "wild dog", level: 2, hp: 20, maxHp: 20 }],
      monsterRecall: () => "It can bite to hurt (1d4)." });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(["retreat", "phase", "teleport"]).toContain(q.answers["goal"]?.type === "choice" ? q.answers["goal"].choice : null);
  });


  it.each([
    ["metallic red centipede", 1, 2, 13], ["soldier", 4, 11, 32], ["kobold", 3, 4, 21],
    ["Fang, Farmer Maggot's Dog", 1, 3, 12], ["Grip, Farmer Maggot's Dog", 3, 7, 22],
    ["Grip, Farmer Maggot's Dog", 2, 8, 25],
  ] as const)("keeps oil available against %s at level %i with %i of %i HP", (race, level, hp, maxHp) => {
    const w = suppliedWorld({ map: ["#######", "#.@...#", "#######"], player: { cls: "Warrior", depth: 1, level, maxLevel: level, hp, maxHp, blows: 200, toDam: 3 },
      worn: ["a Dagger (1d4) (+0,+0)", "a Wooden Torch (5000 turns)"], pack: ["3 Flasks of Oil"],
      monsters: [{ grid: { x: 3, y: 1 }, race, hp: 30, maxHp: 30, level: 1 }], monsterRecall: () => "It can hit to hurt (1d4)." });
    expect(offered(planner(w).p.ask(w.view))).toContain("throw_oil");
  });

  it.each(["grey mold", "floating eye"])("avoids melee and keeps distance two from a stationary %s", (race) => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#.@.....#", "#.......#", "#########"], player: { depth: 1, level: 1, maxLevel: 1, hp: 16, maxHp: 16 },
      monsters: [{ grid: { x: 3, y: 2 }, race, raceFlags: ["NEVER_MOVE"] }], monsterRecall: () => "It can hit to hurt (1d4)." });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(offered(q)).not.toContain("fight");
    expect(q.answers["goal"]).toMatchObject({ choice: "step_aside" });
    const command = q.plan.step(w.view, w.act);
    const dir = DIRECTIONS.find((entry) => entry.key === command?.dir)!;
    expect(command?.code).toBe("walk");
    expect(steps({ x: w.at().x + dir.dx, y: w.at().y + dir.dy }, { x: 3, y: 2 })).toBeGreaterThanOrEqual(2);
  });

  it("uses the timed floor to descend from a staircase with a cure and an escape", () => {
    const w = suppliedWorld({ map: ["########", "#<@...>#", "########"], player: { cls: "Warrior", depth: 1, level: 3, maxLevel: 3, hp: 18, maxHp: 18 } });
    w.setPack(["a Potion of Cure Light Wounds", "a Scroll of Phase Door", "5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    w.moveTo({ x: 6, y: 1 });
    let time = 0;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, now: () => time });
    p.ask(w.view);
    time = 180000;
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "descend" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it("keeps a survivable route to nearby up stairs while wounded", () => {
    const w = suppliedWorld({ map: ["########", "#<@....#", "########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 17, maxHp: 32 },
      monsters: [{ grid: { x: 3, y: 1 }, race: "soldier", level: 5, speed: 110 }], monsterRecall: () => "It can hit to hurt (1d4)." });
    w.setPack(["5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    const p = planner(w).p;
    const q = asked(p.ask(w.view));
    expect(offered(q)).toContain("leave_level");
    const choice = p.choose(pick("leave_level"), q.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a stair escape");
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
    w.moveTo({ x: 1, y: 1 });
    w.advance(10);
    expect(choice.plan.step(w.view, w.act)).toEqual({ code: "ascend" });
  });

  it.each([true, false])("rechecks a stair escape after a cure when the route remains viable %s", (viable) => {
    const monster = { grid: { x: 3, y: 1 }, race: "soldier", level: 5, speed: 110 };
    const w = suppliedWorld({ map: ["########", "#<@....#", "########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 17, maxHp: 32 },
      monsters: [monster], monsterRecall: () => "It can hit to hurt (1d4).", pack: ["a Potion of Cure Light Wounds"] });
    const p = planner(w).p;
    const before = asked(p.ask(w.view));
    expect(offered(before)).toContain("leave_level");
    w.setPlayer({ hp: viable ? 22 : 2 });
    w.setPack([]);
    w.advance(10);
    const after = asked(p.ask(w.view));
    const choice = p.choose(pick("leave_level"), after.context, w.view);
    if (!("plan" in choice)) throw new Error("expected a plan");
    if (viable) {
      expect(offered(after)).toContain("leave_level");
      expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
    } else {
      expect(choice.plan.label).not.toBe("take the stairs up");
    }
  });

  it("takes the up stairs underfoot before fighting a fast unique", () => {
    const w = suppliedWorld({ map: ["########", "#<@...>#", "########"], player: { depth: 1, level: 4, maxLevel: 4, hp: 11, maxHp: 32 },
      monsters: [{ grid: { x: 2, y: 1 }, race: "Grip, Farmer Maggot's Dog", level: 2, speed: 120, raceFlags: ["UNIQUE"] }] });
    w.moveTo({ x: 1, y: 1 });
    const q = reflexed(planner(w, true).p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "leave_level" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "ascend" });
  });
});

describe("immediate shallow dives", () => {
  it("interrupts exploration for a seen down staircase and dives before hunting or training", () => {
    const w = world({ map: ["########", "#<@..>,#", "########"], player: { cls: "Mage", depth: 1, level: 3, maxLevel: 3, hp: 12, maxHp: 12, gold: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["a Scroll of Phase Door", "2 Potions of Cure Light Wounds", "5 Flasks of Oil", "5 Rations of Food", "a Wooden Torch (5000 turns)"] });
    const p = planner(w, true).p;
    expect(p.trigger(w.view, { label: "explore", step: () => null })).toContain("down staircase");
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "descend" });
    w.moveTo({ x: 5, y: 1 });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it("keeps weak novice offense behind the training minimum", () => {
    const w = world({ map: ["########", "#<@..>,#", "########"], player: { cls: "Mage", depth: 1, level: 1, maxLevel: 1, hp: 12, maxHp: 12, gold: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Rations of Food", "2 Wooden Torches (5000 turns)"] });
    const logs: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (line) => logs.push(line), reflex: true });
    w.setPack(["2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    p.ask(w.view);
    w.advance(2000);
    for (let i = 0; i < 5; i += 1) {
      const next = p.ask(w.view);
      expect(offered(next)).toContain("explore");
      expect(offered(next)).not.toContain("descend");
      w.advance(10);
    }
    w.setPack(["5 Flasks of Oil", "2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "5 Rations of Food", "2 Wooden Torches (5000 turns)"]);
    w.setPlayer({ level: 3, maxLevel: 3, hp: 20, maxHp: 20 });
    expect(offered(p.ask(w.view))).toEqual(["descend"]);
    expect(logs.filter((line) => line.includes("nothing to offer"))).toHaveLength(0);
    expect(logs.filter((line) => line.includes("widens its choices"))).toHaveLength(0);
  });
});

it("keeps exploring when a known shallow down staircase has no remembered route", () => {
  const w = world({ map: ["##########", "#<@..,#>##", "##########"], player: { cls: "Mage", depth: 1, level: 1, maxLevel: 1, hp: 12, maxHp: 12 }, worn: ["a Wooden Torch (5000 turns)"], pack: ["5 Flasks of Oil", "5 Rations of Food", "a Wooden Torch (5000 turns)"] });
  expect(planner(w, true).p.trigger(w.view, { label: "explore", step: () => null })).toBeNull();
});

describe("shallow dive regressions", () => {
  function necromancer(depth = 1, hp = 32) {
    return world({ map: ["########", "#<@..>,#", "########"], player: { cls: "Necromancer", classFlags: ["UNLIGHT"], light: 0, depth, level: 6, maxLevel: 6, hp, maxHp: 40, sp: 1, maxSp: 1 }, spells: [{ name: "Nether Bolt", sidx: 0 }, { name: "Phase Door", sidx: 2, fail: 0, mana: 0 }, { name: "Magic Missile", sidx: 1, learned: false }], pack: ["2 Rations of Food", "Magic for Beginners", "2 Potions of Cure Light Wounds"] });
  }

  it.each([1, 2, 3, 4])("dives on DL%i before learning a spell with reflexes disabled", (depth) => {
    const w = necromancer(depth);
    if (depth >= 3) w.setPack(["4 Rations of Food", "2 Potions of Cure Light Wounds", "a Scroll of Phase Door", "Magic for Beginners", "a Potion of Neutralize Poison"]);
    const logs: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, reflex: false, log: (line) => logs.push(line) });
    const q = reflexed(p.ask(w.view));
    expect(offered(q)).toEqual(["descend"]);
    expect(q.answers["goal"]).toMatchObject({ choice: "descend" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 5, y: 1 });
    w.advance(10);
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "descend" });
    expect(logs.some((line) => line.startsWith("dive check:"))).toBe(false);
  });

  it("logs every shallow dive condition once per minute and separately by depth", () => {
    const w = necromancer(1, 31);
    const logs: string[] = [];
    let time = 0;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (line) => logs.push(line), now: () => time });
    p.ask(w.view);
    p.ask(w.view);
    time = 59999;
    p.ask(w.view);
    let checks = logs.filter((line) => line.startsWith("dive check:"));
    expect(checks).toHaveLength(1);
    for (const value of ["ranged true", "hp===maxHp false", "hp>=80percent false", "caster attack true", "cures plus escapes 4>=2", "maxHp 40>=10", "tripLight true", "food 2>=2", "hungry false", "stair reachable true", "route checked true"]) expect(checks[0]).toContain(value);
    time = 60000;
    p.ask(w.view);
    w.advance(10);
    w.setPlayer({ depth: 2 });
    p.ask(w.view);
    w.setPlayer({ depth: 1 });
    p.ask(w.view);
    checks = logs.filter((line) => line.startsWith("dive check:"));
    expect(checks).toHaveLength(3);
  });

  it("logs the dive checks when an immediate step out of reach takes priority", () => {
    const w = necromancer();
    w.setMonsters([{ grid: { x: 3, y: 1 }, race: "floating eye", raceFlags: ["NEVER_MOVE"] }]);
    const logs: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (line) => logs.push(line) });
    expect(reflexed(p.ask(w.view)).answers["goal"]).toMatchObject({ choice: "step_aside" });
    expect(logs.filter((line) => line.startsWith("dive check:"))).toHaveLength(1);
  });

  it("logs an unchecked route when a known down staircase is disconnected", () => {
    const w = world({ map: ["##########", "#<@..,#>##", "##########"], player: { cls: "Necromancer", classFlags: ["UNLIGHT"], light: 0, depth: 1, hp: 20, maxHp: 20, sp: 1 }, spells: [{ name: "Nether Bolt", sidx: 0 }], pack: ["2 Rations of Food"] });
    const logs: string[] = [];
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (line) => logs.push(line) });
    expect(offered(p.ask(w.view))).not.toContain("descend");
    expect(logs.find((line) => line.startsWith("dive check:"))).toContain("stair reachable false, route checked false");
  });

  it.each([28, 30])("keeps recovery at 70 percent HP and advances above it after descending: %i HP", (hp) => {
    const w = necromancer(1, 40);
    w.moveTo({ x: 5, y: 1 });
    const p = planner(w, true).p;
    const down = reflexed(p.ask(w.view));
    expect(down.plan.step(w.view, w.act)).toEqual({ code: "descend" });
    w.advance(10);
    w.setPlayer({ depth: 2, hp });
    w.moveTo({ x: 2, y: 1 });
    const next = p.ask(w.view);
    expect(offered(next).includes("rest")).toBe(hp === 28);
    expect(offered(next)).not.toContain("wait");
  });

  it("counts issued commands and elapsed minutes separately for each departed level", () => {
    const w = necromancer(1, 40);
    w.moveTo({ x: 5, y: 1 });
    const logs: string[] = [];
    let time = 0;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: (line) => logs.push(line), now: () => time });
    const down = reflexed(p.ask(w.view));
    expect(down.plan.step(w.view, w.act)).toEqual({ code: "descend" });
    time = 120000;
    w.advance(10);
    w.setPlayer({ depth: 2 });
    const next = reflexed(p.ask(w.view));
    p.ask(w.view);
    expect(next.plan.step(w.view, w.act)).toEqual({ code: "descend" });
    time = 180000;
    w.advance(10);
    w.setPlayer({ depth: 3 });
    p.trigger(w.view, next.plan);
    expect(logs.filter((line) => line.startsWith("level summary:"))).toEqual([
      "level summary: depth 1, commands 1, minutes 2.0",
      "level summary: depth 2, commands 1, minutes 1.0",
    ]);
  });
});

describe("shared early dive policy", () => {
  it.each([false, true])("allows progression despite a stale supply wish with reflexes %s", (reflex) => {
    const w = suppliedWorld({ map: ["########", "#.@..>,#", "########"], player: { cls: "Warrior", depth: 10, level: 15, maxLevel: 15, light: 2, objectFlags: ["SEE_INVIS"] }, pack: ["5 Flasks of Oil"] });
    w.setPack(["5 Flasks of Oil", "2 Rations of Food", "3 Scrolls of Phase Door", "2 Wooden Torches (5000 turns)"]);
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, reflex, log: () => {} });
    p.ask(w.view);
    w.setPlayer({ depth: 1, level: 3, maxLevel: 3, hp: 20, maxHp: 20 });
    w.advance(10);
    const interrupt = p.trigger(w.view, { label: "explore", step: () => null });
    if (reflex) expect(interrupt).toContain("down staircase");
    else expect(interrupt).toBeNull();
    const next = p.ask(w.view);
    expect(offered(next)).toContain("descend");
    
    const choice = "reflex" in next ? next : "request" in next ? p.choose(pick("descend"), next.context, w.view) : null;
    expect(choice !== null && "plan" in choice ? choice.plan.step(w.view, w.act)?.code : null).toBe("walk");
  });

  it.each([false, true])("prioritizes a safe known descent through the persona assessment with reflexes %s", (reflex) => {
    let time = 0;
    const w = suppliedWorld({ map: ["########", "#<@..>,#", "########"], player: { cls: "Warrior", depth: 5, maxDepth: 5, level: 10, maxLevel: 10, hp: 100, maxHp: 100 }, pack: ["6 Flasks of Oil"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, reflex, log: () => {}, persona: archetype("coward"), now: () => time });
    p.ask(w.view);
    if (!reflex) expect(p.trigger(w.view, { label: "explore", step: () => null })).toBeNull();
    time = 600001;
    expect(p.trigger(w.view, { label: "explore", step: () => null })).toContain("down staircase");
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "descend" });
    expect(q.context.offers).toHaveLength(1);
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.moveTo({ x: 5, y: 1 });
    w.advance(10);
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "descend" });
    w.setPlayer({ depth: 6 });
    expect(q.plan.step(w.view, w.act)).toBeNull();
  });

  it.each(["Warrior", "Blackguard", "Rogue", "Priest", "Druid", "Paladin", "Ranger", "Mage", "Necromancer"])("takes checked stairs through DL10 for a prepared %s", (cls) => {
    const w = suppliedWorld({ map: ["########", "#<@..>,#", "########"], player: { cls, depth: 1, level: 15, maxLevel: 15, hp: 100, maxHp: 100, light: 2, objectFlags: ["SEE_INVIS"] }, pack: ["5 Flasks of Oil", "a Scroll of Word of Recall", "3 Potions of Cure Critical Wounds", "2 Scrolls of Teleportation"] });
    const persona = defaultPersona();
    persona.sliders.ambition = 100;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona, reflex: false, log: () => {} });
    for (let depth = 1; depth < 10; depth += 1) {
      const q = reflexed(p.ask(w.view));
      expect(q.answers["goal"]).toMatchObject({ choice: "descend" });
      expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
      w.moveTo({ x: 5, y: 1 });
      w.advance(10);
      expect(q.plan.step(w.view, w.act)).toEqual({ code: "descend" });
      w.setPlayer({ depth: depth + 1, maxDepth: depth + 1 });
      expect(q.plan.step(w.view, w.act)).toBeNull();
      w.moveTo({ x: 1, y: 1 });
      w.advance(10);
    }
    expect(w.view.player().depth).toBe(10);
  });

  it("reads Deep Descent when its destination is prepared and no stair is known", () => {
    const w = suppliedWorld({ map: CORRIDOR, player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 15, maxLevel: 15 }, pack: ["a Scroll of Deep Descent", "a Scroll of Word of Recall"] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, reflex: false, log: () => {} });
    const q = reflexed(p.ask(w.view));
    expect(q.answers["goal"]).toMatchObject({ choice: "deep_descent" });
    expect(q.plan.step(w.view, w.act)).toEqual({ code: "read", args: { handle: 1 } });
    w.advance(10);
    expect(offered(p.ask(w.view))).not.toContain("deep_descent");
  });

  it("keeps exploration running beside an unreachable down staircase", () => {
    const w = suppliedWorld({ map: ["##########", "#<@..,#>##", "##########"], player: { level: 15, maxLevel: 15 } });
    const p = planner(w, true).p;
    expect(p.trigger(w.view, { label: "explore", step: () => null })).toBeNull();
    expect(offered(p.ask(w.view))).not.toContain("descend");
  });
});

describe("bundle B progress regressions", () => {
  it.each([[1, 13], [5, 49]])("routes past a grey mold without local delays at level %i with %i HP", (level, hp) => {
    const w = suppliedWorld({ map: ["############", "#..........#", "#.@.......,#", "#..........#", "#..........#", "#..........#", "############"], player: { depth: 3, level, maxLevel: level, hp, maxHp: hp }, monsters: [{ grid: { x: 4, y: 2 }, race: "grey mold", hp: 28, maxHp: 28, raceFlags: ["NEVER_MOVE"] }], monsterRecall: () => "It can hit to hurt (1d4) and hit to hurt (1d4)." });
    const { p } = planner(w, true);
    const q = p.ask(w.view);
    expect(offered(q)).toContain("explore");
    const choice = "reflex" in q ? q : p.choose(pick("explore"), asked(q).context, w.view);
    if (!("plan" in choice)) throw new Error("expected exploration");
    for (let i = 0; i < 16 && w.at().x < 9; i += 1) {
      const command = choice.plan.step(w.view, w.act);
      if (command === null) break;
      expect(command.code).toBe("walk");
      const direction = DIRECTIONS.find((dir) => dir.key === command.dir)!;
      const next = { x: w.at().x + direction.dx, y: w.at().y + direction.dy };
      expect(next).not.toEqual({ x: 4, y: 2 });
      if (hp === 13) expect(steps(next, { x: 4, y: 2 })).toBeGreaterThan(1);
      w.moveTo(next);
      w.advance(10);
    }
    expect(w.at().x).toBeGreaterThanOrEqual(9);
  });

  it.each([false, true])("remembers a refused wearable across movement and watchdog recovery, time spent %s", (spent) => {
    const w = suppliedWorld({ map: ["#########", "#.@....,#", "#########"], pack: ["a Cloak [1,+0]"] });
    const before = w.view.player();
    const view: AgentView = { ...w.view, equipment: () => w.view.equipment().map((item) => item === null ? null : { ...item, timeout: item.timeout - w.view.turn() }), simulateLoadout: () => ({ before: { player: before, equipment: w.view.equipment(), stats: { resists: [], resistElements: [] } }, after: { player: { ...before, ac: before.ac + 6 }, equipment: w.view.equipment(), stats: { resists: [], resistElements: [] } }, delta: { ac: 6, toH: 0, toD: 0, blows: 0, shots: 0, speed: 0, maxHp: 0, maxSp: 0, light: 0, resists: [] }, placements: [{ slot: 0, worn: w.view.inventory()[0], displaced: null }], unresolved: [] } as unknown as LoadoutSimulation) };
    let time = 0;
    const persona = defaultPersona();
    persona.sliders.curiosity = 90;
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: true, persona, chaos: false, now: () => time });
    p.watchdog!(view, true);
    const first = reflexed(p.ask(view));
    expect(first.plan.step(view, w.act)?.code).toBe("wield");
    if (spent) w.advance(10);
    first.plan.step(view, w.act);
    w.moveTo({ x: 3, y: 1 });
    w.advance(100);
    time = 60000;
    expect(p.watchdog!(view, true)).not.toBeNull();
    expect(offered(p.ask(view))).not.toContain("wear");
    const stale = p.choose(pick("wear"), first.context, view);
    if (!("plan" in stale)) throw new Error("expected a refused plan");
    expect(stale.plan.step(view, w.act)).toBeNull();
    w.setPlayer({ depth: 2 });
    expect(offered(p.ask(view))).toContain("wear");
  });

  it.each([false, true])("remembers refused pickups across a walk away and back, time spent %s", (spent) => {
    const w = suppliedWorld({ map: ["#########", "#.@....,#", "#########"], floor: [{ x: 2, y: 1, name: "a Potion of Cure Light Wounds" }] });
    const { p } = planner(w);
    const q = asked(p.ask(w.view));
    const chosen = p.choose(pick("pick_up"), q.context, w.view);
    if (!("plan" in chosen)) throw new Error("expected pickup");
    expect(chosen.plan.step(w.view, w.act)?.code).toBe("pickup");
    if (spent) w.advance(10);
    chosen.plan.step(w.view, w.act);
    w.moveTo({ x: 3, y: 1 });
    w.advance(100);
    expect(offered(p.ask(w.view))).not.toContain("fetch");
    w.moveTo({ x: 2, y: 1 });
    w.advance(100);
    expect(offered(p.ask(w.view))).not.toContain("pick_up");
  });

  it("forces exploration beyond recent positions before the watchdog deadline", () => {
    const w = suppliedWorld({ map: ["############", "# .@...... #", "############"], player: { level: 12, maxLevel: 12 } });
    const { p } = planner(w);
    let q = p.ask(w.view);
    for (let i = 0; i < 100; i += 1) {
      w.moveTo({ x: 3 + i % 2, y: 1 });
      w.advance(10);
      q = p.ask(w.view);
    }
    const forced = reflexed(q);
    expect(forced.reflex).toContain("Exploration pressure");
    expect(forced.answers["goal"]).toMatchObject({ choice: "explore" });
    expect(forced.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    w.setPlayer({ hp: 10 });
    w.advance(10);
    expect(offered(p.ask(w.view))).not.toContain("explore");
  });
});

describe("corpus death forecast regressions", () => {
  it.each(["crow", "soldier", "kobold archer", "battle-scarred veteran", "scruffy little dog"])("rejects a losing healing exchange with a fast %s when an escape remains", (race) => {
    const w = suppliedWorld({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"], player: { depth: race.includes("veteran") || race.includes("dog") ? 0 : 1, level: 1, maxLevel: 1, hp: 13, maxHp: 13, toDam: 0, blows: 100 },
      worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ grid: { x: 4, y: 2 }, race, speed: 120, hp: 30, maxHp: 30 }], monsterRecall: () => "It can hit to hurt (1d4)." });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: true });
    const q = p.rules!(w.view, "compare the fight with an escape");
    if (!("context" in q)) throw new Error("expected a survival decision");
    const choices = q.context.offers;
    expect(choices.some((offer) => ["phase", "cast_escape", "teleport", "retreat", "break_sight"].includes(offer.goal) && offer.forecast?.viable === true)).toBe(true);
    expect("answers" in q ? q.answers["goal"] : undefined).not.toMatchObject({ choice: "heal" });
    expect("answers" in q ? q.answers["goal"] : undefined).not.toMatchObject({ choice: "fight" });
  });
});

it("keeps exploration pressure in compact context and discounts a local wait", () => {
  const w = suppliedWorld({ map: ["############", "# .@...... #", "############"], player: { level: 12, maxLevel: 12 } });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, stateTokens: 1024 });
  let q = p.ask(w.view);
  for (let i = 0; i < 40; i += 1) { w.advance(10); q = p.ask(w.view); }
  const question = asked(q);
  expect(question.request.state["exploration_pressure"]).toContain("no new ground for 40 decisions");
  expect(question.request.state["tactical"]).toBeDefined();
  const selected = p.choose({ goal: { type: "choice", choice: "wait", confidence: 1, probabilities: { wait: 0.9, explore: 0.1 } } }, question.context, w.view);
  if (!("plan" in selected)) throw new Error("expected exploration");
  expect(selected.plan.label).toBe("explore");
});

it("lets a careless town character take seen stairs before optional preparation", () => {
  const w = world({ map: ["######", "#@..>#", "######"], player: { depth: 0, maxDepth: 0, level: 1, maxLevel: 1 }, worn: ["a Wooden Torch (5000 turns)"] });
  const careless = defaultPersona();
  careless.sliders.impulsiveness = 100;
  careless.sliders.selfpreservation = 0;
  careless.sliders.patience = 0;
  careless.quirks.forgetful = { on: true, strength: 100 };
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: careless, log: () => {} });
  const q = reflexed(p.ask(w.view));
  expect(q.answers["goal"]).toMatchObject({ choice: "descend" });
  expect(q.plan.step(w.view, w.act)?.code).toBe("walk");
  const careful = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: archetype("coward"), log: () => {} }).ask(w.view);
  expect("context" in careful ? careful.context.offers.find((offer) => offer.goal === "descend")?.criteria : "").toContain("Earn gold");
});


describe("wounded contact survival contracts", () => {
  it.each([8, 4, 2, 3])("takes a safer step from a same-speed human at %i HP", (hp) => {
    const w = world({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
      player: { depth: 2, level: 2, maxLevel: 2, hp, maxHp: 16, status: { afraid: hp === 3 ? 5 : 0 } },
      monsters: [{ grid: { x: 4, y: 2 }, race: "soldier", glyph: "p", level: 2, speed: 110 }] });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, chaos: false });
    const q = reflexed(p.rules!(w.view, "wounded"));
    expect(q.answers["goal"]).toMatchObject({ choice: "retreat" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("walk");
  });

  it("uses a cure that enables a winning fight when movement cannot escape", () => {
    const w = world({ map: ["#####", "#@p##", "#####"],
      player: { depth: 2, level: 3, maxLevel: 3, hp: 4, maxHp: 16, blows: 200, toDam: 10 },
      worn: ["a Dagger (1d4) (+0,+0)"], pack: ["a Potion of Cure Light Wounds"],
      monsters: [{ grid: { x: 2, y: 1 }, race: "soldier", glyph: "p", level: 2, hp: 20, maxHp: 20 }],
      monsterRecall: () => "It can hit to hurt (1d5)." });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, chaos: false });
    const q = reflexed(p.rules!(w.view, "wounded"));
    expect(q.answers["goal"]).toMatchObject({ choice: "heal" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("quaff");
  });
});


it("uses Phase Door before repeating an exposed retreat against a pursuer", () => {
  const w = world({ map: ["###########", "#.........#", "#..@......#", "#.........#", "###########"],
    player: { depth: 2, level: 2, maxLevel: 2, hp: 8, maxHp: 16 }, pack: ["a Scroll of Phase Door"],
    monsters: [{ grid: { x: 4, y: 2 }, race: "soldier", glyph: "p", level: 2, speed: 110 }] });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
  const q = reflexed(p.rules!(w.view, "preserve escape"));
  expect(q.answers["goal"]).toMatchObject({ choice: "phase" });
  expect(q.plan.step(w.view, w.act)?.code).toBe("read");
});

it("executes an offered poisoned stair retreat away from a stationary attacker", () => {
  const w = suppliedWorld({ map: ["######", "#<...#", "######"], player: { depth: 2, level: 4, hp: 20, maxHp: 30, status: { poisoned: 1 } },
    monsters: [{ grid: { x: 2, y: 1 }, race: "yellow jelly", raceFlags: ["NEVER_MOVE"], level: 2 }], monsterRecall: () => "It can touch to hurt (1d4)." });
  w.moveTo({ x: 1, y: 1 });
  Object.assign(w.view, { apiVersion: "2.0.0" });
  const { p } = planner(w);
  const q = asked(p.ask(w.view));
  expect(offered(q)).toContain("retreat");
  const choice = p.choose(pick("retreat"), q.context, w.view);
  if (!("plan" in choice)) throw new Error(choice.handBack);
  expect(choice.plan.step(w.view, w.act)).toEqual({ code: "ascend" });
});


it.each([1, 6])("withholds an unprepared Deep Descent escape from DL%i", (depth) => {
  const w = suppliedWorld({ map: ["#############", "#.@........p#", "#############"],
    player: { cls: "Warrior", depth, maxDepth: depth, level: 3, maxLevel: 3, hp: 35, maxHp: 35 },
    pack: ["a Scroll of Deep Descent"], monsters: [{ grid: { x: 11, y: 1 }, race: "soldier", glyph: "p", level: 2 }] });
  expect(offered(planner(w).p.ask(w.view))).not.toContain("deep_descent");
});


it("prices contact during the full Deep Descent delay", () => {
  const w = suppliedWorld({ map: ["############", "#.@......p.#", "############"],
    player: { cls: "Warrior", depth: 1, maxDepth: 1, level: 15, maxLevel: 15 }, pack: ["a Scroll of Deep Descent"],
    monsters: [{ grid: { x: 9, y: 1 }, race: "soldier", glyph: "p", level: 2 }], monsterRecall: () => "It can hit to hurt (4d20)." });
  expect(offered(planner(w).p.ask(w.view))).not.toContain("deep_descent");
});


it("executes an actionable healing return before exploring more of DL2", () => {
  const w = world({ map: ["#########", "#<.@...,#", "#########"],
    player: { cls: "Priest", depth: 2, level: 6, maxLevel: 6, hp: 60, maxHp: 60, gold: 300 },
    pack: ["5 Rations of Food"], worn: ["a Wooden Torch (5000 turns)"] });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
  const q = reflexed(p.rules!(w.view, "restock"));
  expect(q.answers["goal"]).toMatchObject({ choice: "leave_level" });
  expect(q.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
  w.moveTo({ x: 1, y: 1 });
  w.advance(20);
  expect(q.plan.step(w.view, w.act)?.code).toBe("ascend");
});

it("uses carried Recall for a committed return with a long walk to the up stairs", () => {
  const row = "#<" + ".".repeat(50) + "@..,#";
  const w = world({ map: ["#".repeat(row.length), row, "#".repeat(row.length)],
    player: { cls: "Priest", depth: 2, level: 6, maxLevel: 6, hp: 60, maxHp: 60, gold: 300 },
    pack: ["5 Rations of Food", "a Scroll of Word of Recall"], worn: ["a Wooden Torch (5000 turns)"] });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
  const q = reflexed(p.rules!(w.view, "restock"));
  expect(q.answers["goal"]).toMatchObject({ choice: "recall_town" });
  expect(q.plan.step(w.view, w.act)?.code).toBe("read");
});


it.each([[35, 100], [18, 110]])("backs away from the soldier and eye at %i HP and speed %i", (hp, speed) => {
  const w = world({ map: ["#########", "#.......#", "#...@...#", "#.......#", "#.......#", "#########"],
    player: { cls: "Priest", depth: 2, level: 6, maxLevel: 6, hp, maxHp: 60, speed },
    monsters: [
      { grid: { x: 3, y: 1 }, race: "radiation eye", raceIndex: 1, level: 3, spellFlags: ["DRAIN_MANA"], knownSpellFlags: ["DRAIN_MANA"] },
      { grid: { x: 5, y: 3 }, race: "soldier", raceIndex: 2, glyph: "p", level: 2 },
    ], monsterRecall: (index) => index === 1 ? "It can gaze to reduce strength (1d6). It may cast spells which drain mana." : "It can hit to hurt (1d7) and hit to hurt (1d7)." });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
  const q = p.rules!(w.view, "losing contact");
  expect(offered(q)).toContain("retreat");
  expect("handBack" in q ? undefined : q.plan?.step(w.view, w.act)?.code).toBe("walk");
});


describe("confusing mushroom contact", () => {
  it("bars a slow melee kill after learning the mushroom's confusing spores", () => {
    const w = world({ map: ["#######", "#.@m..#", "#######"], player: { depth: 1, level: 1, maxLevel: 1, hp: 17, maxHp: 17 },
      monsters: [{ grid: { x: 3, y: 1 }, race: "grey mushroom patch", hp: 30, maxHp: 30, level: 1 }],
      monsterRecall: () => "It can release spores to confuse (1d4)." });
    expect(offered(planner(w).p.ask(w.view))).not.toContain("fight");
  });

  it("leaves confused mushroom contact before clearing the surrounding mice", () => {
    const w = world({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
      player: { depth: 1, level: 1, maxLevel: 1, hp: 7, maxHp: 17, status: { confused: 50 } },
      monsters: [
        { grid: { x: 4, y: 2 }, raceIndex: 1, race: "grey mushroom patch", hp: 30, maxHp: 30, level: 1, raceFlags: ["NEVER_MOVE"] },
        ...[1, 3].map((y) => ({ grid: { x: 4, y }, raceIndex: 2, race: "giant white mouse", level: 1, hp: 5, maxHp: 5, raceFlags: ["MULTIPLY"] })),
      ], monsterRecall: (index) => index === 1 ? "It can release spores to confuse (1d4)." : "It can bite to hurt (1d2)." });
    const q = reflexed(planner(w).p.rules!(w.view, "confused breeders"));
    expect(q.answers["goal"]).toMatchObject({ choice: "retreat" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("walk");
  });

  it.each([false, true])("tries a probabilistic retreat from losing confused contact with potions %s", (potions) => {
    const pack = potions ? ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door"] : [];
    const w = world({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
      player: { depth: 1, level: 1, maxLevel: 1, hp: 7, maxHp: 17, status: { confused: 50 } }, pack,
      monsters: [{ grid: { x: 4, y: 2 }, race: "grey mushroom patch", hp: 30, maxHp: 30, level: 1, raceFlags: ["NEVER_MOVE"] }],
      monsterRecall: () => "It can release spores to confuse (1d4)." });
    Object.assign(w.view, { apiVersion: "2.0.0" });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
    const q = reflexed(p.rules!(w.view, "confused contact"));
    expect(q.answers["goal"]).toMatchObject({ choice: "retreat" });
    expect(q.context.offers.find((offer) => offer.goal === "retreat")).toMatchObject({ uncertain: true, forecast: { viable: false, unknown: expect.arrayContaining(["confusion"]) } });
    expect(q.plan.step(w.view, w.act)?.code).toBe("walk");
  });

  it("takes the up stair underfoot instead of a cure that leaves confusion", () => {
    const w = world({ map: ["######", "#<m@.#", "######"],
      player: { cls: "Ranger", depth: 3, level: 1, maxLevel: 1, hp: 12, maxHp: 16, status: { confused: 8 } },
      pack: ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door"],
      monsters: [{ grid: { x: 2, y: 1 }, race: "grey mushroom patch", level: 1, raceFlags: ["NEVER_MOVE"] }],
      monsterRecall: () => "It can touch to confuse (1d2)." });
    w.moveTo({ x: 1, y: 1 });
    Object.assign(w.view, { apiVersion: "2.0.0" });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
    const q = reflexed(p.rules!(w.view, "confused on stairs"));
    expect(offered(q)).not.toContain("phase");
    expect(q.context.offers.find((offer) => offer.goal === "heal")).toMatchObject({ forecast: { viable: false } });
    expect(q.answers["goal"]).toMatchObject({ choice: "leave_level" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("ascend");
  });

  it("drinks a cure that clears confusion before the stair underfoot", () => {
    const w = world({ map: ["######", "#<m@.#", "######"],
      player: { cls: "Ranger", depth: 3, level: 1, maxLevel: 1, hp: 12, maxHp: 16, status: { confused: 8 } },
      pack: ["a Potion of Cure Serious Wounds", "3 Scrolls of Phase Door"],
      monsters: [{ grid: { x: 2, y: 1 }, race: "grey mushroom patch", level: 1, raceFlags: ["NEVER_MOVE"] }],
      monsterRecall: () => "It can touch to confuse (1d2)." });
    w.moveTo({ x: 1, y: 1 });
    Object.assign(w.view, { apiVersion: "2.0.0" });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
    const q = reflexed(p.rules!(w.view, "clearing cure on stairs"));
    expect(offered(q)).not.toContain("phase");
    expect(q.context.offers.find((offer) => offer.goal === "heal")).toMatchObject({ forecast: { viable: true } });
    expect(q.answers["goal"]).toMatchObject({ choice: "heal" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("quaff");
  });

  it("does not take stairs for confusion with nothing awake", () => {
    const w = world({ map: ["######", "#<@..#", "######"],
      player: { cls: "Ranger", depth: 3, level: 1, maxLevel: 1, hp: 16, maxHp: 16, status: { confused: 8 } },
      pack: ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door"] });
    Object.assign(w.view, { apiVersion: "2.0.0" });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
    const q = reflexed(p.rules!(w.view, "quiet confusion"));
    const command = q.plan.step(w.view, w.act);
    expect(offered(q)).not.toContain("phase");
    expect((q.answers["goal"] as { choice: string }).choice).not.toBe("leave_level");
    expect(command?.code).not.toBe("ascend");
    expect(command?.code).not.toBe("read");
  });
});


it("breaks poisonous worm contact before spending another non-antidote wound cure", () => {
  const w = world({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
    player: { cls: "Necromancer", depth: 1, level: 1, maxLevel: 1, hp: 8, maxHp: 12, status: { poisoned: 1 } },
    pack: ["3 Potions of Cure Serious Wounds"],
    monsters: [{ grid: { x: 4, y: 2 }, race: "white worm mass", level: 1, speed: 100, raceFlags: ["MULTIPLY"] }],
    monsterRecall: () => "It can crawl to poison (1d2)." });
  Object.assign(w.view, { apiVersion: "2.0.0" });
  const q = reflexed(planner(w).p.rules!(w.view, "poisonous contact"));
  expect(["retreat", "step_aside"]).toContain((q.answers["goal"] as { choice: string }).choice);
  expect(q.plan.step(w.view, w.act)?.code).toBe("walk");
});

it("drinks the carried Resist Poison as an antidote at level 1", () => {
  const w = world({ map: ["######", "#.@..#", "######"],
    player: { depth: 1, level: 1, maxLevel: 1, hp: 4, maxHp: 12, status: { poisoned: 1 } }, pack: ["a Potion of Resist Poison"] });
  Object.assign(w.view, { apiVersion: "2.0.0" });
  const q = reflexed(planner(w).p.rules!(w.view, "poison antidote"));
  expect(q.answers["goal"]).toMatchObject({ choice: "heal" });
  expect(q.plan.step(w.view, w.act)).toEqual({ code: "quaff", args: { handle: 1 } });
});

it.each(["giant white mouse", "apprentice", "giant yellow centipede"])("walks away from %s at low HP without reserves", (race) => {
  const w = world({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
    player: { cls: "Mage", depth: 1, level: 2, maxLevel: 2, hp: 7, maxHp: 20, sp: 0, maxSp: 4 },
    monsters: [{ grid: { x: 2, y: 2 }, race, speed: 110, level: 1, raceFlags: race.includes("mouse") ? ["MULTIPLY"] : [] }],
    monsterRecall: () => "It can bite to hurt (1d2)." });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
  const q = reflexed(p.rules!(w.view, "empty reserves"));
  expect(["retreat", "leave_level", "step_aside"]).toContain((q.answers["goal"] as { choice: string }).choice);
  expect(q.plan.step(w.view, w.act)?.code).toBe("walk");
});

it.each(["goal", "in_character", "chaos", "refusal"])("keeps a Jev-ranked %s behind the same recovery gate as rules play", (path) => {
  const w = world({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
    player: { cls: "Warrior", depth: 1, level: 2, maxLevel: 2, hp: 7, maxHp: 20, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"],
    monsters: [{ grid: { x: 4, y: 2 }, race: "giant white mouse", level: 1, hp: 5, maxHp: 5, raceFlags: ["MULTIPLY"] }],
    monsterRecall: () => "It can bite to hurt (1d2)." });
  const persona = defaultPersona();
  persona.sliders.strength = 100;
  persona.sliders.lawchaos = 100;
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona, reflex: false, chaos: path === "chaos", rng: () => 0.99, log: () => {} });
  const q = p.ask(w.view);
  if (!("context" in q)) throw new Error("The recovery decision needs offers.");
  expect(q.context.offers.map((offer) => offer.goal)).toContain("retreat");
  const choice = p.choose({ ...pick(path === "refusal" ? "none_of_these" : path === "goal" ? "fight" : "retreat"),
    in_character: { type: "choice", choice: "fight", confidence: 1, probabilities: { fight: 1 } }, escape: { type: "noul", p: 0 } }, q.context, w.view, "Jev");
  if (!("plan" in choice)) throw new Error(choice.handBack);
  expect(choice.plan.label).toBe("back away");
  expect(choice.plan.step(w.view, w.act)).toMatchObject({ code: "walk" });
  const rules = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona, log: () => {} });
  expect(reflexed(rules.rules!(w.view, "empty breeder reserves")).plan.label).toBe("back away");
});


it("keeps town escape scrolls while a quiet departure is blocked", () => {
  const w = world({ map: ["########", "#@.....#", "########"], player: { depth: 0, level: 2, maxLevel: 2, hp: 36, maxHp: 36 },
    pack: ["5 Potions of Cure Light Wounds", "5 Scrolls of Phase Door", "5 Rations of Food", "3 Wooden Torches (5000 turns)"], worn: ["a Wooden Torch (5000 turns)"] });
  const memory = createDecisionMemory(() => 0);
  for (let i = 0; i < 30; i++) { memory.begin("wait", w.view); w.advance(10); memory.finish(w.view); }
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false, now: () => 0, decisionMemory: memory, focus: () => new Set(["phase"]) });
  for (let i = 0; i < 35; i++) {
    const q = reflexed(p.rules!(w.view, "quiet town"));
    expect(q.plan.step(w.view, w.act)?.code).not.toBe("read");
    q.plan.end?.(w.view);
    w.advance(10);
  }
});

it("reopens the supply shop after town reserves fall during the same visit", () => {
  const stocked = ["5 Potions of Cure Light Wounds", "5 Rations of Food", "5 Wooden Torches (5000 turns)"];
  const w = world({ map: ["#######", "#@A..>#", "#######"], player: { depth: 0, level: 2, maxLevel: 2, hp: 36, maxHp: 36, gold: 165 },
    pack: stocked, worn: ["a Wooden Torch (5000 turns)"], stores: [{ feat: FEAT.ALCHEMY, featName: "Alchemy Shop", isHome: false,
      owner: { name: "Bert", purse: 1000 }, stock: [{ ...itemNamed("40 Scrolls of Phase Door", 0), index: 0, number: 40, price: 15 }] }] });
  w.moveTo({ x: 2, y: 1 });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: archetype("coward"), log: () => {}, chaos: false });
  const q = reflexed(p.rules!(w.view, "buy escapes"));
  expect(q.plan.step(w.view, w.act)?.code).toBe("shop-buy");
  w.setPack([...stocked, "20 Scrolls of Phase Door"]);
  w.setPlayer({ gold: 90 });
  expect(q.plan.step(w.view, w.act)?.code).toBe("shop-exit");
  q.plan.end?.(w.view);
  p.ask(w.view);
  w.setPack(stocked);
  w.advance(10);
  const again = reflexed(p.rules!(w.view, "replace spent escapes"));
  expect(again.answers["goal"]).toMatchObject({ choice: "shop" });
  expect(again.plan.step(w.view, w.act)?.code).toBe("shop-buy");
});


it("walks the breeder stair search before clearing another adjacent replacement", () => {
  const w = world({ map: ["##########", "#........#", "#..@....,#", "#........#", "##########"],
    player: { cls: "Warrior", depth: 3, level: 5, maxLevel: 5, hp: 60, maxHp: 60, blows: 100, toDam: 10 },
    pack: ["5 Potions of Cure Light Wounds", "3 Rations of Food"], worn: ["a Dagger (1d4) (+0,+0)", "a Wooden Torch (5000 turns)"],
    monsters: [{ grid: { x: 4, y: 2 }, race: "giant white louse", level: 1, hp: 1, maxHp: 1, raceFlags: ["MULTIPLY"] }],
    monsterRecall: () => "It can bite to hurt (1d1)." });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
  p.ask(w.view);
  w.advance(40);
  w.setMonsters([{ x: 4, y: 2 }, { x: 6, y: 1 }, { x: 7, y: 1 }, { x: 6, y: 3 }, { x: 7, y: 3 }].map((grid) => ({ grid, race: "giant white louse", level: 1, hp: 1, maxHp: 1, raceFlags: ["MULTIPLY"] })));
  const q = reflexed(p.rules!(w.view, "growing breeders"));
  expect(q.answers["goal"]).not.toMatchObject({ choice: "fight" });
  expect(q.plan.step(w.view, w.act)?.code).toBe("walk");
});

it.each([false, true])("leaves a visible fast spider pack by the checked stairs with ranked play %s", (ranked) => {
  const w = world({ map: ["############", "#..........#", "#<..@.....>#", "#..........#", "############"],
    player: { cls: "Warrior", depth: 1, level: 2, maxLevel: 2, hp: 36, maxHp: 36, blows: 100 },
    pack: ["5 Potions of Cure Light Wounds", "3 Scrolls of Phase Door", "5 Rations of Food"], worn: ["a Dagger (1d4) (+0,+0)", "a Wooden Torch (5000 turns)"],
    monsters: [1, 2, 3].map((y) => ({ grid: { x: 8, y }, race: "cave spider", glyph: "S", speed: 115, level: 2, asleep: true, hp: 8, maxHp: 8 })) });
  const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false, reflex: !ranked });
  const q = ranked ? p.ask(w.view) : p.rules!(w.view, "fast pack");
  if ("handBack" in q) throw new Error(q.handBack);
  const choice = "reflex" in q ? q : p.choose(pick("fight"), q.context, w.view, "Jev");
  if (!("plan" in choice)) throw new Error(choice.handBack);
  expect(choice.plan.label).toBe("take the stairs up");
  expect(choice.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 4 });
});


it.each(["giant yellow centipede", "giant white centipede"])("takes the installed %s fight with public combat knowledge and cures", (race) => {
  const content = JSON.parse(readFileSync(new URL("../../node_modules/@rpgm-tools/neo-angband-content/pack/monster.json", import.meta.url), "utf8")) as {
    records: { name: string; speed: number; depth: number; "hit-points": number; blow?: { method: string; effect: string; damage: string }[] }[];
  };
  const record = content.records.find((entry) => entry.name === race)!;
  const blows = record.blow!.map((blow) => {
    const [dice, sides] = blow.damage.split("d").map(Number);
    return { method: blow.method, effect: blow.effect, damage: { base: 0, dice: dice!, sides: sides!, mBonus: 0 } };
  });
  for (const averageHp of [null, record["hit-points"]]) {
    const w = world({ map: ["#########", "#.......#", "#..@....#", "#.......#", "#########"],
      player: { cls: "Warrior", depth: 1, level: 2, maxLevel: 2, hp: 36, maxHp: 36, ac: 20, blows: 100, toDam: 2 },
      pack: ["5 Potions of Cure Light Wounds", "2 Scrolls of Phase Door", "5 Rations of Food"], worn: ["a Broad Sword (2d5) (+0,+0)", "a Wooden Torch (5000 turns)"],
      monsters: [{ grid: { x: 4, y: 2 }, race, level: record.depth, speed: record.speed,
        knownCombat: { blows, averageHp, health: "unhurt", status: [], spellFrequency: null, innateFrequency: null } }] });
    Object.assign(w.view, { apiVersion: "2.0.0", blowRules: { effects: new Map([["HURT", 40], ["COLD", 20]]), methods: new Map(blows.map((blow) => [blow.method, true])) } });
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, chaos: false });
    const q = reflexed(p.rules!(w.view, "centipede contract"));
    expect(q.answers["goal"]).toMatchObject({ choice: "fight" });
    expect(q.plan.step(w.view, w.act)?.code).toBe("melee");
  }
});
