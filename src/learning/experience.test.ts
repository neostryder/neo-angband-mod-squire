import { describe, expect, it } from "vitest";
import type { DecisionEvidence, OutcomeEvidence } from "../decision/evidence.js";
import type { Candidate } from "../decision/candidates.js";
import { defaultPersona, type Persona } from "../persona/persona.js";
import { conviction, experienceInfluences, experienceLines, inheritExperience, learned, mergeExperience, readExperience, retention, type Experience } from "./experience.js";
import { inherit, type Lineage } from "./lineage.js";

function row(over: Partial<DecisionEvidence> = {}, outcome: Partial<OutcomeEvidence> = {}): DecisionEvidence {
  return {
    n: 1, at: 0, turn: 1000, depth: 2, hp: 40, maxHp: 40, creatures: ["cave spider"], source: "rules", model: null, candidates: [], exclusions: [], answer: null,
    pick: "fight", intention: "fight", commands: [], commandCount: 3,
    outcome: { turns: 30, hp: -20, depth: 0, gold: 0, exp: 0, moved: false, stop: "interrupted", reason: null, commands: 3, refused: 0, cause: "cave spider", died: false, ...outcome },
    ...over,
  };
}

function forgetful(strength: number): Persona {
  const persona = defaultPersona();
  return { ...persona, quirks: { ...persona.quirks, forgetful: { ...persona.quirks.forgetful, on: true, strength } } };
}

const steady = defaultPersona();
const option = (goal: string): Candidate => ({ id: goal, goal, loss: 0, value: 0, costs: [], press: 0, uncertain: false, spends: 0 });

describe("what a character learns", () => {
  it("remembers a costly fight against the creature it can be pinned on", () => {
    expect(learned([], row(), steady)).toEqual([{ family: "spider", goal: "fight", bad: 1, good: 0, lastTurn: 1030 }]);
  });

  it("learns nothing from a loss nobody can explain, a small loss or a choice it never carried out", () => {
    const none: Experience[] = [];
    expect(learned(none, row({}, { cause: null }), steady)).toBe(none);
    expect(learned(none, row({}, { hp: -6 }), steady)).toBe(none);
    expect(learned(none, row({ commandCount: 0 }), steady)).toBe(none);
    expect(learned(none, row({ outcome: null }), steady)).toBe(none);
  });

  it("is less sure after one bad fight than after three, and a clean win takes some of it back", () => {
    const one = learned([], row(), steady);
    const three = learned(learned(one, row({ turn: 1100 }), steady), row({ turn: 1200 }), steady);
    const eased = learned(one, row({ turn: 1100 }, { hp: 0, cause: null }), steady);
    expect(conviction(one[0]!)).toBeLessThan(conviction(three[0]!));
    expect(conviction(eased[0]!)).toBeLessThan(conviction(one[0]!));
  });

  it("bends the remembered choice, and the other attacks less, and nothing for a creature it is not about", () => {
    const records: Experience[] = [{ family: "spider", goal: "fight", bad: 3, good: 0, lastTurn: 0 }];
    const [influence] = experienceInfluences(records, steady, 0, ["giant white spider"], ["fight", "shoot", "rest"].map(option), "code");
    expect(influence!.shifts["fight"]!).toBeLessThan(influence!.shifts["shoot"]!);
    expect(influence!.shifts["shoot"]!).toBeLessThan(0);
    expect(influence!.shifts["rest"]).toBeUndefined();
    expect(experienceInfluences(records, steady, 0, ["jackal"], [option("fight")], "code")).toEqual([]);
    expect(experienceLines(records, steady, 0, ["cave spider"])).toEqual(["The character remembers that fight against spider went badly more than once."]);
  });
});

describe("a forgetful character", () => {
  it("loses the same memory sooner the stronger the quirk is, and keeps fewer", () => {
    const memory: Experience = { family: "spider", goal: "fight", bad: 3, good: 0, lastTurn: 0 };
    const left = [steady, forgetful(25), forgetful(50), forgetful(100)].map((persona) => retention(memory, persona, 10_000));
    for (let i = 1; i < left.length; i++) expect(left[i]!).toBeLessThan(left[i - 1]!);
    expect(experienceInfluences([memory], steady, 10_000, ["cave spider"], [option("fight")], "code")).toHaveLength(1);
    expect(experienceInfluences([memory], forgetful(100), 10_000, ["cave spider"], [option("fight")], "code")).toHaveLength(0);
    const goals = ["fight", "shoot", "rest", "explore", "retreat", "phase"];
    const all = (persona: Persona) => goals.reduce<readonly Experience[]>((records, pick, i) => learned(records, row({ pick, turn: 1000 + i }), persona), []);
    expect(all(steady)).toHaveLength(6);
    expect(all(forgetful(100)).length).toBeLessThan(6);
  });

  it("remembers what just happened as well as anyone", () => {
    const memory: Experience = { family: "spider", goal: "fight", bad: 1, good: 0, lastTurn: 500 };
    expect(retention(memory, forgetful(100), 500)).toBe(1);
  });
});

describe("a family", () => {
  const records: Experience[] = [{ family: "spider", goal: "fight", bad: 4, good: 0, lastTurn: 9000 }, { family: "orc", goal: "shoot", bad: 1, good: 3, lastTurn: 9000 }];
  const line: Lineage = { name: "Ada", generation: 1, ancestors: [], lore: [], grudges: [], experience: records };
  const parent = (inheritance: number): Persona => ({ ...steady, sliders: { ...steady.sliders, inheritance } });

  it("passes on what it is sure of, at half the weight, as something told", () => {
    const { lineage } = inherit(line, parent(100), defaultPersona("Bea"), () => 0.5);
    expect(lineage.experience).toEqual([{ family: "spider", goal: "fight", bad: 2, good: 0, lastTurn: 0, inherited: true }]);
    expect(conviction(lineage.experience![0]!)).toBeLessThan(conviction(records[0]!));
  });

  it("passes nothing on when inheritance is off", () => {
    expect(inherit(line, parent(0), defaultPersona("Bea"), () => 0.5).lineage.experience).toEqual([]);
  });

  it("gives way to what the heir lived through", () => {
    const own: Experience = { family: "spider", goal: "fight", bad: 1, good: 5, lastTurn: 100 };
    expect(mergeExperience([own], inheritExperience(records, parent(100)))).toEqual([own]);
  });
});

describe("saved memories", () => {
  it("come back as they were, and broken ones are dropped", () => {
    const good: Experience = { family: "spider", goal: "fight", bad: 1, good: 0, lastTurn: 5, inherited: true };
    expect(readExperience(JSON.parse(JSON.stringify([good, { family: 3 }, null, { ...good, bad: -1 }, { ...good, bad: "1" }])))).toEqual([good]);
    expect(readExperience("nonsense")).toEqual([]);
  });
});
