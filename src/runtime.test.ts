import { describe, expect, it, vi } from "vitest";
import type { RunReport, AgentCommand } from "@rpgm-tools/neo-angband-core";
import { suppliedWorld, world } from "./harness.js";
import { createRuntime, messagesOnce, type SquireHost } from "./runtime.js";
import { indexedDbStore, memoryStore, type KvStore } from "./memory/kv.js";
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

describe("session reviews", () => {
  const corridor = () => suppliedWorld({ map: ["#######", "#.@...#", "#######"], player: { depth: 1, level: 5, maxLevel: 5, hp: 100, maxHp: 100 }, worn: ["a Dagger (1d4) (+0,+0)"], monsters: [{ id: 1, grid: { x: 3, y: 1 }, hp: 2, maxHp: 2 }], monsterRecall: () => "It can bite to hurt (1d1)." });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  async function play(rt: ReturnType<typeof createRuntime>, w: ReturnType<typeof corridor>): Promise<AgentCommand> {
    const controller = rt.controllerFor(defaultCfg(), w.terrain, () => { throw new Error("expected autonomous play"); });
    await settle();
    for (let attempt = 0; attempt < 10; attempt++) { const command = controller(w.view, w.act); if (command !== null) return command; await settle(); }
    throw new Error("no command");
  }

  it("reviews the session when the player takes the keyboard, with what the game said to each command", async () => {
    const lines: string[] = [];
    let hear: ((code: string, ok: boolean, turn: number) => void) | undefined;
    const store = memoryStore();
    const rt = createRuntime({ log: (line) => lines.push(line), onCommandResult: (listener) => { hear = listener; } }, { store });
    const w = corridor();
    const command = await play(rt, w);
    hear!(command.code, true, w.view.turn());
    w.advance(10);
    expect(rt.session()?.counts).toMatchObject({ decisions: 1, commands: 1, accepted: 1 });
    rt.recordCommand({ code: "hold" }, w.view);
    expect(rt.session()).toBeNull();
    const [report] = await rt.postmortems();
    expect(report).toMatchObject({ end: "handed back", counts: { commands: 1, accepted: 1, bySource: { model: 0 } } });
    expect(report!.reviews[0]!.commands[0]).toMatchObject({ code: command.code, accepted: true });
    expect(lines.some((line) => line.startsWith("postmortem: The player has the keyboard"))).toBe(true);
  });

  it("tries a report again at the next start when the store refused it", async () => {
    const inner = memoryStore();
    let full = true;
    const store: KvStore = { ...inner, async set(key, value) { if (full && key.startsWith("squire/postmortem/")) throw new Error("the disk is full"); await inner.set(key, value); } };
    const lines: string[] = [];
    const host = { log: (line: string) => lines.push(line), character: { key: () => "Hero", onRunEnd: () => {} } };
    const first = createRuntime(host, { store });
    await play(first, corridor());
    await first.close("quit", "The game let go of its mods.");
    expect(await first.postmortems()).toEqual([]);
    expect(lines.some((line) => line.includes("will try again at the next start"))).toBe(true);

    full = false;
    /* The next character has another run ID, as an heir would. */
    const second = createRuntime({ ...host, character: { key: () => "Heir", onRunEnd: () => {} } }, { store });
    expect((await second.postmortems()).map((report) => [report.end, report.reason, report.counts.commands])).toEqual([["quit", "The game let go of its mods.", 1]]);
    expect(await inner.keys("squire/session/")).toEqual([]);
  });

  it("recovers from the browser's own database when that refuses the report", async () => {
    const saved = new Map<string, unknown>();
    let full = true;
    const soon = (work: () => void): void => { setTimeout(work, 0); };
    const answer = <T>(result: T) => { const request = { result, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null }; soon(() => request.onsuccess?.()); return request; };
    const db = {
      objectStoreNames: { contains: () => true }, createObjectStore: () => {},
      transaction() {
        const writes: (() => void)[] = [];
        const tx = { error: new Error("the quota is used up"), oncomplete: null as (() => void) | null, onerror: null as (() => void) | null, onabort: null as (() => void) | null, refused: false,
          objectStore: () => ({
            get: (key: string) => answer(saved.get(key)), getAllKeys: () => answer([...saved.keys()] as unknown[]),
            put(value: unknown, key: string) { if (full && key.startsWith("squire/postmortem/")) tx.refused = true; else writes.push(() => { saved.set(key, structuredClone(value)); }); return answer(undefined as unknown); },
            delete(key: string) { writes.push(() => { saved.delete(key); }); return answer(undefined as unknown); },
          }) };
        soon(() => { if (tx.refused) tx.onabort?.(); else { for (const write of writes) write(); tx.oncomplete?.(); } });
        return tx;
      },
    };
    vi.stubGlobal("indexedDB", { open: () => answer(db) });
    try {
      const host = { log: () => {}, character: { key: () => "Hero", onRunEnd: () => {} } };
      const first = createRuntime(host, { store: indexedDbStore("first page") });
      await play(first, corridor());
      await first.close("quit", "The game let go of its mods.");
      expect([...saved.keys()].filter((key) => key.startsWith("squire/postmortem/"))).toEqual([]);

      full = false;
      const second = createRuntime(host, { store: indexedDbStore("second page") });
      expect((await second.postmortems()).map((report) => [report.end, report.reason])).toEqual([["quit", "The game let go of its mods."]]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("reviews a death once and a closed game once", async () => {
    let ended: ((report: RunReport) => void) | undefined;
    const store = memoryStore();
    const rt = createRuntime({ log: () => {}, character: { key: () => "Hero", onRunEnd: (listener) => { ended = listener; } } }, { store });
    const w = corridor();
    await play(rt, w);
    w.setPlayer({ hp: 0, dead: true });
    ended!({ outcome: "death", cause: "a jackal", key: "Hero", name: "Hero", race: "Human", cls: "Warrior", level: 5, maxLevel: 5, maxDepth: 1, depth: 1, gold: 0, turn: w.view.turn(), score: 0, scored: false, endedAt: 1, history: [], messages: [], belongings: [], sheet: null, birth: { name: "Hero", race: "Human", cls: "Warrior", stats: [10, 10, 10, 10, 10] } });
    await rt.close("quit", "The game let go of its mods.");
    expect((await rt.postmortems()).map((report) => [report.end, report.reason])).toEqual([["death", "a jackal"]]);
  });
});
