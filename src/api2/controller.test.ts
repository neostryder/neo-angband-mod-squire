import { describe, expect, it, vi } from "vitest";
import { world, itemNamed, FEAT } from "../harness.js";
import type { Api2InputState, ModApi2 } from "@rpgm-tools/neo-angband-mod-sdk";
import type { AgentController } from "@rpgm-tools/neo-angband-core";
import type { Bridge } from "./host.js";
import { REFUSALS_BEFORE_RELEASE, createTick, promptAnswer } from "./controller.js";

const ok = <T,>(value: T) => Promise.resolve({ ok: true as const, value });
const refused = (message: string) => Promise.resolve({ ok: false as const, reason: "refused" as const, message });

interface Rig {
  mod: ModApi2;
  logged: string[];
  submitted: unknown[];
  answered: unknown[];
  released: string[];
}

function rig(accept: () => boolean = () => true): Rig {
  const logged: string[] = [];
  const submitted: unknown[] = [];
  const answered: unknown[] = [];
  const released: string[] = [];
  const mod = {
    meta: { log: (message: string) => logged.push(message) },
    act: {
      submit: (_token: unknown, intent: unknown) => { submitted.push(intent); return accept() ? ok(null) : refused("no"); },
      answer: (_id: number, answer: unknown) => { answered.push(answer); return ok(null); },
      controller: { release: (reason: string) => { released.push(reason); return ok(null); } },
    },
    view: { input: () => ok({ token: "fresh" }) },
  } as unknown as ModApi2;
  return { mod, logged, submitted, answered, released };
}

function bridge(world: "view" | null): Bridge {
  const view = { player: () => ({ grid: { x: 1, y: 1 }, gold: 100 }), cell: () => ({ feat: FEAT.GENERAL }), stores: () => [
    { feat: FEAT.GENERAL, isHome: false, stock: [0, 1, 2].map((index) => ({ index, price: 1, number: 40 })) },
  ] };
  return { setInput: () => {}, readWorld: () => Promise.resolve(world === null ? null : view) } as unknown as Bridge;
}

const input = (over: Partial<Api2InputState> = {}): Api2InputState => ({ token: "t", phase: "play", prompt: null, driver: null, ...over }) as unknown as Api2InputState;

describe("promptAnswer", () => {
  it("acknowledges a pager, confirms a yes/no, takes the default of a quantity or text, and cancels the rest", () => {
    expect(promptAnswer({ kind: "ack", promptId: 1, label: "-more-", tag: "more" })).toEqual({ action: "acknowledge" });
    expect(promptAnswer({ kind: "confirm", promptId: 1, label: "Sure?" })).toBe(true);
    expect(promptAnswer({ kind: "quantity", promptId: 1, label: "How many?", min: 1, max: 5, defaultValue: 2 })).toBe(2);
    expect(promptAnswer({ kind: "text", promptId: 1, label: "Name", maxLength: 9, defaultValue: "x" })).toBe("x");
    expect(promptAnswer({ kind: "direction", promptId: 1, label: "Which way?" } as never)).toEqual({ action: "cancel" });
  });
});

describe("the decision tick", () => {
  it.each(["world", "submit", "prompt"])("hands back when the %s call never settles", async (call) => {
    vi.useFakeTimers();
    try {
      const r = rig();
      const b = bridge("view");
      const stalled = () => new Promise<never>(() => {});
      if (call === "world") Object.assign(b, { readWorld: stalled });
      if (call === "submit") Object.assign(r.mod.act, { submit: stalled });
      if (call === "prompt") Object.assign(r.mod.act, { answer: stalled });
      const tick = createTick(b, () => ({ code: "hold" }) as never);
      const done = tick(r.mod, input(call === "prompt" ? { prompt: { kind: "ack", promptId: 3, label: "-more-", tag: "more" } } : {}));
      await vi.advanceTimersByTimeAsync(5000);
      expect(r.released).toHaveLength(1);
      expect(r.logged.some((line) => line.includes("timed out"))).toBe(true);
      await done;
    } finally { vi.useRealTimers(); }
  });

  it("reprices a pending purchase after opening and ends a refused purchase", async () => {
    const r = rig();
    const w = world({ map: ["#####", "#@G.#", "#####"], player: { depth: 0, gold: 21 }, stores: [
      { feat: FEAT.GENERAL, featName: "General Store", isHome: false, owner: { name: "Bert", purse: 1000 }, stock: [
        { ...itemNamed("40 Arrows (1d4) (+0,+0)", 0), index: 0, number: 40, price: 2 },
      ] },
    ] });
    w.moveTo({ x: 2, y: 1 });
    const b = { ...bridge("view"), readWorld: async () => w.view };
    const tick = createTick(b, ((_view, act) => act.shopBuy(0, 40)) as AgentController);
    await tick(r.mod, input());
    w.setPlayer({ gold: 17 });
    Object.assign(r.mod.act, { submit: (_token: unknown, intent: unknown) => { r.submitted.push(intent); return refused("unaffordable"); } });
    await tick(r.mod, input({ phase: "store" }));
    expect(r.submitted.at(-1)).toMatchObject({ command: { code: "shop-buy", args: { quantity: 8 } } });
    await tick(r.mod, input({ phase: "store" }));
    expect(r.submitted.at(-1)).toMatchObject({ command: { code: "shop-exit" } });

    Object.assign(r.mod.act, { submit: (_token: unknown, intent: unknown) => { r.submitted.push(intent); return ok(null); } });
    await tick(r.mod, input({ phase: "store" }));
    await tick(r.mod, input({ phase: "store", prompt: { kind: "quantity", promptId: 9, label: "How many?", min: 1, max: 6, defaultValue: 1 } }));
    expect(r.answered).toEqual([6]);
    await tick(r.mod, input({ phase: "play", prompt: { kind: "quantity", promptId: 10, label: "How many?", min: 1, max: 15, defaultValue: 1 } }));
    expect(r.answered).toEqual([6, 1]);
  });

  it("answers an open prompt and decides nothing", async () => {
    const r = rig();
    const tick = createTick(bridge("view"), () => ({ code: "hold" }) as never);
    await tick(r.mod, input({ prompt: { kind: "ack", promptId: 3, label: "-more-", tag: "more" } }));
    expect(r.answered).toEqual([{ action: "acknowledge" }]);
    expect(r.submitted).toEqual([]);
  });

  it("does nothing outside play and store, and without a world", async () => {
    const r = rig();
    await createTick(bridge("view"), () => ({ code: "hold" }) as never)(r.mod, input({ phase: "dead" as never }));
    await createTick(bridge(null), () => ({ code: "hold" }) as never)(r.mod, input());
    expect(r.submitted).toEqual([]);
  });

  it("submits the chosen command as an intent and says once that Squire is playing", async () => {
    const r = rig();
    const tick = createTick(bridge("view"), ((_view, act) => act.move(6)) as AgentController);
    await tick(r.mod, input());
    await tick(r.mod, input());
    expect(r.submitted).toEqual([
      { kind: "command", command: { code: "walk", dir: 6 } },
      { kind: "command", command: { code: "walk", dir: 6 } },
    ]);
    expect(r.logged.filter((line) => line === "Squire is playing.")).toHaveLength(1);
  });

  it("captures command acceptance with the turn at submission", async () => {
    const r = rig();
    const results: unknown[] = [];
    const b = { ...bridge("view"), readWorld: async () => ({ turn: () => 42 }), host: { recordCommandResult: (code: string, accepted: boolean, turn: number) => results.push({ code, accepted, turn }) } } as unknown as Bridge;
    await createTick(b, () => ({ code: "hold" }) as never)(r.mod, input());
    expect(results).toEqual([{ code: "hold", accepted: true, turn: 42 }]);
  });

  it("submits a target choice ahead of the command", async () => {
    const r = rig();
    const tick = createTick(bridge("view"), ((_view, act) => { act.setTargetMonster(4); return act.fire(2); }) as AgentController);
    await tick(r.mod, input());
    expect(r.submitted).toEqual([
      { kind: "target", midx: 4 },
      { kind: "command", command: { code: "fire", args: { handle: 2 } } },
    ]);
  });

  it("submits nothing when the decision is to wait", async () => {
    const r = rig();
    await createTick(bridge("view"), () => null)(r.mod, input());
    expect(r.submitted).toEqual([]);
  });

  it("leaves an open store instead of walking, and keeps a store command as chosen", async () => {
    const r = rig();
    await createTick(bridge("view"), ((_view, act) => act.move(6)) as AgentController)(r.mod, input({ phase: "store" }));
    await createTick(bridge("view"), ((_view, act) => act.shopBuy(2)) as AgentController)(r.mod, input({ phase: "store" }));
    await createTick(bridge("view"), ((_view, act) => act.move(6)) as AgentController)(r.mod, input());
    const codes = r.submitted.map((intent) => (intent as { command: { code: string } }).command.code);
    expect(codes).toEqual(["shop-exit", "shop-buy", "walk"]);
  });

  it("opens a shop before submitting a planned trade and decides only once", async () => {
    const r = rig();
    let decisions = 0;
    const tick = createTick(bridge("view"), ((_view, act) => { decisions++; return act.shopBuy(1, 2); }) as AgentController);
    await tick(r.mod, input());
    await tick(r.mod, input({ phase: "store" }));
    expect(r.submitted).toEqual([
      { kind: "command", command: { code: "hold" } },
      { kind: "command", command: { code: "shop-buy", args: { index: 1, quantity: 2 } } },
    ]);
    expect(decisions).toBe(1);
  });

  it("gives the keyboard back after a run of refusals", async () => {
    const r = rig(() => false);
    const tick = createTick(bridge("view"), () => ({ code: "hold" }) as never);
    for (let i = 0; i < REFUSALS_BEFORE_RELEASE; i += 1) await tick(r.mod, input());
    expect(r.released).toHaveLength(1);
    expect(r.logged.some((line) => line.includes("was refused"))).toBe(true);
  });
});
