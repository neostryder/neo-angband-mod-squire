import { describe, expect, it, vi } from "vitest";
import type { Reflex, Planner } from "../brain/brain.js";
import type { GoalDigest } from "../brain/goals.js";
import { suppliedWorld, type World } from "../harness.js";
import { memoryStore, type KvStore } from "../memory/kv.js";
import type { AgentActions, AgentCommand, AgentView } from "../host-adapter.js";
import { CHECKPOINT_MS, KEPT_REPORTS, SESSION_IDLE_MS, createEvidence, keepReport, reports, type Session } from "./evidence.js";
import { postmortem } from "./postmortem.js";
import { recordedTransport, replayRig } from "./replay.js";
import { select } from "./select.js";

const context = (goal: string): GoalDigest => ({ depth: 1, newCreatures: 0, offers: [{ goal: "fight", criteria: "Fight it.", risk: 0.2 }, { goal: "retreat", criteria: "Back off.", risk: 0.1 }], ...(goal === "" ? {} : { trace: { best: {}, inCharacter: null, blended: {}, strength: 0, removed: [], advice: goal, pick: goal } }) });

/** A planner that asks about the same two options and runs a plan of the given length. */
function planner(length: number, run: (view: AgentView, act: AgentActions) => AgentCommand): Planner<GoalDigest> {
  const plan = (goal: string) => { let left = length; return { label: goal, step: (view: AgentView, act: AgentActions) => left-- > 0 ? run(view, act) : null }; };
  return {
    ask: () => ({ request: { state: {}, questions: { goal: { type: "choice", instructions: "Which?", criteria: { fight: "Fight it.", retreat: "Back off.", none_of_these: null } } } }, context: context("") }),
    choose: (answers) => { const goal = answers["goal"]; return { plan: plan(goal?.type === "choice" ? goal.choice : "retreat") }; },
    rules: (): Reflex<GoalDigest> => ({ reflex: "Squire plays by its own rules.", plan: plan("retreat"), context: context("retreat"), answers: { goal: { type: "choice", choice: "retreat", confidence: 1, probabilities: { retreat: 1 } } } }),
    trigger: () => null,
  };
}

const arena = (): World => suppliedWorld({ map: ["#########", "#...@...#", "#########"], player: { hp: 40, maxHp: 40 }, monsters: [{ id: 1, race: "jackal", grid: { x: 5, y: 1 } }] });

/** A store that counts its writes and can be told to refuse some keys. */
function watched(inner: KvStore = memoryStore()): KvStore & { readonly sets: string[]; refuse: RegExp | null } {
  const store = {
    ...inner, sets: [] as string[], refuse: null as RegExp | null,
    async set(key: string, value: unknown) { store.sets.push(key); if (store.refuse?.test(key)) throw new Error("the disk is full"); await inner.set(key, value); },
  };
  return store;
}

describe("session evidence", () => {
  it("links a model's answer to the commands sent and to what followed", async () => {
    const w = arena();
    const rig = replayRig({ planner: planner(2, (_view, act) => act.hold()), transport: recordedTransport({ fight: 0.7, retreat: 0.2 }, "jev-preview") });
    expect((await rig.step(w))?.code).toBe("hold");
    rig.evidence.result("hold", true, 1);
    w.advance(10);
    w.setPlayer({ hp: 31 });
    await rig.step(w);
    rig.evidence.result("shop-exit", false, 11);
    await rig.step(w);
    const first = rig.decisions[0]!;
    expect(first).toMatchObject({ source: "model", model: "jev-preview", pick: "fight", commandCount: 2, answer: { choice: "fight" } });
    expect(first.commands).toMatchObject([{ code: "hold", turn: 1, accepted: true, observed: { turns: 10, hp: -9 } }, { code: "hold", turn: 11, accepted: false, submitted: "shop-exit", observed: { turns: 0, hp: 0 } }]);
    expect(first.outcome).toMatchObject({ stop: "finished", hp: -9, turns: 10, refused: 1, cause: "jackal", died: false });
    expect(rig.evidence.session()?.counts).toMatchObject({ commands: 3, accepted: 1, rejected: 1, noEffect: 1, bySource: { model: 2 } });
  });

  it("says when no model answered", async () => {
    const w = arena();
    const rig = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null });
    await rig.step(w);
    const row = rig.evidence.end("handed back", "the player took the keyboard")!.recent[0]!;
    expect(row).toMatchObject({ source: "reflex", model: null, answer: null, reflex: "Squire plays by its own rules.", pick: "retreat" });
  });

  it("does not name a cause when two kinds of creature could have done it", async () => {
    const w = arena();
    w.setMonsters([{ id: 1, race: "jackal", grid: { x: 5, y: 1 } }, { id: 2, race: "cave spider", grid: { x: 3, y: 1 } }]);
    const rig = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null });
    await rig.step(w);
    w.setPlayer({ hp: 20 });
    w.advance(10);
    const done = rig.evidence.end("handed back", "test", w.view)!;
    expect(done.recent[0]!.outcome).toMatchObject({ hp: -20, cause: null });
    expect(postmortem(done).lines.join(" ")).toContain("What caused the loss is unknown.");
  });

  it("stays bounded over a long session and keeps the costly decisions", async () => {
    const w = arena();
    const rig = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null });
    for (let n = 0; n < 400; n++) {
      w.setPlayer({ hp: n === 21 ? 12 : 40 });
      w.advance(10);
      await rig.step(w);
    }
    const session = rig.evidence.session()!;
    expect(session.counts.decisions).toBe(400);
    expect(session.recent.length).toBeLessThanOrEqual(40);
    expect(session.notable.some((row) => row.outcome?.hp === -28)).toBe(true);
    expect(JSON.stringify(session).length).toBeLessThan(120_000);
    expect(postmortem(rig.evidence.end("handed back", "done")!).reviews.some((row) => row.outcome?.hp === -28)).toBe(true);
  });

  it("closes a quiet session and recovers one that never ended", async () => {
    const store = memoryStore();
    const ended: Session[] = [];
    let at = 1000;
    const w = arena();
    const rig = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null, store, now: () => at, character: "Mira", onSession: (session) => { ended.push(session); } });
    await rig.step(w);
    at += SESSION_IDLE_MS + 1;
    w.advance(10);
    await rig.step(w);
    await rig.evidence.flush();
    expect(ended.map((session) => session.end)).toEqual(["timeout"]);

    const later = createEvidence(() => "Mira", { store, now: () => at, onSession: (session) => { ended.push(session); } });
    expect(await later.recover("Someone else")).toBeNull();
    expect((await later.recover("Mira"))?.end).toBe("interrupted");
    expect(await later.recover("Mira")).toBeNull();
    expect(ended.map((session) => session.end)).toEqual(["timeout", "interrupted"]);
  });

  it("recovers a session cut off after two commands, with the decision it was carrying out", async () => {
    const store = memoryStore();
    const w = arena();
    const rig = replayRig({ planner: planner(3, (_view, act) => act.hold()), transport: null, store, character: "Mira" });
    await rig.step(w);
    w.advance(10);
    await rig.step(w);

    const later = createEvidence(() => "Mira", { store, now: () => 1000 });
    const found = await later.recover("Mira");
    expect(found).toMatchObject({ end: "interrupted", character: "Mira", counts: { decisions: 1, commands: 1 } });
    expect(found!.recent).toMatchObject([{ pick: "retreat", outcome: null, commands: [{ code: "hold" }] }]);
    expect(postmortem(found!).lines.join(" ")).toContain("The outcome was not seen.");
  });

  it("spaces the writes of an open session and still writes the last change", async () => {
    vi.useFakeTimers();
    try {
      const store = watched();
      const w = arena();
      const evidence = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null, store, now: () => Date.now(), character: "Mira" });
      for (let n = 0; n < 50; n++) { w.advance(10); await evidence.step(w); await vi.advanceTimersByTimeAsync(100); }
      expect(store.sets.length).toBeGreaterThan(1);
      expect(store.sets.length).toBeLessThanOrEqual(2 + 5_000 / CHECKPOINT_MS);
      await vi.advanceTimersByTimeAsync(CHECKPOINT_MS);
      expect(await createEvidence(() => "Mira", { store, now: () => Date.now() }).recover("Mira")).toMatchObject({ counts: { decisions: 50, commands: 50 } });
      const before = store.sets.length;
      await vi.advanceTimersByTimeAsync(10 * CHECKPOINT_MS);
      expect(store.sets.length).toBe(before);
    } finally { vi.useRealTimers(); }
  });

  it("keeps one session's ending apart from the next session's first write, however slow the store is", async () => {
    const inner = memoryStore();
    const slow: KvStore = { ...inner, async set(key, value) { await new Promise((resolve) => { setTimeout(resolve, 5); }); await inner.set(key, value); } };
    const kept: Session[] = [];
    const w = arena();
    const rig = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null, store: slow, character: "Mira", onSession: (session) => { kept.push(session); } });
    await rig.step(w);
    rig.evidence.end("handed back", "first");
    w.advance(10);
    await rig.step(w);
    await rig.evidence.flush();
    expect(kept.map((session) => session.endReason)).toEqual(["first"]);
    const found = await createEvidence(() => "Mira", { store: slow, now: () => 0 }).recover("Mira");
    expect(found).toMatchObject({ end: "interrupted", counts: { decisions: 1 } });
    expect(found!.id).not.toBe(kept[0]!.id);
    expect(await inner.keys("squire/session/")).toEqual([]);
  });

  it("keeps the stored copy, ending included, until its report is kept, and leaves the next session alone", async () => {
    const store = watched();
    const w = arena();
    const report = (session: Session) => keepReport(store, session.id, postmortem(session));
    const rig = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null, store, character: "Mira", onSession: report });
    await rig.step(w);
    store.refuse = /postmortem/;
    rig.evidence.end("death", "a jackal", w.view);
    w.advance(10);
    await rig.step(w);
    await rig.evidence.flush();
    expect(await waitingFor(store)).toHaveLength(2);
    expect(await reports(store)).toEqual([]);

    const heir = createEvidence(() => "Heir", { store, now: () => 0, onSession: report });
    await heir.recover("Heir");
    expect(await waitingFor(store)).toHaveLength(2);
    store.refuse = null;
    await heir.recover("Heir");
    expect(await reports(store)).toMatchObject([{ end: "death", reason: "a jackal", character: "Mira" }]);
    expect(await waitingFor(store)).toMatchObject([{ end: null }]);
  });

  it("leaves another character's session alone while it may still be playing", async () => {
    const store = memoryStore();
    const rig = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null, store, character: "Mira" });
    await rig.step(arena());
    const kept: Session[] = [];
    let at = SESSION_IDLE_MS;
    const other = createEvidence(() => "Someone else", { store, now: () => at, onSession: (session) => { kept.push(session); } });
    await other.recover("Someone else");
    expect(kept).toEqual([]);
    at += 1;
    expect(await other.recover("Someone else")).toBeNull();
    expect(kept.map((session) => [session.character, session.end])).toEqual([["Mira", "interrupted"]]);
  });

  it("keeps a limited number of reports, newest first", async () => {
    const store = memoryStore();
    for (let n = 0; n < KEPT_REPORTS + 5; n++) await keepReport(store, `Mira/${(1_000_000 + n).toString(36)}`, n);
    expect((await reports(store)).sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: KEPT_REPORTS }, (_, index) => index + 5));
  });
});

/** The sessions stored without a report yet. */
async function waitingFor(store: KvStore): Promise<unknown[]> {
  return Promise.all((await store.keys("squire/session/")).map((key) => store.get(key)));
}

describe("postmortem", () => {
  it("credits a trait only when the same draw without it lands elsewhere", async () => {
    const w = arena();
    const rig = replayRig({ planner: planner(1, (_view, act) => act.hold()), transport: null });
    await rig.step(w);
    const session = rig.evidence.end("death", "a jackal", w.view)!;
    const influences = [{ name: "boldness", kind: "trait" as const, owner: "code" as const, shifts: { fight: 1.2 } }, { name: "patience", kind: "trait" as const, owner: "code" as const, shifts: { retreat: 0.01 } }, { name: "greed", kind: "trait" as const, owner: "model" as const, shifts: {} }];
    const selection = select({ source: "model", base: { fight: 0.45, retreat: 0.55 }, influences, lawchaos: 50, rng: () => 0.6 })!;
    const report = postmortem({ ...session, recent: [{ ...session.recent[0]!, pick: "fight", selection }], notable: [] });
    const [row] = report.reviews;
    expect(row!.influences).toMatchObject([{ name: "boldness", changed: true, pickWithout: "retreat" }, { name: "patience", changed: false }]);
    expect(row!.toldToModel).toEqual(["greed"]);
    expect(row!.untested.every((option) => option.basis === "forecast")).toBe(true);
    const text = report.lines.join(" ");
    expect(text).toContain("Without boldness the same draw picks retreat.");
    expect(text).not.toContain("patience");
    expect(text).not.toContain("greed");
  });
});
