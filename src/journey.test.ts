import { describe, expect, it } from "vitest";
import { playJourney, type JourneyOptions, type JourneyResult } from "./journey.fixture.js";
import { createGoalPlanner } from "./brain/goals.js";
import type { AgentActions, AgentView } from "./host-adapter.js";
import { loadPackRecords } from "@rpgm-tools/neo-angband-content/pack";
import { isAttack, isFlight } from "./decision/candidates.js";
import type { DecisionEvidence } from "./decision/evidence.js";
import { playFork } from "./decision/replay.js";
import { archetype, defaultPersona, type Persona } from "./persona/persona.js";
import { defaultCfg } from "./settings.js";
import { terrainFromRecords, terrainRecords } from "./terrain.js";

/**
 * Whole games from birth in town, through the real engine, with nothing given to the character.
 *
 * One run that arrives shows that the way is open from end to end. It says nothing about how often a character gets there.
 */

const TIMEOUT = 240_000;
const terrain = terrainFromRecords(terrainRecords(loadPackRecords("terrain")));
const warrior: Omit<JourneyOptions, "commands"> = { seed: 3, race: "Half-Troll", cls: "Warrior", persona: defaultPersona(), goal: 4 };

/** Everything that changing level could have been used to change behind the game's back. */
function unbroken(run: JourneyResult): void {
  for (const { before, after } of run.arrivals) {
    expect({ hp: after.hp, maxHp: after.maxHp, gold: after.gold, exp: after.exp, level: after.level, items: after.items })
      .toEqual({ hp: before.hp, maxHp: before.maxHp, gold: before.gold, exp: before.exp, level: before.level, items: before.items });
    expect(Math.abs(after.depth - before.depth)).toBeGreaterThan(0);
  }
  run.arrivals.slice(1).forEach(({ before }, index) => expect(before.depth).toBe(run.arrivals[index]!.after.depth));
}

describe("one character from town", () => {
  it("shops, goes down and reaches dungeon level 4 by Squire's own rules", async () => {
    const run = await playJourney({ ...warrior, commands: 800 });
    expect(run).toMatchObject({ answers: "rules", requests: 0, end: "arrived", deepest: 4 });
    expect(run.start).toMatchObject({ depth: 0, level: 1, exp: 0 });
    expect(run.spent).toBeGreaterThan(0);
    for (const depth of [1, 2, 3, 4]) expect(run.arrivals.map((row) => row.after.depth)).toContain(depth);
    unbroken(run);
  }, TIMEOUT);

  it("plays the same game twice from the same seed", async () => {
    const one = await playJourney({ ...warrior, commands: 400 });
    /* A different game in between would show anything one run leaves behind for the next. */
    await playJourney({ ...warrior, seed: 11, commands: 60 });
    const two = await playJourney({ ...warrior, commands: 400 });
    const played = ({ finish, arrivals, trades, codes, picks, messages, postmortem }: JourneyResult) => ({ finish, arrivals, trades, codes, picks, messages, lines: postmortem?.lines });
    expect(played(two)).toEqual(played(one));
  }, TIMEOUT);

  it("follows a recording that stands in for a model, and says so", async () => {
    const run = await playJourney({ ...warrior, commands: 90, recorded: { shop: 0.5, descend: 0.4, explore: 0.3 } });
    expect(run.answers).toBe("recording");
    expect(run.requests).toBeGreaterThan(0);
    expect(run.postmortem?.counts.bySource.model).toBeGreaterThan(0);
    unbroken(run);
  }, TIMEOUT);
});

describe("three personas in the same moments of one run", () => {
  it("see the same options at the same prices, and keep every one of them possible", async () => {
    const personas: Readonly<Record<string, Persona>> = { default: defaultPersona(), coward: archetype("coward"), berserker: archetype("berserker") };
    const act = new Proxy({}, { get: (_target, code) => (...args: unknown[]) => ({ code, args }) }) as AgentActions;
    /* What a character wants from the shops, and a trip to town it has set its mind on, are its own. The world and its dangers are not. */
    const shared = (decision: DecisionEvidence) => decision.candidates.filter((row) => row.goal !== "shop").map((row) => ({ ...row, costs: (row.costs ?? []).filter((cost) => cost.kind !== "trip under way") }));
    const views: AgentView[] = [];
    await playJourney({ ...warrior, commands: 200, onDecision: (record, view) => {
      if (record.context?.reflex === undefined && (record.context?.offers?.length ?? 0) > 1 && views.length < 12) views.push(view);
    } });
    expect(views.length).toBeGreaterThan(4);
    const press = { coward: 0, berserker: 0 };
    let weighed = 0;
    for (const view of views) {
      const rows = await Promise.all(Object.entries(personas).map(async ([name, persona]) => {
        const planner = createGoalPlanner({ policy: "open", seed: () => "same", cfg: defaultCfg(), terrain, persona, log: () => {}, now: () => 0, rng: () => 0.5 });
        return { name, decision: (await playFork({ view, act }, { planner, transport: null })).decision };
      }));
      for (const { name, decision } of rows) {
        expect(shared(decision), name).toEqual(shared(rows[0]!.decision));
        const odds = decision.selection?.probabilities ?? {};
        /* A step that is taken without weighing the rest has no odds to compare. */
        if (decision.selection?.settled !== undefined) continue;
        weighed += 1;
        for (const candidate of decision.candidates) expect(odds[candidate.goal], `${name} ${candidate.goal}`).toBeGreaterThan(0);
        if (name === "coward" || name === "berserker") for (const candidate of decision.candidates) press[name] += (odds[candidate.goal] ?? 0) * (isAttack(candidate.goal) || candidate.goal === "descend" ? 1 : isFlight(candidate.goal) ? -1 : 0);
      }
    }
    expect(weighed).toBeGreaterThan(6);
    expect(press.berserker).toBeGreaterThan(press.coward);
  }, TIMEOUT);
});
