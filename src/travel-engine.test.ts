import { describe, expect, it } from "vitest";
import { run, suppliedWorld as world } from "./harness.js";
import { defaultCfg } from "./settings.js";
import { isStop } from "./mission.js";
import { autoexplore } from "./missions/autoexplore.js";
import { createGoalPlanner, type GoalDigest } from "./brain/goals.js";
import type { Answer } from "./brain/systemone.js";
import type { Question } from "./brain/brain.js";

const CORRIDOR = ["########", "#.@....#", "#.#### #", "########"];

function planner(w: ReturnType<typeof world>) {
  return createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false });
}

type Asked = ReturnType<ReturnType<typeof createGoalPlanner>["ask"]>;

function asked(q: Asked): Question<GoalDigest> {
  if ("handBack" in q) throw new Error(`expected a question, got a hand-back: ${q.handBack}`);
  if ("reflex" in q) throw new Error(`expected a question, got a reflex: ${q.reflex}`);
  return q;
}

function pick(choice: string): Readonly<Record<string, Answer>> {
  return { goal: { type: "choice", choice, confidence: 0.9, probabilities: { [choice]: 0.9 } } };
}

function planFor(w: ReturnType<typeof world>, goal: string) {
  const p = planner(w);
  const choice = p.choose(pick(goal), asked(p.ask(w.view)).context, w.view);
  if (!("plan" in choice)) throw new Error("expected a plan");
  return choice.plan;
}

const STAIRS = { map: ["#####", "#@.>#", "#####"], player: { depth: 2, maxDepth: 2 }, travelPath: (to: { x: number; y: number }) => [to] };

describe("engine travel", () => {
  it("walks to the stairs with the engine's navigate command", () => {
    const w = world(STAIRS);
    const plan = planFor(w, "descend");
    expect(plan.step(w.view, w.act)).toEqual({ code: "navigate-down" });
  });

  it("walks its own steps to stairs the game has no route to", () => {
    const w = world({ ...STAIRS, travelPath: () => null });
    expect(planFor(w, "descend").step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("walks its own steps while a sleeping creature is in view", () => {
    const w = world({ map: ["#######", "#@.>..#", "#######"], player: { depth: 2, maxDepth: 2 }, travelPath: (to: { x: number; y: number }) => [to], monsters: [{ grid: { x: 5, y: 1 }, asleep: true }] });
    expect(planFor(w, "descend").step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("falls back to steps when the game refuses the engine command", () => {
    const w = world(STAIRS);
    const plan = planFor(w, "descend");
    expect(plan.step(w.view, w.act)).toEqual({ code: "navigate-down" });
    /* No game time passed, so the command changed nothing: step instead. */
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("walks step by step when the engine route passes next to a sleeping creature", () => {
    const line = (to: { x: number; y: number }) => [{ x: 2, y: 1 }, { x: 3, y: 1 }, { x: 4, y: 1 }, to];
    const w = world({ map: ["#######", "#@...>#", "#.....#", "#######"], player: { depth: 2, maxDepth: 2 }, travelPath: line,
      monsters: [{ grid: { x: 3, y: 2 }, race: "floating eye", level: 1, asleep: true }] });
    expect(planFor(w, "descend").step(w.view, w.act)).toMatchObject({ code: "walk" });
  });

  it("walks step by step when the route to another known staircase passes a sleeping creature", () => {
    /* The near stair's route is clear, but the game may choose the far one, whose route passes the eye. */
    const route = (to: { x: number; y: number }) => to.x === 3
      ? [{ x: 2, y: 1 }, to]
      : [{ x: 1, y: 2 }, { x: 1, y: 3 }, { x: 1, y: 4 }, to];
    const map = ["#######", "#@.>..#", "#.#####", "#..####", "#>#####", "#######"];
    const eye = { grid: { x: 2, y: 3 }, race: "floating eye", level: 1, asleep: true };
    const w = world({ map, player: { depth: 2, maxDepth: 2 }, travelPath: route, monsters: [eye] });
    expect(planFor(w, "descend").step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
    const clear = world({ map, player: { depth: 2, maxDepth: 2 }, travelPath: route });
    expect(planFor(clear, "descend").step(clear.view, clear.act)).toEqual({ code: "navigate-down" });
  });

  it("walks step by step when the engine route crosses ground that burns", () => {
    const line = (to: { x: number; y: number }) => [{ x: 2, y: 1 }, { x: 3, y: 1 }, { x: 4, y: 1 }, to];
    const w = world({ map: ["#######", "#@.~.>#", "#.....#", "#######"], player: { depth: 2, maxDepth: 2 }, travelPath: line });
    expect(planFor(w, "descend").step(w.view, w.act)).not.toEqual({ code: "navigate-down" });
  });

  it("falls back to steps when the view has no engine route read", () => {
    const w = world({ map: ["#####", "#@.>#", "#####"], player: { depth: 2, maxDepth: 2 } });
    expect(planFor(w, "descend").step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("falls back to steps while an awake creature is in sight", () => {
    const w = world({
      map: ["#######", "#@....#", "#.....#", "#....>#", "#######"],
      player: { depth: 2, maxDepth: 2 },
      monsters: [{ grid: { x: 5, y: 1 }, race: "harmless watcher", level: 0, raceFlags: ["NEVER_BLOW"] }],
      travelPath: (to: { x: number; y: number }) => [to],
    });
    expect(planFor(w, "descend").step(w.view, w.act)?.code).toBe("walk");
  });

  it("walks one step at a time within the early stair leash", () => {
    const w = world({ map: CORRIDOR, travelPath: (to: { x: number; y: number }) => [to] });
    const plan = planFor(w, "explore");
    expect(plan.step(w.view, w.act)?.code).toBe("walk");
  });

  it("keeps exploration to single steps so the game-turn budget can stop it", () => {
    const open = ["#########", "#.......#", "#.@....  ", "#.......#", "#########"];
    const w = world({ map: open, player: { level: 20, maxLevel: 20 }, travelPath: (to: { x: number; y: number }) => [to] });
    const plan = planFor(w, "explore");
    const command = plan.step(w.view, w.act);
    expect(command?.code).toBe("walk");
  });

  it("walks toward a frontier while a creature is awake", () => {
    const w = world({ map: CORRIDOR, monsters: [{ grid: { x: 5, y: 1 }, race: "cave orc", level: 10 }], travelPath: (to: { x: number; y: number }) => [to] });
    expect(planFor(w, "explore").step(w.view, w.act)?.code).toBe("walk");
  });

  it("falls back to steps after the game refuses the engine command", () => {
    const w = world({ map: CORRIDOR, travelPath: (to: { x: number; y: number }) => [to] });
    const errand = run(w, autoexplore());
    errand.begin();
    const first = errand.step();
    if (isStop(first)) throw new Error(`expected a command, got ${first.stop.reason}`);
    expect(first.command.code).toBe("run");
    /* The same game turn means the run was refused, so the mission steps. */
    const second = errand.step();
    if (isStop(second)) throw new Error(`expected a command, got ${second.stop.reason}`);
    expect(second.command.code).toBe("walk");
  });
});

describe("fleeing", () => {
  const ROOM = ["#######", "#@...>#", "#.....#", "#.....#", "#######"];

  it("heads for the nearest staircase", () => {
    const w = world({ map: ROOM, monsters: [{ grid: { x: 1, y: 3 }, race: "cave orc", level: 10, speed: 100 }], travelPath: (to: { x: number; y: number }) => [to] });
    const plan = planFor(w, "retreat");
    expect(plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  });

  it("takes the stairs on arrival", () => {
    const w = world({ map: ROOM, monsters: [{ grid: { x: 1, y: 3 }, race: "cave orc", level: 10, speed: 100 }] });
    const plan = planFor(w, "retreat");
    plan.step(w.view, w.act);
    w.moveTo({ x: 5, y: 1 });
    expect(plan.step(w.view, w.act)).toEqual({ code: "descend" });
  });

  it("backs up three steps when no staircase is known", () => {
    const w = world({ map: ["########", "#......#", "#..@...#", "#......#", "########"], monsters: [{ grid: { x: 2, y: 2 }, race: "cave orc", level: 10, speed: 100 }] });
    const plan = planFor(w, "retreat");
    for (let i = 0; i < 3; i++) expect(plan.step(w.view, w.act)?.code).toBe("walk");
    expect(plan.step(w.view, w.act)).toBeNull();
  });

  it("says in the criteria where the retreat goes", () => {
    const withStairs = world({ map: ROOM, monsters: [{ grid: { x: 1, y: 3 }, race: "cave orc", level: 10, speed: 100 }] });
    const offers = asked(planner(withStairs).ask(withStairs.view)).context.offers;
    expect(offers.find((o) => o.goal === "retreat")?.criteria).toContain("staircase");

    const noStairs = world({ map: ["########", "#......#", "#..@...#", "#......#", "########"], monsters: [{ grid: { x: 2, y: 2 }, race: "cave orc", level: 10, speed: 100 }] });
    const away = asked(planner(noStairs).ask(noStairs.view)).context.offers;
    expect(away.find((o) => o.goal === "retreat")?.criteria).toContain("three steps");
  });
});
