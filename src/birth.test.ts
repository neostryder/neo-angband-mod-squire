import { describe, expect, it } from "vitest";
import { BIRTH_STATS, writeConfig, readConfig, type RollOn } from "./config.js";
import { HEIR_KEY, markRollOn, rollOnPresenter, ROLL_ON_WINDOW_MS, takeRollOn, type BirthResultLike, type BirthSessionLike, type MarkStore } from "./birth.js";
import { defaultPersona } from "./persona/persona.js";
import type { Lineage } from "./learning/lineage.js";

function marks(): MarkStore {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

function session(previous: boolean, refuse: string | null = null, previousName = "Amram") {
  const calls: string[] = [];
  const ok: BirthResultLike = { ok: true };
  let current = "";
  const stats = [10, 10, 10, 10, 10];
  let points = 4;
  const s: BirthSessionLike = {
    catalogue: () => ({
      races: [{ name: "Human" }, { name: "Dwarf" }],
      classes: [{ name: "Warrior" }, { name: "Mage" }],
      previous: previous ? { race: "Human", cls: "Mage", name: previousName } : null,
      namePinned: false,
      stats: BIRTH_STATS,
    }),
    setName: (name) => (calls.push(`name ${name}`), (current = name), ok),
    draft: () => ({ name: current, stats: [...stats], options: [], statCosts: stats.map(() => ({ canBuy: points > 0, canSell: false, buyCost: 1, sellRefund: null })) }),
    usePrevious: () => (calls.push("usePrevious"), ok),
    chooseRace: (name) => (calls.push(`race ${name}`), ok),
    chooseClass: (name) => (calls.push(`class ${name}`), ok),
    roll: () => (calls.push("roll"), refuse === "roll" ? { ok: false, reason: "no" } : ok),
    reset: () => (calls.push("reset"), ok),
    buy: (index) => {
      if (points === 0) return { ok: false, reason: "no points" };
      points--;
      stats[index] = stats[index]! + 1;
      calls.push(`buy ${index}`);
      return ok;
    },
    setOption: (name, value) => (calls.push(`option ${name} ${value}`), ok),
    randomName: () => (calls.push("randomName"), (current = "Rolled"), ok),
    accept: () => (calls.push("accept"), ok),
  };
  return { s, calls };
}

function host(rollOn: RollOn, birthConstraints = readConfig(undefined).birthConstraints) {
  const logged: string[] = [];
  const stored = writeConfig({ ...readConfig(undefined), rollOn, birthConstraints });
  return { host: { prefs: { get: () => stored }, log: (m: string) => logged.push(m) }, logged };
}

describe("roll-on birth", () => {
  it("uses a mark once, and only while it is fresh", () => {
    const store = marks();
    markRollOn(store, 1_000);
    expect(takeRollOn(store, 1_000 + ROLL_ON_WINDOW_MS)).toBe(true);
    expect(takeRollOn(store, 1_000 + ROLL_ON_WINDOW_MS)).toBe(false);
    markRollOn(store, 1_000);
    expect(takeRollOn(store, 1_001 + ROLL_ON_WINDOW_MS)).toBe(false);
  });

  it("combines an allowlist, stat minimums, and birth options from saved settings", async () => {
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(true);
    const h = host("constrained", { races: ["Dwarf"], classes: ["Mage"], minimums: { WIS: 12, CON: 11 }, options: { birth_no_selling: false } });
    expect(await rollOnPresenter(h.host, store, () => 5, () => 0).show(s)).toBe(true);
    expect(calls).toEqual(["race Dwarf", "class Mage", "reset", "buy 2", "buy 2", "buy 4", "buy 0", "option birth_no_selling false", "randomName", "accept"]);
    expect(takeRollOn(store, 5, HEIR_KEY)).toBe(true);
  });

  it("hands off birth when the configured minimum cannot be bought", async () => {
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(true);
    const h = host("constrained", { races: [], classes: [], minimums: { WIS: 18 }, options: {} });
    expect(await rollOnPresenter(h.host, store, () => 5, () => 0).show(s)).toBeUndefined();
    expect(calls).not.toContain("accept");
    expect(takeRollOn(store, 5, HEIR_KEY)).toBe(false);
  });

  it("declines a creation Squire did not ask for", async () => {
    const { s, calls } = session(true);
    expect(await rollOnPresenter(host("like").host, marks(), () => 5).show(s)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("copies the dead character and accepts it for like", async () => {
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(true);
    expect(await rollOnPresenter(host("like").host, store, () => 5).show(s)).toBe(true);
    expect(calls).toEqual(["usePrevious", "name Amram", "accept"]);
    expect(takeRollOn(store, 5, HEIR_KEY)).toBe(true);
  });

  it("rolls a name when the last character had none", async () => {
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(true, null, "");
    expect(await rollOnPresenter(host("like").host, store, () => 5).show(s)).toBe(true);
    expect(calls).toEqual(["usePrevious", "randomName", "accept"]);
  });

  it("rolls a random race and class for random", async () => {
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(true);
    expect(await rollOnPresenter(host("random").host, store, () => 5, () => 0.99).show(s)).toBe(true);
    expect(calls).toEqual(["race Dwarf", "class Mage", "roll", "randomName", "accept"]);
  });

  it("hands creation back to the game when a step is refused", async () => {
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(false, "roll");
    const { host: h, logged } = host("like");
    expect(await rollOnPresenter(h, store, () => 5, () => 0).show(s)).toBeUndefined();
    expect(calls).not.toContain("accept");
    expect(logged.join(" ")).toContain("left the next character to you");
  });

  it("declines when roll-on is off, even with a mark", async () => {
    const store = marks();
    markRollOn(store, 0);
    const { s } = session(true);
    expect(await rollOnPresenter(host("wait").host, store, () => 5).show(s)).toBeUndefined();
  });
});

describe("namesake births", () => {
  function waiting(options: { mode?: RollOn; enabled?: boolean; inheritance?: number } = {}) {
    const parent = defaultPersona("Mira");
    Object.assign(parent.sliders, { boldness: 50, ambition: 50, selfpreservation: 70, towntrips: 50, retreatat: 50 });
    parent.sliders.inheritance = options.inheritance ?? 100;
    parent.toggles.namesakes = options.enabled ?? true;
    const line: Lineage = { name: "Mira", generation: 1, ancestors: [], lore: [], grudges: [], deepest: 20, turns: 40_000, died: { depth: 2, cause: "Grip", turn: 40_000 } };
    let saved = writeConfig({ ...readConfig(undefined), rollOn: options.mode ?? "like", lineages: { Mira: line }, pendingHeir: { lineage: "Mira", parent } });
    const logged: string[] = [];
    return { host: { prefs: { get: () => saved, set: (value: unknown) => { saved = value; } }, log: (line: string) => logged.push(line) }, logged, config: () => readConfig(saved) };
  }

  it("clears an automatic heir if the player needs to finish birth", async () => {
    const h = waiting({ mode: "random" });
    const store = marks();
    markRollOn(store, 0);
    const { s } = session(false, "roll");
    expect(await rollOnPresenter(h.host, store, () => 5, () => 0).show(s)).toBeUndefined();
    expect(h.config().pendingHeir).toBeNull();
  });

  it.each(["like", "random"] as const)("accepts a numbered ancestor name for %s and keeps the persona name across reload", async (mode) => {
    const h = waiting({ mode });
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(true);
    expect(await rollOnPresenter(h.host, store, () => 5, () => 0).show(s)).toBe(true);
    expect(calls).toContain("name Mira the Second");
    expect(h.config().pendingHeir?.name).toBe("Mira the Second");
    expect(h.logged.some((line) => line.includes("Mira the Second: I took Mira's name. I will go deeper than Mira."))).toBe(true);
  });

  it.each([{ enabled: false }, { inheritance: 0 }])("keeps the usual name when namesakes cannot pass: %j", async (options) => {
    const h = waiting(options);
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(true);
    expect(await rollOnPresenter(h.host, store, () => 5, () => 0).show(s)).toBe(true);
    expect(calls).toEqual(["usePrevious", "name Amram", "accept"]);
    expect(h.logged).toEqual([]);
  });

  it("keeps a pinned name and writes no namesake line", async () => {
    const h = waiting();
    const store = marks();
    markRollOn(store, 0);
    const { s, calls } = session(true);
    const pinned: BirthSessionLike = { ...s, catalogue: () => ({ ...s.catalogue(), namePinned: true }), draft: () => ({ ...s.draft(), name: "Patron" }) };
    expect(await rollOnPresenter(h.host, store, () => 5, () => 0).show(pinned)).toBe(true);
    expect(calls).toEqual(["usePrevious", "accept"]);
    expect(h.config().pendingHeir?.name).toBe("Patron");
    expect(h.logged).toEqual([]);
  });

  it("keeps the usual name when the game refuses the numbered name", async () => {
    const h = waiting();
    const store = marks();
    markRollOn(store, 0);
    const { s } = session(true);
    const refusing: BirthSessionLike = { ...s, setName: (name) => name === "Mira the Second" ? { ok: false, reason: "too long" } : s.setName(name) };
    expect(await rollOnPresenter(h.host, store, () => 5, () => 0).show(refusing)).toBe(true);
    expect(h.config().pendingHeir?.name).toBe("Amram");
    expect(h.logged).toEqual([]);
  });
});
