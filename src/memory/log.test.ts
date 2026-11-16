import { expect, it } from "vitest";
import { memoryStore } from "./kv.js";
import { createDecisionLog, deleteRun, listRuns, writeRecord, createDiagnosticLog } from "./log.js";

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
