import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { world } from "../harness.js";
import { meleeApproach } from "../travel.js";
import { attackOptions, attackOutcome, healingAmount, healingPotion, healingStatus, targetHp } from "./combat-kit.js";
import { readPack } from "./pack.js";
import { forecastExposure } from "./threat-model.js";
import { poisonRecovery } from "../strategy/readiness.js";
import { assessEncounter, attackLaw, escapeAlternative, forecastFight, forecastHeal, forecastPhase, forecastRecall, forecastRetreat, forecastWalk, stationaryTtk, tacticalFrame, tacticalKey, trainingEncounter } from "./forecast.js";
import { defaultPersona } from "../persona/persona.js";

const ROOM = ["############", "#..........#", "#.@........#", "#..........#", "############"];

it("nominates a useful isolated DL1 target on a checked stair route instead of an expensive target", () => {
  const w = world({ map: ["#########", "#.......#", "#<@.....#", "#.......#", "#.......#", "#########"], player: { depth: 1, level: 1, maxLevel: 1, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"], pack: ["6 Flasks of Oil"],
    monsters: [{ id: 1, grid: { x: 4, y: 2 }, hp: 500, maxHp: 500, raceFlags: ["NEVER_BLOW"] }, { id: 2, grid: { x: 2, y: 4 }, hp: 3, maxHp: 3, raceFlags: ["NEVER_BLOW"] }] });
  const chosen = trainingEncounter(tacticalFrame(w.view, { terrain: w.terrain }), defaultPersona());
  expect(chosen?.target.id).toBe(2);
  expect(chosen?.encounter.best?.attack.kind).toBe("throw_oil");
  expect(chosen?.encounter.best?.forecast.viable).toBe(true);
});

it("prices Recall through its full countdown and requires a defensible wait", () => {
  const w = world({ map: ROOM, player: { depth: 1, hp: 20, maxHp: 40 }, monsters: [{ grid: { x: 7, y: 2 }, level: 2 }], monsterRecall: () => "It can bite to hurt (1d4)." });
  const forecast = () => forecastRecall(tacticalFrame(w.view, { terrain: w.terrain }), defaultPersona());
  expect(forecast()).toMatchObject({ horizon: 35, actions: 35, viable: false, complete: false });
  expect(forecast().scenarioLoss).toBeGreaterThan(20);
  w.setMonsters([]);
  expect(forecast()).toMatchObject({ viable: true, complete: true, endpoint: "recall:town" });
});

it("keeps known melee damage during approach without claiming an immediate kill", () => {
  const w = world({ map: ROOM, player: { blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ grid: { x: 6, y: 2 }, hp: 2, maxHp: 2 }] });
  const target = w.view.monsters()[0]!;
  const attack = attackOutcome(w.view, target, "fight");
  expect(attack.damage).toBeGreaterThan(0);
  expect(attack.kill).toBe(false);
  expect(forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target, attack).actions).toBeGreaterThan(3);
});

it("rejects an approach when the attack cannot deal damage", () => {
  const w = world({ map: ROOM, player: { blows: 100 }, monsters: [{ grid: { x: 6, y: 2 }, hp: 2, maxHp: 2, raceFlags: ["NEVER_BLOW"] }] });
  const target = w.view.monsters()[0]!;
  const attack = { ...attackOutcome(w.view, target, "fight"), damage: 0 };
  const forecast = forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target, attack);
  expect(forecast.commands.mean).toBe(Infinity);
  expect(forecast.viable).toBe(false);
});

it("charges the walk around a wall before a training attack", () => {
  const w = world({ map: ["#########", "#...#...#", "#.@.#...#", "#...#...#", "#...#...#", "#.......#", "#########"],
    player: { depth: 2, level: 2, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"],
    monsters: [{ grid: { x: 6, y: 2 }, hp: 2, maxHp: 2, asleep: true, raceFlags: ["NEVER_BLOW"] }] });
  const target = w.view.monsters()[0]!;
  const fight = forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target, attackOptions(w.view, target, "fight")[0]!);
  expect(fight.actions - fight.commands.mean).toBe(5);
});

it("does not train in melee through an occupied corridor", () => {
  const w = world({ map: ["#########", "#<@.....#", "#########"], player: { depth: 2, level: 2, blows: 100 },
    worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ id: 1, grid: { x: 6, y: 1 }, hp: 2, maxHp: 2, raceFlags: ["NEVER_BLOW"] },
      { id: 2, grid: { x: 4, y: 1 }, asleep: true, raceFlags: ["NEVER_BLOW"] }] });
  const frame = tacticalFrame(w.view, { terrain: w.terrain });
  expect(assessEncounter(frame, w.view.monsters()[0]!, defaultPersona()).useful).toBe(false);
});

it("values an injured character's encounter without a descent deficit and charges reinforcements", () => {
  const w = world({ map: ROOM, player: { depth: 1, level: 5, maxLevel: 5, hp: 35, maxHp: 40, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"],
    monsters: [{ id: 1, grid: { x: 3, y: 2 }, level: 1, hp: 2, maxHp: 2 }], monsterRecall: (race) => race === 2 ? "It can hit to hurt (4d12)." : "It can bite to hurt (1d1)." });
  const target = w.view.monsters()[0]!;
  const assess = () => assessEncounter(tacticalFrame(w.view, { terrain: w.terrain }), target, defaultPersona());
  expect(assess().useful).toBe(true);
  w.setMonsters([target, { id: 2, raceIndex: 2, grid: { x: 4, y: 2 }, level: 30, speed: 130 }]);
  expect(assess().useful).toBe(false);
});

it("retains pursuit and completion through a retreat continuation", () => {
  const w = world({ map: ["########", "#<.@...#", "########"], monsters: [{ grid: { x: 4, y: 1 }, speed: 110 }], monsterRecall: () => "It can bite to hurt (1d4)." });
  const frame = tacticalFrame(w.view, { terrain: w.terrain });
  const exposed = escapeAlternative(forecastWalk(frame, [{ x: 2, y: 1 }]));
  expect(exposed).toMatchObject({ escaped: false, complete: false, endpoint: "position:2,1" });
  expect(exposed.recontact).toBeGreaterThan(0);
  const continued = forecastRetreat(frame, { x: 2, y: 1 });
  expect(continued).toMatchObject({ actions: 3, forecast: { escaped: true, endpoint: "stair:1,1", recontact: 0 } });
});

it("prices carried poison after a stair without pricing the old attacker after departure", () => {
  const w = world({ map: ["#####", "#<..#", "#####"], player: { depth: 2, hp: 30, maxHp: 30, status: { poisoned: 4 } } });
  w.moveTo({ x: 1, y: 1 });
  const forecast = forecastWalk(tacticalFrame(w.view, { terrain: w.terrain }), [], true);
  expect(forecast.escaped).toBe(true);
  expect(forecast.loss.upper).toBeGreaterThan(0);
  expect(forecast.after).toBeLessThan(30);
});

it("keeps the priced poison horizon and unknown timer in a stair forecast", () => {
  const w = world({ map: ["#####", "#<..#", "#####"], player: { depth: 2, hp: 30, maxHp: 30, status: { poisoned: 7 } } });
  w.moveTo({ x: 1, y: 1 });
  const forecast = () => forecastWalk(tacticalFrame(w.view, { terrain: w.terrain }), [], true);
  expect(forecast()).toMatchObject({ horizon: 7, escaped: true, complete: true });
  Object.assign(w.view, { apiVersion: "2.0.0" });
  expect(forecast()).toMatchObject({ horizon: 3, escaped: true, complete: false, loss: { unknown: ["poison-duration"] } });
});

it("prices an unknown HP scenario with the same persona quantile as retaliation", () => {
  const w = world({ map: ROOM, player: { blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ grid: { x: 3, y: 2 }, level: 2,
    knownCombat: { averageHp: null, health: "unhurt", blows: [], status: [], spellFrequency: null, innateFrequency: null } }] });
  const target = w.view.monsters()[0]!;
  const attack = attackOptions(w.view, target, "fight")[0]!;
  const bold = forecastFight(tacticalFrame(w.view, { terrain: w.terrain, facts: { quantile: 0.55 } }), target, attack);
  const cautious = forecastFight(tacticalFrame(w.view, { terrain: w.terrain, facts: { quantile: 0.95 } }), target, attack);
  expect(bold.hp).toEqual(cautious.hp);
  expect(bold.commands.high).toBeLessThan(cautious.commands.high);
  expect(bold.hp.high).toBe(46);
});

it("funds a shallow physical fight with usable cures and charges their retaliation", () => {
  const w = world({ map: ROOM, player: { hp: 36, maxHp: 36, level: 2, depth: 1, blows: 100 },
    worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ grid: { x: 3, y: 2 }, level: 1, hp: 30, maxHp: 30 }],
    monsterRecall: () => "It can bite to hurt (1d4)." });
  const fight = () => {
    const frame = tacticalFrame(w.view, { terrain: w.terrain });
    const target = w.view.monsters()[0]!;
    return forecastFight(frame, target, attackOptions(w.view, target, "fight")[0]!);
  };
  expect(fight().viable).toBe(false);
  w.setPack(["5 Potions of Cure Light Wounds"]);
  const funded = fight();
  expect(funded.viable).toBe(true);
  expect(funded.after).toBeGreaterThanOrEqual(funded.reserve);
  w.setPlayer({ hp: 3 });
  expect(fight().viable).toBe(false);
});

it("charges retaliation after attacking a sleeper without declaring it an immediate attacker", () => {
  const w = world({ map: ROOM, monsters: [{ grid: { x: 3, y: 2 }, asleep: true, level: 5, hp: 80, maxHp: 80 }], monsterRecall: () => "It can hit to hurt (2d6)." });
  const frame = tacticalFrame(w.view, { terrain: w.terrain });
  const target = w.view.monsters()[0]!;
  expect(frame.one.upper).toBe(0);
  expect(forecastFight(frame, target, attackOptions(w.view, target, "fight")[0]!).loss.upper).toBeGreaterThan(0);
});

it("charges destination retaliation when approaching a stationary melee target", () => {
  const w = world({ map: ROOM, player: { hp: 12, maxHp: 12, level: 1 },
    monsters: [{ grid: { x: 6, y: 2 }, hp: 30, maxHp: 30, raceFlags: ["NEVER_MOVE"] }],
    monsterRecall: () => "It can hit to hurt (1d4)." });
  const target = w.view.monsters()[0]!;
  const frame = tacticalFrame(w.view, { terrain: w.terrain });
  expect(frame.two.upper).toBe(0);
  const fight = forecastFight(frame, target, attackOptions(w.view, target, "fight")[0]!);
  expect(fight.loss.upper).toBeGreaterThan(0);
  expect(fight.viable).toBe(false);
});

it("prices an exposed corridor step on the way to sheltered melee contact", () => {
  const w = world({ map: ["########", "#@.....#", "###.####", "########"],
    player: { depth: 5, hp: 12, maxHp: 12, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"],
    monsters: [{ id: 1, grid: { x: 6, y: 1 }, hp: 1, maxHp: 1, raceFlags: ["NEVER_MOVE", "NEVER_BLOW"] },
      { id: 2, raceIndex: 2, grid: { x: 3, y: 2 }, raceFlags: ["NEVER_MOVE"] }],
    monsterRecall: (race) => race === 2 ? "It does not deign to chase intruders. It can hit to hurt (4d6)." : null });
  const [target] = w.view.monsters();
  const frame = tacticalFrame(w.view, { terrain: w.terrain });
  const route = meleeApproach(w.view, w.terrain, target!.grid, 20)!;
  expect(route).toEqual([{ x: 2, y: 1 }, { x: 3, y: 1 }, { x: 4, y: 1 }, { x: 5, y: 1 }]);
  const walk = forecastWalk(frame, route);
  expect(forecastExposure(w.view, route[1]!, 1, w.terrain, frame.context.facts).upper).toBeGreaterThan(0);
  expect(forecastExposure(w.view, route[3]!, 4, w.terrain, frame.context.facts).upper).toBe(0);
  expect(walk.loss.upper).toBeGreaterThan(12);
  const fight = forecastFight(frame, target!, attackOptions(w.view, target!, "fight")[0]!);
  expect(fight).toMatchObject({ approach: 4, viable: false, loss: { mean: walk.loss.mean, upper: walk.loss.upper } });

  w.moveTo(route[3]!);
  const direct = forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target!, attackOptions(w.view, target!, "fight")[0]!);
  expect(direct).toMatchObject({ approach: 0, viable: true, loss: { mean: 0, upper: 0 } });

  w.moveTo({ x: 1, y: 1 });
  w.setMonsters([target!]);
  const safe = forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target!, attackOptions(w.view, target!, "fight")[0]!);
  expect(safe).toMatchObject({ approach: 4, viable: true, loss: { mean: 0, upper: 0 } });
});

it("charges opening a door from the square before it", () => {
  const fight = (door: string) => {
    const w = world({ map: ["#######", `#@${door}...#`, "#.#####", "#######"],
      player: { depth: 5, blows: 100 }, worn: ["a Dagger (1d4) (+0,+0)"],
      monsters: [{ id: 1, grid: { x: 5, y: 1 }, hp: 1, maxHp: 1, raceFlags: ["NEVER_MOVE", "NEVER_BLOW"] },
        { id: 2, raceIndex: 2, grid: { x: 1, y: 2 }, raceFlags: ["NEVER_MOVE"] }],
      monsterRecall: (race) => race === 2 ? "It can hit to hurt (1d6)." : null });
    const target = w.view.monsters()[0]!;
    const frame = tacticalFrame(w.view, { terrain: w.terrain });
    return { opening: frame.one, forecast: forecastFight(frame, target, attackOptions(w.view, target, "fight")[0]!) };
  };
  const open = fight("/");
  const closed = fight("+");
  expect(open.opening.upper).toBeGreaterThan(0);
  expect(closed.forecast.approach).toBe(open.forecast.approach + 1);
  expect(closed.forecast.loss.upper).toBe(open.forecast.loss.upper + open.opening.upper);
});

describe("poison treatment contracts", () => {
  it("matches the installed potion effects instead of treating every wound cure as an antidote", () => {
    const content = JSON.parse(readFileSync(new URL("../../node_modules/@rpgm-tools/neo-angband-content/pack/object.json", import.meta.url), "utf8")) as {
      records: { name: string; type: string; effect?: { eff: string; type?: string; dice?: string }[] }[];
    };
    const w = world({ map: ROOM, player: { hp: 1, maxHp: 1000, status: { poisoned: 20 } } });
    for (const name of ["Cure Light Wounds", "Cure Serious Wounds", "Cure Critical Wounds", "Neutralize Poison", "Resist Poison"]) {
      const record = content.records.find((entry) => entry.type === "potion" && entry.name === name)!;
      const source = { handle: 1, name: `a Potion of ${name}`, power: 1 };
      expect(healingStatus(w.view, source).poisoned === 0).toBe(record.effect!.some((effect) => effect.eff === "CURE" && effect.type === "POISONED"));
      expect(healingAmount(w.view, source)).toBe(Number(record.effect!.find((effect) => effect.eff === "HEAL_HP")?.dice ?? 0));
    }
  });

  it("chooses Neutralize Poison ahead of wound cures and gives it no HP healing", () => {
    const w = world({ map: ROOM, player: { hp: 4, maxHp: 45, status: { poisoned: 10 } },
      pack: ["a Potion of Cure Light Wounds", "a Potion of Cure Serious Wounds", "a Potion of Neutralize Poison"] });
    const source = healingPotion(w.view, 0)!;
    expect(source.handle).toBe(3);
    expect(healingAmount(w.view, source)).toBe(0);
    expect(healingStatus(w.view, source).poisoned).toBe(0);
    w.setPlayer({ status: { poisoned: 0 } });
    expect(healingPotion(w.view, 0)?.handle).toBe(1);
  });

  it("prices poison damage after a known attack even when the attacker dies", () => {
    const losses = [[], ["a Potion of Cure Light Wounds"], ["a Potion of Neutralize Poison"]].map((pack) => {
      const w = world({ map: ROOM, pack, player: { hp: 12, maxHp: 20 },
        monsters: [{ grid: { x: 3, y: 2 }, level: 5, knownCombat: { blows: [{ method: "BITE", effect: "POISON", damage: { base: 1, dice: 0, sides: 0, mBonus: 0 } }], averageHp: 5, health: "unhurt", status: [], spellFrequency: null, innateFrequency: null } }] });
      return forecastExposure(w.view, w.at(), 1, w.terrain).upper;
    });
    expect(losses[0]).toBeGreaterThanOrEqual(6);
    expect(losses[1]).toBe(losses[0]);
    expect(losses[2]).toBeLessThan(losses[0]!);
  });

  it("removes the consumed antidote before pricing the next poisonous fight", () => {
    const w = world({ map: ROOM, player: { hp: 30, maxHp: 50, blows: 100, status: { poisoned: 1 } },
      pack: ["a Potion of Neutralize Poison"], worn: ["a Dagger (1d4) (+0,+0)"],
      monsters: [{ grid: { x: 3, y: 2 }, level: 5, knownCombat: { blows: [{ method: "BITE", effect: "POISON", damage: { base: 1, dice: 0, sides: 0, mBonus: 0 } }], averageHp: 5, health: "unhurt", status: [], spellFrequency: null, innateFrequency: null } }] });
    const frame = tacticalFrame(w.view, { terrain: w.terrain });
    const source = healingPotion(w.view, 0)!;
    const status = healingStatus(w.view, source);
    const retained = forecastHeal(frame, 0, 0, 0, status);
    const consumed = forecastHeal(frame, 0, 0, 0, status, source.handle);
    expect(consumed.kill).not.toBeNull();
    expect(consumed.kill!.loss.upper).toBeGreaterThan(retained.kill!.loss.upper);
  });

  it("does not treat a poison grade's lower bound as a safe recovery timer", () => {
    const w = world({ map: ROOM, player: { hp: 50, maxHp: 50, status: { poisoned: 1 } } });
    Object.assign(w.view, { apiVersion: "2.0.0" });
    expect(poisonRecovery(w.view, null)).toBe(false);
    const frame = tacticalFrame(w.view, { terrain: w.terrain });
    const light = { handle: 1, name: "a Potion of Cure Light Wounds", power: 1 };
    const antidote = { handle: 2, name: "a Potion of Neutralize Poison", power: 0 };
    expect(forecastHeal(frame, 0, 0, 0, healingStatus(w.view, light)).recovery).toBe(false);
    expect(forecastHeal(frame, 0, 0, 0, healingStatus(w.view, antidote)).recovery).toBe(true);
  });
});

describe("target HP intervals", () => {
  it.each(["somewhat", "wounded", "badly", "almost"] as const)("keeps %s HP endpoints rather than a midpoint kill", (health) => {
    const w = world({ map: ROOM, pack: ["5 Flasks of Oil"], monsters: [{ grid: { x: 5, y: 2 }, hp: 1, maxHp: 100,
      knownCombat: { blows: [], averageHp: 100, health, status: [], spellFrequency: null, innateFrequency: null } }] });
    const target = w.view.monsters()[0]!;
    const hp = targetHp(target);
    expect(hp.low).toBeGreaterThanOrEqual(1);
    expect(hp.high).toBeGreaterThan(hp.mean);
    expect(hp.exact).toBe(false);
    expect(attackOptions(w.view, target, "throw_oil")[0]!.kill).toBe(false);
  });

  it("labels absent average HP as a prior while retaining the health band", () => {
    const w = world({ map: ROOM, monsters: [{ grid: { x: 5, y: 2 }, level: 1,
      knownCombat: { blows: [], averageHp: null, health: "wounded", status: [], spellFrequency: null, innateFrequency: null } }] });
    expect(targetHp(w.view.monsters()[0]!)).toMatchObject({ exact: false, prior: true, mean: 7.5 * 0.425 });
  });

  it("assumes a level's common creatures have their usual hit points, and more for a unique", () => {
    const mean = (level: number, raceFlags: string[] = []) => targetHp(world({ map: ROOM, monsters: [{ grid: { x: 5, y: 2 }, level, raceFlags,
      knownCombat: { blows: [], averageHp: null, health: "unhurt", status: [], spellFrequency: null, innateFrequency: null } }] }).view.monsters()[0]!).mean;
    expect(mean(1)).toBe(7.5);
    expect(mean(10)).toBe(57);
    expect(mean(5, ["UNIQUE"])).toBeGreaterThan(mean(5));
  });

  it("retains a miss after an apparent killing oil hit", () => {
    const w = world({ map: ROOM, pack: ["5 Flasks of Oil"], monsters: [{ grid: { x: 3, y: 2 }, hp: 3, maxHp: 3 }] });
    const attack = attackOptions(w.view, w.view.monsters()[0]!, "throw_oil")[0]!;
    const law = attackLaw(w.view, attack).law;
    expect(law).toContainEqual([0, 0.5]);
    expect(stationaryTtk(3, law)).toBe(2);
    expect(stationaryTtk(20, [[0, 1]])).toBe(Infinity);
  });
});

describe("resource-limited TTK", () => {
  it("charges retaliation on misses when a hit clears the learned HP interval", () => {
    const w = world({ map: ROOM, player: { hp: 30, maxHp: 30, blows: 100 }, worn: ["a Dagger (2d4) (+0,+0)"],
      monsters: [{ grid: { x: 3, y: 2 }, knownCombat: { averageHp: 1, health: "unhurt", blows: [{ method: "HIT", effect: "HURT", damage: { base: 0, dice: 1, sides: 2, mBonus: 0 } }], status: [], spellFrequency: null, innateFrequency: null } }] });
    const target = w.view.monsters()[0]!;
    const frame = tacticalFrame(w.view, { terrain: w.terrain });
    const attack = attackOptions(w.view, target, "fight")[0]!;
    const fight = forecastFight(frame, target, attack);
    expect(fight.hp.exact).toBe(false);
    expect(attack.minimum).toBeGreaterThanOrEqual(fight.hp.high);
    expect(fight.loss.mean).toBeGreaterThan(0);
    expect(fight.loss.mean).toBeCloseTo(frame.one.mean * attack.failure / (1 - attack.failure));
    expect(fight.loss.upper).toBeGreaterThanOrEqual(fight.loss.mean);
    expect(fight.unknown).toContain("hp-spread");
  });

  it("matches an independently enumerated two-hit oil expectation", () => {
    const law = [[0, 0.5], [3, 0.125], [6, 0.125], [9, 0.125], [12, 0.125]] as const;
    // At HP 4, a roll of 3 needs another successful hit and a miss restarts the attempt.
    expect(stationaryTtk(4, law)).toBe(2.5);
  });

  it.each(["fight", "throw_oil", "shoot", "cast_attack"] as const)("forecasts %s over normal-action energy", (kind) => {
    const w = world({ map: ROOM, player: { hp: 80, maxHp: 80, blows: 100, shots: 20, toDam: 0, sp: 10, maxSp: 10 },
      worn: ["a Dagger (1d4) (+0,+0)", "a Short Bow (x2) (+0,+0)"], pack: ["20 Arrows (1d4) (+0,+0)", "10 Flasks of Oil"],
      spells: [{ name: "Magic Missile", sidx: 0, mana: 1, fail: 10 }], monsters: [{ grid: { x: 3, y: 2 }, hp: 6, maxHp: 6 }], monsterRecall: () => "It can hit to hurt (1d1)." });
    Object.assign(w.view, { spellInfo: () => ({ mana: 1, failChance: 10, canCastNow: true, description: "Inflicts 1d8 damage." }) });
    const target = w.view.monsters()[0]!;
    const attack = attackOptions(w.view, target, kind)[0]!;
    const forecast = forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target, attack);
    expect(forecast.commands.mean).toBeGreaterThan(0);
    expect(forecast.actions).toBeCloseTo(forecast.commands.mean * (kind === "shoot" ? 0.5 : 1));
    expect(forecast.loss.upper).toBeGreaterThanOrEqual(forecast.loss.mean);
    expect(forecast.viable).toBe(true);
  });

  it("does not certify a cheap fight on ground with unquantified damage", () => {
    const w = world({ map: ["######", "#.@~.#", "######"], player: { blows: 100 }, worn: ["a Dagger (2d4) (+0,+0)"], monsters: [{ grid: { x: 4, y: 1 }, hp: 2 }], monsterRecall: () => "It can hit to hurt (1d1)." });
    w.moveTo({ x: 3, y: 1 });
    const target = w.view.monsters()[0]!;
    const forecast = forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target, attackOptions(w.view, target, "fight")[0]!);
    expect(forecast.unknown).toContain("terrain-damage");
    expect(forecast.viable).toBe(false);
  });

  it("keeps mean exposure separate from the high-HP terminal scenario", () => {
    const w = world({ map: ROOM, player: { hp: 100, maxHp: 100 }, pack: ["20 Flasks of Oil"], monsters: [{ grid: { x: 5, y: 2 }, raceFlags: ["NEVER_BLOW", "NEVER_MOVE"],
      knownCombat: { blows: [], averageHp: 10, health: "unhurt", status: [], spellFrequency: null, innateFrequency: null } }] });
    const target = w.view.monsters()[0]!;
    const attack = attackOptions(w.view, target, "throw_oil")[0]!;
    const forecast = forecastFight(tacticalFrame(w.view, { terrain: w.terrain, facts: { unseenDamage: 1 } }), target, attack);
    expect(forecast.loss.mean).toBeCloseTo(forecast.commands.mean);
    expect(forecast.loss.upper).toBeGreaterThan(forecast.loss.mean);
  });

  it("prices fractional melee and missile commands using spent energy", () => {
    const w = world({ map: ROOM, player: { blows: 250, shots: 25 }, worn: ["a Dagger (1d4) (+0,+0)", "a Short Bow (x2)"], pack: ["20 Arrows (1d4)"], monsters: [{ grid: { x: 3, y: 2 } }] });
    const target = w.view.monsters()[0]!;
    expect(attackOutcome(w.view, target, "fight").energy).toBe(80);
    expect(attackOptions(w.view, target, "shoot")[0]!.energy).toBe(40);
  });

  it("rejects a spell encounter after affordable mana runs out", () => {
    const w = world({ map: ROOM, player: { hp: 80, maxHp: 80, sp: 1, maxSp: 10 }, spells: [{ name: "Magic Missile", sidx: 0, mana: 1 }],
      monsters: [{ grid: { x: 5, y: 2 }, hp: 30, maxHp: 30 }] });
    Object.assign(w.view, { spellInfo: () => ({ mana: 1, failChance: 0, canCastNow: true, description: "Inflicts 1d4 damage." }) });
    const target = w.view.monsters()[0]!;
    const attack = attackOptions(w.view, target, "cast_attack")[0]!;
    const forecast = forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target, attack);
    expect(forecast.limit).toBe(1);
    expect(forecast.viable).toBe(false);
  });

  it("keeps an immune target unkillable by the immune attack", () => {
    const w = world({ map: ROOM, player: { sp: 10, maxSp: 10 }, spells: [{ name: "Fire Bolt", sidx: 0 }], monsters: [{ grid: { x: 5, y: 2 }, raceFlags: ["IM_FIRE"] }] });
    Object.assign(w.view, { spellInfo: () => ({ mana: 1, failChance: 0, canCastNow: true, description: "Inflicts 1d8 fire damage." }) });
    const target = w.view.monsters()[0]!;
    const attack = attackOutcome(w.view, target, "cast_attack", readPack(w.view).attackSpell[0]!);
    expect(forecastFight(tacticalFrame(w.view, { terrain: w.terrain }), target, attack).commands.mean).toBe(Infinity);
  });
});

describe("healing and escape continuations", () => {
  it("rejects a cure that loses the exchange while a phase remains viable", () => {
    const w = world({ map: ROOM, player: { hp: 12, maxHp: 40 }, pack: ["2 Scrolls of Phase Door"], monsters: [{ grid: { x: 3, y: 2 }, hp: 100, maxHp: 100, raceFlags: ["NEVER_MOVE"] }], monsterRecall: () => "It can hit to hurt (2d8)." });
    const frame = tacticalFrame(w.view, { terrain: w.terrain });
    expect(forecastHeal(frame, 3).viable).toBe(false);
    expect(forecastPhase(frame).viable).toBe(true);
  });

  it("does not invent a usable phase after healing without an escape source", () => {
    const w = world({ map: ROOM, player: { hp: 12, maxHp: 40 }, monsters: [{ grid: { x: 3, y: 2 }, hp: 100, maxHp: 100 }] });
    expect(forecastHeal(tacticalFrame(w.view, { terrain: w.terrain }), 10).viable).toBe(false);
  });

  it("keeps partial cure timers unknown under API 2", () => {
    const w = world({ map: ROOM, player: { status: { confused: 1, poisoned: 1, cut: 1, blind: 1 } } });
    Object.assign(w.view, { apiVersion: "2.0.0" });
    const light = healingStatus(w.view, { handle: 1, name: "a Potion of Cure Light Wounds", power: 1 });
    expect(light).toMatchObject({ blind: 0, confused: 1, poisoned: 1, cut: 1 });
    expect(healingStatus(w.view, { handle: 1, name: "a Potion of Cure Critical Wounds", power: 3 })).toMatchObject({ confused: 0, poisoned: 0, cut: 0 });
  });

  it("reports no healing gain at full HP", () => {
    const w = world({ map: ROOM });
    expect(forecastHeal(tacticalFrame(w.view, { terrain: w.terrain }), 15).net).toBe(0);
  });

  it("keeps the failed-cast origin branch and an uncertain landing", () => {
    const w = world({ map: ROOM, player: { hp: 10, maxHp: 40 }, monsters: [{ grid: { x: 3, y: 2 }, speed: 120 }], monsterRecall: () => "It can bite to hurt (2d6)." });
    const forecast = forecastPhase(tacticalFrame(w.view, { terrain: w.terrain }), 0.25);
    expect(forecast.loss.upper).toBeGreaterThanOrEqual(20);
    expect(forecast.loss.worst).toBeNull();
    expect(forecast.viable).toBe(false);
    expect(forecast.complete).toBe(false);
    expect(forecast.loss.unknown).toContain("landing");
  });

  it("does not call a fast dog's one-step sight break an escape", () => {
    const w = world({ map: ["########", "#...#..#", "#.@....#", "########"], monsters: [{ grid: { x: 5, y: 2 }, speed: 120 }], monsterRecall: () => "It can bite to hurt (1d4)." });
    const walk = forecastWalk(tacticalFrame(w.view, { terrain: w.terrain }), [{ x: 2, y: 1 }]);
    expect(walk.escaped).toBe(false);
    expect(walk.recontact).toBeGreaterThan(0);
  });

  it("accepts a checked stair with enough HP and invalidates a stale binding", () => {
    const w = world({ map: ["######", "#.@>.#", "######"] });
    const frame = tacticalFrame(w.view, { terrain: w.terrain });
    expect(forecastWalk(frame, [{ x: 3, y: 1 }], true)).toMatchObject({ escaped: true, viable: true });
    w.setPlayer({ hp: 12 });
    expect(tacticalKey(w.view)).not.toBe(frame.key);
  });
});
