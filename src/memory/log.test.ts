import { expect, it } from "vitest";
import { memoryStore } from "./kv.js";
import { createDecisionLog, deleteRun, listRuns, writeRecord, createDiagnosticLog } from "./log.js";
import { inventoryFacts } from "../strategy/readiness.js";
import { suppliedWorld } from "../harness.js";

const input = {
  at: 1, turn: 1, trigger: "start", backend: "Jev", question: "move", choice: "north",
  confidence: 0.8, probs: { north: 0.8 }, state: {}, options: ["north"], plan: "walk north",
  latencyMs: 5, inputTokens: 20, outputTokens: 1, estimatedTokens: false,
};

it.each(["descent-decision", "town-decision", "offer-set"])("suppresses volatile %s fields and reports bounded repeats", (event) => {
  let time = 0;
  const lines: string[] = [];
  const records = createDiagnosticLog((line) => lines.push(line), () => time);
  const events = () => lines.map((line) => JSON.parse(line)).filter((row) => row.event === event);
  const record = (turn: number) => ({ event, id: `s${String(turn)}`, character: 0, turn, depth: 1, destination: 2,
    frame: String(turn), token: { revision: turn }, decision: "explore", allowed: true,
    candidates: [["explore", -1 - turn / 10000, null], ["descend", 10 + turn / 10000, null]],
    requirements: [{ name: "healing", accepted: false, satisfiable: false, value: turn / 100, threshold: 1 + turn / 10000 }] });
  for (let turn = 0; turn < 20; turn++) { time = turn * 100; records.decision(record(turn), 1); }
  expect(events()).toHaveLength(1);
  time = 29999;
  records.decision(record(20), 1);
  expect(events()).toHaveLength(1);
  time = 30000;
  records.decision(record(21), 1);
  expect(events().at(-1)).toMatchObject({ repeats: 20, firstTurn: 1, lastTurn: 20 });
  records.decision({ ...record(22), decision: "descend" }, 1);
  records.decision({ ...record(23), decision: "descend", destination: 3 }, 1);
  records.decision({ ...record(24), decision: "descend", destination: 3, candidates: [["descend", 10, "no-light"]] }, 1);
  expect(events()).toHaveLength(5);
});

it("scales the repeat interval and compares candidate sets independent of order", () => {
  let time = 0;
  const lines: string[] = [];
  const records = createDiagnosticLog((line) => lines.push(line), () => time);
  const events = () => lines.map((line) => JSON.parse(line)).filter((row) => row.event === "offer-set");
  const record = { event: "offer-set", character: 0, turn: 0, candidates: [["explore", 0, 0, 40, null], ["rest", 0, 0, 40, null]], exclusions: [["fight", "no-target"]] };
  records.decision(record, 1.5);
  time = 30000;
  records.decision({ ...record, turn: 10, candidates: [...record.candidates].reverse() }, 1.5);
  expect(events()).toHaveLength(1);
  time = 45000;
  records.decision({ ...record, turn: 20 }, 1.5);
  expect(events().at(-1)).toMatchObject({ repeats: 1, firstTurn: 10, lastTurn: 10 });
  records.decision({ ...record, turn: 21, exclusions: [["fight", "unsafe-route"]] }, 1.5);
  expect(events()).toHaveLength(3);
});

it("writes unmet requirements and source sentences once per session in compact decisions", () => {
  const lines: string[] = [];
  const log = (line: string) => { lines.push(line); };
  const records = createDiagnosticLog(log);
  const why = "a town route and purchase gold exist; entered stock permits buying or stock is unverified";
  const record = { event: "descent-decision", id: "s1", character: 0, turn: 10, depth: 1, destination: 2, frame: "frame", token: { revision: 10 },
    decision: "explore", allowed: false, routeChecked: false, repeats: 0, firstTurn: 10, lastTurn: 10,
    candidates: [["recover", -0.75, "no-safe-recovery"], ["fight", -1.5, "no-useful-encounter"], ["explore", -1.25, null], ["descend", 10, "no-checked-down-route"], ["resupply", 0, "no-valuable-purchase-route"]],
    weights: { progress: 3, uncertainty: 1.55, engagement: 1.15, training: 0.75, travel: 1.15, exploration: 1.25 },
    requirements: [{ name: "food", value: 3, threshold: 2, accepted: true, satisfiable: true, why }, { name: "healing", value: 0, threshold: 1, accepted: false, satisfiable: true, why }] };
  records.write(record);
  createDiagnosticLog(log).write({ ...record, id: "s2", character: 1 });
  const events = lines.map((line) => JSON.parse(line));
  const decisions = events.filter((event) => event.event === "descent-decision");
  expect(decisions).toHaveLength(2);
  expect(decisions[0].unmet).toEqual([["healing", 0, 1, true, expect.any(String)]]);
  expect(decisions[0].requirements).toBeUndefined();
  expect(decisions[0].frame).toBeUndefined();
  expect(events.filter((event) => event.event === "diagnostic-source" && event.text === why)).toHaveLength(1);
  expect(events.find((event) => event.id === decisions[0].unmet[0][4]).text).toBe(why);
  expect(events.find((event) => event.id === decisions[0].weights).weights).toEqual(record.weights);
  expect(lines.filter((line) => line.includes('"event":"descent-decision"')).every((line) => Buffer.byteLength(line) < 600)).toBe(true);
});

it("samples unchanged exploration commands while retaining every other action", () => {
  let time = 0;
  const lines: string[] = [];
  const records = createDiagnosticLog((line) => lines.push(line), () => time);
  const command = { event: "action-command", id: "a1", goal: "explore", command: { code: "walk", dir: 6 } };
  expect(records.actionCommand(command, "safe", true)).toBe(true);
  time = 100;
  expect(records.actionCommand({ ...command, id: "a2" }, "safe", true)).toBe(false);
  time = 1000;
  expect(records.actionCommand({ ...command, id: "a3" }, "safe", true)).toBe(true);
  time = 1100;
  expect(records.actionCommand({ ...command, id: "a4" }, "injured", true)).toBe(true);
  expect(records.actionCommand({ ...command, id: "a5", command: { code: "search" } }, "injured", true)).toBe(true);
  for (const goal of ["fight", "shop", "retreat"]) expect(records.actionCommand({ ...command, goal }, "safe", false)).toBe(true);
  expect(lines).toHaveLength(7);
});

it("counts suppressed decisions across minute boundaries including cached repeats", () => {
  let time = 0;
  const records = createDiagnosticLog(() => {}, () => time);
  for (const event of ["descent-decision", "town-decision", "offer-set"]) {
    const record = { event, turn: 0, decision: "explore" };
    records.decision(record, 1);
    records.decision({ ...record, turn: 1 }, 1);
    expect(records.repeat(event, 2, 1)).toBe(true);
  }
  expect(records.takeCounters()).toEqual(Object.fromEntries(["descent-decision", "town-decision", "offer-set"].map((event) => [event, { emitted: 1, suppressed: 2 }])));
  expect(records.takeCounters()["descent-decision"]).toEqual({ emitted: 0, suppressed: 0 });
  time = 30000;
  records.decision({ event: "descent-decision", turn: 3, decision: "explore" }, 1);
  expect(records.takeCounters()["descent-decision"]).toEqual({ emitted: 1, suppressed: 0 });
});

it.each([0.5, 1, 1.5])("keeps 30 minutes at observed event rates below 6 MiB with interval scale %s", (scale) => {
  let time = 0;
  let bytes = 0;
  let minutes = 0;
  const totals: Record<string, { emitted: number; suppressed: number }> = {};
  const records = createDiagnosticLog((line) => {
    bytes += Buffer.byteLength(`2026-11-16T00:00:00.000Z INFO  [mod:squire] ${line}\n`);
    if (JSON.parse(line).event === "inventory-minute") minutes++;
  }, () => time);
  const requirements = ["level", "healing", "escapes", "food"].map((name) => ({ name, value: 0, threshold: 1, accepted: false, satisfiable: false, why: "no checked source on this level" }));
  const weights = { progress: 3, uncertainty: 1.55, engagement: 1.15, training: 0.75, travel: 1.15, exploration: 1.25 };
  const forecast = { hp: { lower: 2, mean: 20, upper: 80, exact: false }, scenario: 30, horizon: 10, actions: 2, complete: false, recontact: 8, endpoint: "position:3,4", loss: { lower: 0, mean: 4, upper: 12 }, assumptions: ["unknown-hp", "poison-duration"] };
  const facts = inventoryFacts(suppliedWorld({ map: ["#####", "#<@>#", "#####"], pack: ["8 Flasks of Oil"] }).view, 0);
  records.write({ event: "character-birth", character: 0, turn: 0, depth: 1, ...facts });
  for (let tick = 0; tick < 30 * 60 * 28; tick++) {
    time = tick * 1000 / 28;
    const turn = Math.floor(tick * 40 / 28);
    const depth = 1 + Math.floor(time / 180000);
    const base = { id: `s${String(tick)}`, character: 0, turn, depth, levelId: depth, frame: String(tick), token: { revision: tick } };
    const decision = Math.floor(time / 15000) % 2 === 0 ? "explore" : "descend";
    if (tick % 4 === 0) records.decision({ ...base, event: "descent-decision", destination: depth + 1, decision, allowed: true, routeChecked: true, requirements, weights,
      debt: { level: 1, maxHp: 0, healing: 1, escapes: 1, food: 1, poison: 0 }, candidates: [["recover", -0.75, "no-safe-recovery"], ["fight", -1.5, "no-useful-encounter"], ["explore", -1.25, null], ["descend", 10 + tick / 1000000, null], ["resupply", 0, "no-valuable-purchase-route"]] }, scale);
    if (tick % 40 === 0) records.decision({ ...base, event: "town-decision", destination: 0, decision: "rank town lower; purchase or route lost value", actionable: false, requirements, weights,
      candidates: [["resupply", 800 + tick / 1000000, "no-affordable-unmet-purchases"]], restockValue: 0, restockCost: 800 }, scale);
    if (tick % 56 === 0) {
      records.decision({ ...base, event: "offer-set", candidates: [[decision, 0.02, 0, 40, null]], exclusions: [["fight", "not offered: no visible target within pursuit reach"], ["rest", "not offered: preconditions absent"]] }, scale);
      records.write({ ...base, event: "action-offer", goal: decision, action: { goal: decision, frame: base.frame }, forecast, carried: [0, 0, 0, 0, 5000] });
    }
    if (tick % 7 === 0) {
      const routine = time % 60000 < 48000;
      const goal = routine ? "explore" : time % 60000 < 56000 ? "fight" : "shop";
      const command = { code: routine ? "walk" : goal === "fight" ? "melee" : "buy", dir: 6 };
      const emitted = records.actionCommand({ ...base, event: "action-command", decision: `a${String(tick)}`, goal, command }, String(depth), routine);
      if (emitted) records.write({ ...base, event: "action-result", decision: `a${String(tick)}`, command: command.code, result: "observed-change", elapsed: 10, hpDelta: routine ? 0 : -1, goldDelta: goal === "shop" ? -20 : 0, resourcesDelta: [0, 0, 0, 0, 0], moved: routine });
    }
    if (tick % 280 === 0) records.write({ ...base, event: "action-refused", goal: "phase", command: { code: "read" }, reason: "the selected scroll is no longer carried" });
    if ((tick + 1) % (60 * 28) === 0) {
      const decisionEvents = records.takeCounters();
      for (const [event, count] of Object.entries(decisionEvents)) { const total = totals[event] ??= { emitted: 0, suppressed: 0 }; total.emitted += count.emitted; total.suppressed += count.suppressed; }
      records.write({ ...base, event: "inventory-minute", ...facts, food: 0, cures: 0, escapes: 0, lightTurns: 5000, flasks: 0, gold: 0, decisionEvents });
      records.write({ ...base, event: "town-return", purchases: [{ kind: "healing", quantity: 1, spent: 20 }], goldSpent: 20 });
    }
    if (tick % (180 * 28) === 0) records.write({ ...base, event: "level-arrival", ...facts });
    if (tick % (6 * 28) === 0) records.write({ ...base, event: "combat-episode", target: { id: tick, race: "cave spider" }, accepted: true, reason: "executable-attack", result: "kill", elapsedTurns: 60, elapsedMs: 6000, hpDelta: -1, expenditure: { oil: 1, missiles: 0, cures: 0, escapes: 0, mana: 0 } });
  }
  records.write({ event: "death-actions", id: "death0", character: 0, turn: 72000, depth: 10, actions: Array.from({ length: 20 }, (_, index) => [`a${String(index)}`, 71800 + index * 10, 10, "fight", "melee", -1]) });
  expect(minutes).toBe(30);
  expect(totals["descent-decision"]!.emitted + totals["descent-decision"]!.suppressed).toBe(12600);
  expect(bytes).toBeLessThan(6 * 1024 * 1024);
  expect(totals["descent-decision"]!.suppressed).toBeGreaterThan(12000);
  console.info(`30-minute diagnostic log: scale ${String(scale)}, ${String(bytes)} bytes`);
});

it("keeps linked diagnostic parts below truncation without dropping unmet requirements", () => {
  const lines: string[] = [];
  const requirements = Array.from({ length: 30 }, (_, index) => ({ name: `gap${String(index)}`, value: index, threshold: 40, predicate: "a checked route and an affordable observed purchase are required" }));
  writeRecord((line) => lines.push(line), { event: "descent-decision", id: "s1", character: 2, turn: 10, unmet: requirements, requirements });
  expect(lines.length).toBeGreaterThan(1);
  expect(lines.every((line) => line.length <= 1800)).toBe(true);
  const parts = lines.map((line) => JSON.parse(line));
  expect(parts.every((part) => part.id === "s1" && part.character === 2)).toBe(true);
  expect(parts.flatMap((part) => part.unmet ?? [])).toEqual(requirements);
  expect(parts.flatMap((part) => part.requirements ?? [])).toEqual(requirements);
  expect(lines[0]).toContain('"unmet"');
});

it("preserves an oversized quoted diagnostic row in bounded parts", () => {
  const lines: string[] = [];
  const row = { predicate: '"quoted"\\'.repeat(500) };
  writeRecord((line) => lines.push(line), { event: "offer-set", id: "s2", exclusions: [row] });
  expect(lines.every((line) => line.length <= 1800)).toBe(true);
  expect(JSON.parse(lines.map((line) => JSON.parse(line).json).join(""))).toEqual(row);
});

it("persists outcomes in chunks and exports JSONL", async () => {
  const store = memoryStore();
  const log = createDecisionLog(store, "run-1");
  const id = log.append(input);
  log.attachOutcome(id, "reached stair");
  await log.flush();
  const loaded = createDecisionLog(store, "run-1");
  await loaded.load();
  expect(loaded.records()[0]?.outcome).toBe("reached stair");
  expect(loaded.exportJsonl()).toBe(`${JSON.stringify(loaded.records()[0])}\n`);
  expect(await listRuns(store)).toEqual(["run-1"]);
  const second = loaded.append(input);
  const end = { stop: "interrupted", reason: "a creature appeared", commands: 2, refused: 1, hpBefore: 20, hpAfter: 14 } as const;
  loaded.attachOutcome(second, "interrupted, 2 commands, 1 refused, hp -6", end);
  expect(loaded.records()[1]?.result).toEqual(end);
  await deleteRun(store, "run-1");
  expect(await listRuns(store)).toEqual([]);
});

it("keeps the newest 20,000 records and removes old chunks", async () => {
  const store = memoryStore();
  const log = createDecisionLog(store, "long-run");
  for (let i = 0; i < 20_001; i++) log.append(input);
  await log.flush();
  expect(log.records()).toHaveLength(19_801);
  expect(log.records()[0]?.seq).toBe(200);
  expect(await store.keys("squire/log/long-run/")).toHaveLength(100);
  const loaded = createDecisionLog(store, "long-run");
  await loaded.load();
  expect(loaded.records()[0]?.seq).toBe(200);
  for (let i = 0; i < 199; i++) log.append(input);
  await log.flush();
  expect(log.records()).toHaveLength(20_000);
});
