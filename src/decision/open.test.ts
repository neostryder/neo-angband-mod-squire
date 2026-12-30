import { describe, expect, it } from "vitest";
import { createGoalPlanner, type GoalPlannerOptions } from "../brain/goals.js";
import { suppliedWorld } from "../harness.js";
import type { Experience } from "../learning/experience.js";
import { archetype, defaultPersona, type Persona } from "../persona/persona.js";
import { defaultCfg } from "../settings.js";
import { nearCandidates } from "../strategy/near.js";
import type { DecisionEvidence } from "./evidence.js";
import { FORKS, type ForkId } from "./forks.fixture.js";
import { playFork, recordedTransport, replayRig, type ForkResult, type RecordedAnswer, type Transport } from "./replay.js";
import { without } from "./select.js";

const PERSONAS = { default: defaultPersona(), coward: archetype("coward"), berserker: archetype("berserker") } as const;
const ALL = Object.keys(FORKS) as ForkId[];

/** A persona with nothing but the named sliders off the middle. */
function plain(sliders: Partial<Persona["sliders"]> = {}, lawchaos = 50): Persona {
  const base = defaultPersona();
  const middle = Object.fromEntries(Object.keys(base.sliders).map((id) => [id, 50])) as unknown as Persona["sliders"];
  const quirks = Object.fromEntries(Object.entries(base.quirks).map(([id, quirk]) => [id, { ...quirk, on: false }])) as unknown as Persona["quirks"];
  return { ...base, quirks, sliders: { ...middle, lawchaos, ...sliders } };
}

interface Setup extends Partial<GoalPlannerOptions> { readonly answer?: RecordedAnswer | string | null; readonly transport?: Transport; readonly name?: string }

function plannerFor(world: ReturnType<(typeof FORKS)[ForkId]>, setup: Setup = {}) {
  const { answer: _answer, transport: _transport, name, ...options } = setup;
  return createGoalPlanner({ policy: "open", seed: () => name ?? "a", cfg: defaultCfg(), terrain: world.terrain, persona: plain(), log: () => {}, now: () => 0, rng: () => 0.5, ...options });
}

async function play(fork: ForkId, setup: Setup = {}): Promise<ForkResult> {
  const world = FORKS[fork]();
  return playFork(world, { planner: plannerFor(world, setup), transport: setup.transport ?? (setup.answer === undefined ? null : recordedTransport(setup.answer)) });
}

const goalsOf = (row: DecisionEvidence): string[] => row.candidates.map((candidate) => candidate.goal).sort();
const oddsOf = (row: DecisionEvidence, goal: string): number => row.selection?.probabilities[goal] ?? 0;

describe("what may be chosen", () => {
  it("gives every persona the same options at the same prices on every fork", async () => {
    for (const fork of ALL) {
      const rows = await Promise.all(Object.values(PERSONAS).map(async (persona) => (await play(fork, { persona })).decision));
      for (const row of rows) expect(row.candidates, fork).toEqual(rows[0]!.candidates);
      expect(rows[0]!.candidates.length, fork).toBeGreaterThan(1);
    }
  });

  it("sends the command that belongs to the recorded pick, and records it", async () => {
    for (const fork of ALL) for (const persona of Object.values(PERSONAS)) {
      const { decision, command } = await play(fork, { persona });
      expect(command, fork).not.toBeNull();
      expect(decision.commands.map((row) => row.code), fork).toEqual([command!.code]);
      expect(goalsOf(decision), fork).toContain(decision.pick);
    }
  });

  it("offers the way down in town and on the first levels, whatever the character lacks", async () => {
    for (const fork of ["town", "town-short", "dl1-fight", "dl2-engagement", "dl3-exposed", "dl3-stock", "dl4-progress"] as const) expect(goalsOf((await play(fork)).decision), fork).toContain("descend");
  });

  it("prices few arrows and no money at DL3 instead of forbidding the stairs", async () => {
    const { decision } = await play("dl3-stock");
    const down = decision.candidates.find((candidate) => candidate.goal === "descend")! as (typeof decision.candidates)[number] & { costs: { kind: string; amount: number }[] };
    expect(down.costs.map((cost) => cost.kind)).toContain("offensive stock");
    expect(down.id).toMatch(/^descend:@/);
    expect(oddsOf(decision, "descend")).toBeGreaterThan(0.1);
    expect(oddsOf(decision, "descend")).toBeLessThan(0.9);
  });

  it("keeps the exposed DL3 staircase on offer while a creature is near it, and leaves the unreachable one out with its reason", async () => {
    const exposed = (await play("dl3-exposed")).decision;
    expect(goalsOf(exposed)).toContain("descend");
    const unknown = (await play("dl3-unknown")).decision;
    expect(goalsOf(unknown)).not.toContain("descend");
    expect(unknown.exclusions.join("\n")).toMatch(/descend.*no unblocked known route reaches the staircase/);
    expect(goalsOf(unknown)).toContain("explore");
  });

  it("gives no persona a way through a wall", async () => {
    for (const persona of Object.values(PERSONAS)) expect(goalsOf((await play("dl3-unknown", { persona, answer: { descend: 1 } })).decision)).not.toContain("descend");
  });
});

describe("character", () => {
  it("moves one option's odds smoothly as one trait moves, and leaves the options alone", async () => {
    const rows: DecisionEvidence[] = [];
    for (let boldness = 0; boldness <= 100; boldness += 10) rows.push((await play("dl1-fight", { persona: plain({ boldness }) })).decision);
    const press = rows.map((row) => oddsOf(row, "fight") + oddsOf(row, "shoot") + oddsOf(row, "descend"));
    for (let i = 1; i < press.length; i++) { expect(press[i]!).toBeGreaterThan(press[i - 1]!); expect(press[i]! - press[i - 1]!).toBeLessThan(0.12); }
    for (const row of rows) { expect(row.selection!.base).toEqual(rows[0]!.selection!.base); expect(row.candidates).toEqual(rows[0]!.candidates); }
  });

  it("does not let a trait touch a choice it says nothing about", async () => {
    const quiet = await play("dl3-stock", { persona: plain() });
    const shooter = await play("dl3-stock", { persona: plain({ range: 100, corridors: 100 }) });
    for (const goal of goalsOf(quiet.decision)) expect(oddsOf(shooter.decision, goal)).toBeCloseTo(oddsOf(quiet.decision, goal), 10);
  });

  it("lets two equally bold rangers choose differently, in the shares the odds say", async () => {
    const persona = plain({ boldness: 70 });
    const picks = new Map<string, number>();
    let odds: Readonly<Record<string, number>> = {};
    for (let n = 0; n < 120; n++) {
      const { decision } = await play("dl1-fight", { persona, name: `ranger ${String(n)}` });
      odds = decision.selection!.probabilities;
      picks.set(decision.pick!, (picks.get(decision.pick!) ?? 0) + 1);
    }
    expect(picks.size).toBeGreaterThan(1);
    for (const [goal, p] of Object.entries(odds)) expect(Math.abs((picks.get(goal) ?? 0) / 120 - p), goal).toBeLessThan(0.15);
  });

  it("repeats a draw exactly for the same character", async () => {
    const first = await play("dl1-fight", { name: "same" });
    const again = await play("dl1-fight", { name: "same" });
    expect(again.decision.selection).toEqual(first.decision.selection);
    expect(again.command).toEqual(first.command);
  });

  it("changes the command that is sent, and only then says the character changed it", async () => {
    const seen = new Set<string>();
    for (const persona of [plain({ boldness: 0, selfpreservation: 100, retreatat: 100 }, 0), plain({ boldness: 100, selfpreservation: 0, stubbornness: 100 }, 0)]) {
      const { command } = await play("dl2-engagement", { persona });
      seen.add(JSON.stringify([command!.code, command!.dir, command!.args]));
    }
    expect(seen.size).toBe(2);
    const { decision } = await play("dl2-engagement", { persona: PERSONAS.coward });
    const names = decision.selection!.influences.map((influence) => influence.name);
    expect(without(decision.selection!, names).probabilities).not.toEqual(decision.selection!.probabilities);
  });

  it("takes the likeliest option every time when lawful, and never when it is only likeliest by a little and chaotic", async () => {
    const lawful = new Set<string>();
    const chaotic = new Set<string>();
    for (let n = 0; n < 40; n++) {
      lawful.add((await play("dl1-fight", { persona: plain({}, 0), name: String(n) })).decision.pick!);
      chaotic.add((await play("dl1-fight", { persona: plain({}, 100), name: String(n) })).decision.pick!);
    }
    expect(lawful.size).toBe(1);
    expect(chaotic.size).toBeGreaterThan(2);
  });
});

describe("the danger guard", () => {
  const doomed = () => suppliedWorld({ map: ["#######", "#.....#", "#.@...#", "#....>#", "#######"], player: { cls: "Warrior", depth: 2, maxDepth: 2, level: 5, maxLevel: 5, hp: 6, maxHp: 60 }, pack: ["3 Potions of Cure Light Wounds", "3 Scrolls of Phase Door"],
    worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ id: 1, race: "Bullroarer, the Hobbit", level: 10, speed: 120, hp: 200, maxHp: 200, grid: { x: 3, y: 2 } }], monsterRecall: () => "It can hit to attack (4d10), hit to attack (4d10)." });
  const run = async (persona: Persona) => { const world = doomed(); return (await playFork(world, { planner: plannerFor(world, { persona }), transport: null })).decision; };

  it("removes a fight expected to kill now while a way out exists, for the bold as for the timid", async () => {
    for (const persona of [plain({ boldness: 100 }), plain({ boldness: 0 })]) {
      const row = await run(persona);
      expect(goalsOf(row)).not.toContain("fight");
      expect(row.candidates.length).toBeGreaterThan(0);
    }
  });

  it("lets a death wish keep options the guard removes, and adds none that are not legal", async () => {
    const wish = plain({ boldness: 100 });
    const quirks = { ...wish.quirks, deathwish: { ...wish.quirks.deathwish, on: true, strength: 100 } } as Persona["quirks"];
    const guarded = goalsOf(await run(wish));
    const reckless = await run({ ...wish, quirks });
    expect(goalsOf(reckless).length).toBeGreaterThanOrEqual(guarded.length);
    for (const goal of guarded) expect(goalsOf(reckless)).toContain(goal);
    expect(goalsOf(reckless)).not.toContain("shoot");
  });
});

describe("a model's answer", () => {
  it("asks one question about the options that can be carried out", async () => {
    const transport = recordedTransport({ explore: 1 });
    const { decision } = await play("dl1-explore", { transport });
    expect(transport.requests).toHaveLength(1);
    const question = transport.requests[0]!.questions["goal"]!;
    expect(question.type).toBe("choice");
    expect(Object.keys((question as { criteria: object }).criteria).sort()).toEqual([...goalsOf(decision), "none_of_these"].sort());
    expect(Object.keys(transport.requests[0]!.questions).filter((name) => ["leave_now", "in_character"].includes(name))).toEqual([]);
  });

  it("follows the odds it gave: swapping two credible answers swaps the distribution and the command", async () => {
    const lawful = plain({}, 0);
    const down = await play("dl3-stock", { persona: lawful, answer: { descend: 0.6, explore: 0.3 } });
    const explore = await play("dl3-stock", { persona: lawful, answer: { descend: 0.3, explore: 0.6 } });
    expect(down.decision).toMatchObject({ source: "model", pick: "descend" });
    expect(explore.decision).toMatchObject({ source: "model", pick: "explore" });
    expect(oddsOf((await play("dl3-stock", { answer: { descend: 0.6, explore: 0.3 } })).decision, "descend")).toBeGreaterThan(oddsOf((await play("dl3-stock", { answer: { descend: 0.3, explore: 0.6 } })).decision, "descend"));
  });

  it("applies the persona once, by whichever side was told to weigh it", async () => {
    const persona = PERSONAS.berserker;
    const answer = { descend: 0.4, explore: 0.3 };
    const model = recordedTransport(answer);
    const code = recordedTransport(answer);
    const byModel = (await play("dl3-stock", { persona, transport: model })).decision;
    const byCode = (await play("dl3-stock", { persona, transport: code, personaOwner: "code" })).decision;
    expect(JSON.stringify(model.requests[0]!.state)).toContain(persona.name);
    expect(JSON.stringify(code.requests[0]!)).not.toContain(persona.name);
    const traits = (row: DecisionEvidence) => row.selection!.influences.filter((influence) => influence.kind === "trait").map((influence) => influence.owner);
    expect(new Set(traits(byModel))).toEqual(new Set(["model"]));
    expect(new Set(traits(byCode))).toEqual(new Set(["code"]));
    const neutral = (await play("dl3-stock", { persona: { ...plain(), name: persona.name }, answer })).decision;
    expect(byModel.selection!.base).toEqual(neutral.selection!.base);
    expect(oddsOf(byCode, "descend")).toBeGreaterThan(oddsOf(neutral, "descend"));
  });

  it("plays on by the same options and the same record when the server is gone, answers nonsense or picks nothing", async () => {
    const own = (await play("dl3-stock")).decision;
    for (const answer of [null, "not json", "{\"answers\":{}}", { none_of_these: 1 }]) {
      const { decision, command, asked } = await play("dl3-stock", { answer });
      expect(asked).toBe(1);
      expect(command).not.toBeNull();
      expect(goalsOf(decision)).toEqual(goalsOf(own));
      expect(decision.selection?.source).toBe("rules");
      expect(decision.selection?.base).toEqual(own.selection?.base);
    }
  });

  it("drops an answer that arrives after the game has moved on", async () => {
    const world = FORKS["dl3-stock"]();
    let revision = 0;
    const transport = recordedTransport(() => { revision += 1; return { descend: 1 }; });
    const rig = replayRig({ planner: plannerFor(world), transport, token: () => ({ epoch: 0, revision }) });
    await rig.step(world);
    rig.evidence.end("quit", "done");
    expect(rig.decisions.every((row) => row.source !== "model")).toBe(true);
  });
});

describe("keeping to a choice", () => {
  const walk = async (steps: number, setup: Setup, change?: (world: ReturnType<(typeof FORKS)[ForkId]>, step: number) => void) => {
    const world = FORKS["dl4-progress"]();
    const transport = setup.transport ?? recordedTransport({ descend: 0.9 });
    const rig = replayRig({ planner: plannerFor(world, { persona: plain({}, 0), ...setup }), transport });
    const offsets: Record<string, [number, number]> = { "4": [-1, 0], "6": [1, 0], "2": [0, 1], "8": [0, -1], "1": [-1, 1], "3": [1, 1], "7": [-1, -1], "9": [1, -1] };
    const codes: string[] = [];
    for (let n = 0; n < steps; n++) {
      change?.(world, n);
      const command = await rig.step(world);
      if (command === null) break;
      codes.push(command.code);
      if (command.code === "descend") break;
      const [dx, dy] = offsets[String(command.dir)] ?? [0, 0];
      const at = world.view.player().grid;
      world.moveTo({ x: at.x + dx, y: at.y + dy });
      world.advance(10);
    }
    rig.evidence.end("quit", "done");
    return { codes, transport, rows: rig.decisions };
  };

  it("walks the whole way to the stairs on one draw and one question", async () => {
    const { codes, transport, rows } = await walk(20, {});
    expect(codes.at(-1)).toBe("descend");
    expect(codes.length).toBeGreaterThan(5);
    expect(transport.requests).toHaveLength(1);
    expect(rows.filter((row) => row.selection?.roll != null || row.source === "model")).toHaveLength(1);
  });

  it("weighs the choice again when a creature wakes into view on the way", async () => {
    const { transport, rows } = await walk(6, {}, (world, n) => { if (n === 3) world.setMonsters([{ id: 9, race: "cave spider", level: 2, speed: 120, hp: 3, maxHp: 3, grid: { x: 15, y: 3 } }]); });
    expect(transport.requests.length).toBeGreaterThan(1);
    expect(new Set(rows.map((row) => row.frame)).size).toBeGreaterThan(1);
    expect(goalsOf(rows.at(-1)!).some((goal) => ["fight", "shoot"].includes(goal))).toBe(true);
  });
});

describe("what a memory does to a choice", () => {
  const spider: Experience = { family: "spider", goal: "fight", bad: 3, good: 0, lastTurn: 0 };

  it("makes the remembered mistake less likely on the same fork, with everything else the same", async () => {
    const before = (await play("dl2-engagement")).decision;
    const after = (await play("dl2-engagement", { experience: () => [spider] })).decision;
    expect(after.candidates).toEqual(before.candidates);
    expect(oddsOf(after, "fight")).toBeLessThan(oddsOf(before, "fight") * 0.6);
    expect(oddsOf(after, "fight")).toBeGreaterThan(0);
    expect(without(after.selection!, ["a memory of fight against spider"]).probabilities["fight"]).toBeCloseTo(oddsOf(before, "fight"), 10);
  });

  it("says nothing about a creature the memory is not about", async () => {
    const before = (await play("dl1-fight")).decision;
    expect((await play("dl1-fight", { experience: () => [spider] })).decision.selection).toEqual(before.selection);
  });

  it("tells the model the memory instead of applying it twice", async () => {
    const transport = recordedTransport({ fight: 0.4, shoot: 0.3 });
    const { decision } = await play("dl2-engagement", { transport, experience: () => [spider] });
    expect(JSON.stringify(transport.requests[0]!.state)).toContain("fight against spider went badly");
    expect(decision.selection!.influences.find((influence) => influence.kind === "memory")?.owner).toBe("model");
  });
});

describe("near-term goals and the planner", () => {
  it("call a level's way down open exactly when the planner offers it", async () => {
    for (const fork of ALL.filter((id) => id.startsWith("dl"))) {
      const world = FORKS[fork]();
      const near = nearCandidates(world.view, { terrain: world.terrain, persona: plain(), aims: [], memories: [], startDepth: world.view.player().depth, policy: "open" }).map((row) => row.kind);
      expect(near.includes("down"), fork).toBe(goalsOf((await play(fork)).decision).includes("descend"));
    }
  });
});

describe("searching for a way out with something behind", () => {
  const PACK = [4, 5, 6, 7].map((x) => ({ grid: { x, y: 4 }, race: "cave spider", level: 2, speed: 120, asleep: true, hp: 3, maxHp: 3 }));
  const HOUND = { grid: { x: 5, y: 2 }, race: "wild dog", level: 5, speed: 120, hp: 28, maxHp: 28 };
  const NO_STAIRS = ["##############", "#............#", "#............,", "#............#", "#............#", "##############"];

  /** A floor marked for departure by a pack that is out of sight again, and then what is in sight now. */
  function marked(monsters: Parameters<ReturnType<typeof suppliedWorld>["setMonsters"]>[0], options: { readonly map?: string[]; readonly hp?: number; readonly pack?: string[]; readonly persona?: Persona; readonly bite?: string } = {}) {
    const world = suppliedWorld({ map: options.map ?? NO_STAIRS, player: { cls: "Warrior", depth: 2, maxDepth: 2, level: 3, maxLevel: 3, hp: 44, maxHp: 44, blows: 200, toDam: 6 }, worn: ["a Dagger (1d4) (+0,+0)", "a Wooden Torch (5000 turns)"],
      monsters: PACK, monsterRecall: () => `It can bite to hurt (${options.bite ?? "1d8"}).` });
    world.setPack(options.pack ?? ["3 Rations of Food"]);
    world.moveTo({ x: 4, y: 2 });
    const planner = createGoalPlanner({ policy: "open", seed: () => "a", cfg: defaultCfg(), terrain: world.terrain, persona: options.persona ?? plain(), log: () => {}, now: () => 0, rng: () => 0.5 });
    planner.ask(world.view);
    const next = (now: typeof monsters, hp: number) => {
      world.advance(10);
      world.setMonsters(now);
      world.setPlayer({ hp });
      const q = planner.rules!(world.view, "rules");
      if (!("reflex" in q)) throw new Error("expected a decision");
      return q.context!.decision!;
    };
    return { next, first: next(monsters, options.hp ?? 42) };
  }

  it("weighs the search against the fight when a creature that keeps pace would bite all the way", () => {
    const { first } = marked([HOUND]);
    expect(first.candidates.map((row) => row.goal)).toEqual(expect.arrayContaining(["explore", "fight"]));
    expect(first.selection.settled).toBeUndefined();
    expect(first.selection.probabilities["fight"]).toBeGreaterThan(0.2);
    expect(first.selection.probabilities["explore"]).toBeGreaterThan(0.01);
  });

  it("keeps weighing for a moment after the pursuer steps out of sight", () => {
    const { next } = marked([HOUND]);
    expect(next([], 42).selection.settled).not.toBe("walk the population exit search before clearing replacements");
  });

  it("puts a carried way out on the same scale", () => {
    const { first } = marked([HOUND], { hp: 30, pack: ["3 Rations of Food", "3 Scrolls of Phase Door"] });
    expect(first.selection.settled).toBeUndefined();
    expect(first.selection.probabilities["phase"]).toBeGreaterThan(first.selection.probabilities["explore"]!);
  });

  it.each<[string, Parameters<typeof marked>[0], string]>([
    ["nothing is in sight", [], "1d8"],
    ["the creature is too slow to follow", [{ ...HOUND, speed: 100 }], "1d8"],
    ["the follower barely hurts", [{ ...HOUND, speed: 110 }], "1d1"],
  ])("still searches without a draw when %s", (_why, monsters, bite) => {
    const { first } = marked(monsters, { hp: 44, bite });
    expect(first).toMatchObject({ goal: "explore", selection: { settled: "walk the population exit search before clearing replacements" } });
  });

  it("takes a checked staircase with the same creature near", () => {
    const { first } = marked([{ ...HOUND, grid: { x: 11, y: 2 } }], { hp: 44, map: ["##############", "#............#", "#<...........,", "#............#", "#............#", "##############"] });
    expect(first).toMatchObject({ goal: "leave_level", selection: { settled: "follow the checked population exit" } });
  });

  it("offers the same options at the same prices to a coward and a berserker", () => {
    const [coward, berserker] = [PERSONAS.coward, PERSONAS.berserker].map((persona) => marked([HOUND], { persona }).first);
    expect(coward!.candidates).toEqual(berserker!.candidates);
    expect(coward!.selection.settled).toBeUndefined();
    expect(berserker!.selection.settled).toBeUndefined();
    expect(coward!.selection.probabilities["fight"]).toBeLessThan(berserker!.selection.probabilities["fight"]!);
  });
});
