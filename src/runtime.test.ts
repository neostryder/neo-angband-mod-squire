import { describe, expect, it } from "vitest";
import type { RunReport, AgentCommand } from "@rpgm-tools/neo-angband-core";
import { suppliedWorld, world } from "./harness.js";
import { createRuntime, messagesOnce, type SquireHost } from "./runtime.js";
import { memoryStore } from "./memory/kv.js";
import { defaultCfg } from "./settings.js";

it("delivers terminal histories through the host callback once and rejects an old character report", async () => {
  const lines: string[] = [];
  let identity = "first";
  let ended: ((report: RunReport) => void) | undefined;
  const host: SquireHost = { log: (line) => lines.push(line), character: { key: () => identity, onRunEnd: (listener) => { ended = listener; } } };
  const w = suppliedWorld({ map: ["#######", "#.@...#", "#######"], player: { depth: 1, level: 5, maxLevel: 5, hp: 100, maxHp: 100, blows: 100 },
    worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ id: 1, grid: { x: 3, y: 1 }, hp: 2, maxHp: 2 }], monsterRecall: () => "It can bite to hurt (1d1)." });
  const rt = createRuntime(host, { store: memoryStore() });
  const controller = rt.controllerFor(defaultCfg(), w.terrain, () => { throw new Error("expected autonomous play"); });
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  await flush();
  for (let index = 0; index < 21; index++) {
    let command: AgentCommand | null = null;
    for (let attempt = 0; attempt < 10 && command === null; attempt++) { command = controller(w.view, w.act); await flush(); }
    expect(command).not.toBeNull();
    w.advance(10);
    w.setPlayer({ hp: 99 - index, exp: w.view.player().exp + 1 });
    w.setMonsters([{ id: index + 2, grid: { x: 3, y: 1 }, hp: 2, maxHp: 2 }]);
  }
  const report: RunReport = { outcome: "death", cause: "a soldier", key: "first", name: "Hero", race: "Human", cls: "Warrior", level: 5, maxLevel: 5, maxDepth: 1, depth: 1,
    gold: 0, turn: w.view.turn(), score: 0, scored: false, endedAt: 1000, history: [], messages: [], belongings: [], sheet: null,
    birth: { name: "Hero", race: "Human", cls: "Warrior", stats: [10, 10, 10, 10, 10, 10] } };
  ended!(report);
  ended!(report);
  identity = "second";
  ended!(report);
  await flush();
  const events = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  expect(events.filter((event) => event.event === "death-actions").flatMap((event) => event.actions ?? [])).toHaveLength(20);
  expect(events.filter((event) => event.event === "combat-episode")).toHaveLength(1);
  expect(events.filter((event) => event.event === "character-end")).toMatchObject([{ key: "first", outcome: "death" }]);
  expect(events.filter((event) => event.event === "run-end-ignored").map((event) => event.reason)).toEqual(["duplicate", "character-key-mismatch"]);
});

describe("messagesOnce", () => {
  it("drains the game's message buffer once and gives every reader the same lines", () => {
    const w = world({ map: ["###", "#@#", "###"] });
    let buffer = ["You feel something in the air.", "You hear a door burst open!"];
    let drains = 0;
    const live = {
      ...w.view,
      messages: () => {
        drains += 1;
        const out = buffer;
        buffer = [];
        return out;
      },
    };
    const view = messagesOnce(live);
    expect(view.messages()).toEqual(["You feel something in the air.", "You hear a door burst open!"]);
    expect(view.messages()).toEqual(["You feel something in the air.", "You hear a door burst open!"]);
    expect(drains).toBe(1);
  });
});
