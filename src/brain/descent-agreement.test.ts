import { expect, it } from "vitest";
import { world } from "../harness.js";
import { defaultCfg } from "../settings.js";
import { createGoalPlanner } from "./goals.js";
import { defaultPersona, type Persona } from "../persona/persona.js";
import { missingPreparation } from "../strategy/readiness.js";
import type { World } from "../harness.js";

const recall = () => "It does not deign to chase intruders. It can hit to hurt (1d4).";

function cautious(): Persona {
  const persona = defaultPersona();
  persona.sliders.selfpreservation = 61;
  return persona;
}

function corridor(level: number, mold: boolean): World {
  return world({
    map: ["##########", "#.@......#", "#........#", "#.......>#", "##########"],
    player: { cls: "Warrior", depth: 1, level, maxLevel: level, hp: 39, maxHp: 39, light: 2, gold: 0 },
    worn: ["a Wooden Torch (5000 turns)"],
    pack: ["2 Rations of Food"],
    ...(mold ? { monsters: [{ id: 7, grid: { x: 2, y: 2 }, race: "grey mold", level: 3, hp: 12, maxHp: 12, raceFlags: ["NEVER_MOVE"] }], monsterRecall: recall } : {}),
  });
}

function planner(w: World, persona: Persona, logs: string[]) {
  w.advance(48265);
  return createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, persona, log: (line) => logs.push(line), reflex: true, chaos: false, now: () => 20 * 60 * 1000 });
}

it("walks a checked stair when descent is allowed and the delay is safe", () => {
  const w = corridor(3, false);
  const logs: string[] = [];
  const p = planner(w, cautious(), logs);
  expect(missingPreparation(w.view, 2, cautious()).map((gap) => gap.reason)).toEqual([
    "maximum character level 3.012",
    "1 healing potion",
    "1 usable escape",
  ]);
  const decision = p.rules!(w.view, "Squire plays by its own rules.");
  if (!("plan" in decision)) throw new Error("expected a descent plan");
  expect(decision.reflex).toContain("down staircase");
  expect(decision.plan.step(w.view, w.act)).toEqual({ code: "walk", dir: 6 });
  expect(logs.some((line) => line.includes("maximum character level"))).toBe(false);
});

it("holds an ordinary descent while the training minimum is unmet", () => {
  const w = corridor(1, false);
  const logs: string[] = [];
  const p = planner(w, cautious(), logs);
  const decision = p.rules!(w.view, "Squire plays by its own rules.");
  const offers = "context" in decision ? decision.context.offers.map((offer) => offer.goal) : [];
  expect(offers).not.toContain("descend");
  expect("reflex" in decision ? decision.reflex : "").not.toContain("down staircase");
  expect(p.trigger(w.view, { label: "explore", step: () => null })).toBeNull();
  if ("plan" in decision) expect(decision.plan.step(w.view, w.act)?.code).not.toBe("descend");
});

it("names the unsafe delay when the same observation allows descent and withholds the stair", () => {
  const w = corridor(3, true);
  const logs: string[] = [];
  const p = planner(w, cautious(), logs);
  const commands: Array<{ code: string; dir?: number } | null> = [];
  for (let i = 0; i < 5; i += 1) {
    const decision = p.rules!(w.view, "Squire plays by its own rules.");
    expect(p.trigger(w.view, "plan" in decision ? decision.plan : { label: "explore", step: () => null })).toBeNull();
    const command = "plan" in decision ? decision.plan.step(w.view, w.act) : null;
    commands.push(command);
    if (command === null) {
      const empty = logs.filter((line) => line.includes("ended without a command"));
      expect(empty.at(-1) ?? "").not.toContain("maximum character level");
    }
  }
  const audits = logs.filter((line) => line.includes("Goal audit"));
  expect(audits.length).toBeGreaterThan(0);
  expect(audits.every((line) => line.includes("descend=excluded by journey: Unsafe to wait here."))).toBe(true);
  expect(audits.some((line) => line.includes("maximum character level"))).toBe(false);
  expect(logs.some((line) => line.includes("\"decision\":\"descend\"") && line.includes("\"allowed\":true") && line.includes("\"routeChecked\":true"))).toBe(true);
  expect(commands.some((command) => command?.code === "descend" || command?.code === "walk" && command.dir === 6)).toBe(false);
});
