import { describe, expect, it } from "vitest";
import { loadPackRecords } from "@rpgm-tools/neo-angband-content/pack";
import { createGoalPlanner } from "./brain/goals.js";
import { recordedTransport, replayRig, type Rig, type Transport } from "./decision/replay.js";
import { engineRun } from "./engine.fixture.js";
import { defaultPersona } from "./persona/persona.js";
import { defaultCfg } from "./settings.js";
import { terrainFromRecords, terrainRecords } from "./terrain.js";

const TIMEOUT = 60_000;
const terrain = terrainFromRecords(terrainRecords(loadPackRecords("terrain")));

/** Answers that want the stairs down first and new ground second, given to a character that always takes the likeliest option. */
const DOWNWARD = { descend: 0.6, explore: 0.4, shoot: 0.3, fight: 0.2, rest: 0.1, shop: 0.05 };

/**
 * Play the real game from one level until the character leaves it or `commands`
 * have been sent. A new character cannot survive the deeper levels, so its hit
 * points are topped up: this checks that Squire's choices are carried out, and
 * says nothing about how well they are made.
 */
async function play(seed: number, depth: number, transport: Transport | null, commands = 60): Promise<{ readonly rig: Rig; readonly left: number | null; readonly sent: number; readonly turns: number }> {
  let turn = 0;
  let first: number | null = null;
  let sent = 0;
  let left: number | null = null;
  const base = defaultPersona();
  const persona = { ...base, sliders: { ...base.sliders, lawchaos: 0 } };
  const now = (): number => turn * 100;
  const rig = replayRig({ planner: createGoalPlanner({ policy: "open", seed: () => String(seed), cfg: defaultCfg(), terrain, persona, log: () => {}, now, rng: () => 0.5 }), transport, now });
  const run = engineRun({ seed, depth }, (view, act) => {
    const player = run.game.state.actor.player;
    player.mhp = 400;
    player.chp = 400;
    turn = view.turn();
    first ??= turn;
    if (view.player().depth !== depth) left = view.player().depth;
    rig.evidence.observe(view);
    if (left !== null || sent >= commands) return null;
    const command = rig.brain.controller(view, act);
    if (command !== null) sent += 1;
    return command;
  });
  for (let waits = 0; left === null && sent < commands && waits < 400; waits++) {
    if (run.pump() === "dead") break;
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  }
  rig.evidence.end("quit", "the test is over");
  return { rig, left, sent, turns: turn - (first ?? turn) };
}

describe("on the real game", () => {
  it.each([[0, 2], [1, 2], [2, 8], [3, 3], [4, 4]])("takes a real staircase down from level %i", async (depth, seed) => {
    const transport = recordedTransport(DOWNWARD);
    const { rig, left } = await play(seed, depth, transport);
    expect(left).toBe(depth + 1);
    expect(transport.requests.length).toBeGreaterThan(0);
    const last = rig.decisions.at(-1)!;
    expect(last.pick).toBe("descend");
    expect(last.commands.at(-1)?.code).toBe("descend");
    expect(last.outcome).toMatchObject({ depth: 1 });
  }, TIMEOUT);

  it("plays on by its own odds when no server answers, choosing only among what it listed", async () => {
    const { rig, sent, turns } = await play(1, 1, recordedTransport(null), 25);
    expect(sent).toBe(25);
    expect(turns).toBeGreaterThan(100);
    expect(rig.decisions.length).toBeGreaterThan(0);
    for (const row of rig.decisions) {
      expect(row.model).toBeNull();
      if (row.pick !== null) expect(row.candidates.map((candidate) => candidate.goal)).toContain(row.pick);
    }
  }, TIMEOUT);
});
