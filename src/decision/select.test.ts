import { describe, expect, it } from "vitest";
import { INFLUENCE_CAP, influenced, select, settled, stream, without, type Influence } from "./select.js";

const trait = (name: string, shifts: Record<string, number>, owner: Influence["owner"] = "code"): Influence => ({ name, kind: "trait", owner, shifts });

describe("select", () => {
  it.each([[10, 0.23], [50, 0.4], [90, 0.6], [100, 0.65]])("turns boldness %i into press odds of about %f", (boldness, odds) => {
    const p = influenced({ press: 0.45, retreat: 0.55 }, [trait("boldness", { press: 0.5 * (boldness - 50) / 50 })], 0.5);
    expect(p["press"]).toBeCloseTo(odds, 1);
    expect(Math.abs(p["press"]! - odds)).toBeLessThan(0.006);
  });

  it("keeps every option possible under all the traits at once, and still counts one more point of one", () => {
    const base = { fight: 0.5, retreat: 0.5 };
    const all = (extra = 0) => ["boldness", "pride", "stubbornness", "impulsiveness"].map((name, index) => trait(name, { fight: -1.4 - (index === 0 ? extra : 0), retreat: 1.4 }));
    const odds = influenced(base, all(), 1);
    expect(odds["fight"]).toBeGreaterThan(0.04);
    expect(influenced(base, all(0.1), 1)["fight"]).toBeLessThan(odds["fight"]!);
  });

  it("lets fear, a near death and a scarce escape bring a bold character under three in ten", () => {
    const bold = trait("boldness", { press: 0.4 });
    const held = [trait("feared family", { press: -0.4 }), trait("near death", { press: -0.35 }), trait("saves the escape", { press: -0.15 })];
    expect(influenced({ press: 0.45, retreat: 0.55 }, [bold], 0.5)["press"]).toBeGreaterThan(0.55);
    expect(influenced({ press: 0.45, retreat: 0.55 }, [bold, ...held], 0.5)["press"]).toBeLessThan(0.3);
  });

  it("moves smoothly through the middle of a slider", () => {
    const odds = Array.from({ length: 21 }, (_, index) => influenced({ press: 0.5, retreat: 0.5 }, [trait("boldness", { press: (index * 5 - 50) / 100 })], 0.5)["press"]!);
    for (let index = 1; index < odds.length; index++) { expect(odds[index]!).toBeGreaterThan(odds[index - 1]!); expect(odds[index]! - odds[index - 1]!).toBeLessThan(0.05); }
  });

  it("ignores an influence the model already answered with, and caps the ones it applies", () => {
    const base = { a: 0.5, b: 0.5 };
    expect(influenced(base, [trait("greed", { a: 1 }, "model")], 0.5)).toEqual(influenced(base, [], 0.5));
    expect(influenced(base, [trait("greed", { a: 50 })], 0.5)).toEqual(influenced(base, [trait("greed", { a: INFLUENCE_CAP })], 0.5));
    expect(influenced(base, [trait("greed", { a: Number.NaN })], 0.5)).toEqual(influenced(base, [], 0.5));
  });

  it("draws nothing for one option or a lawful character", () => {
    let draws = 0;
    const rng = () => { draws += 1; return 0.99; };
    expect(select({ source: "rules", base: { leave: 1 }, influences: [], lawchaos: 100, rng })).toMatchObject({ pick: "leave", roll: null });
    expect(select({ source: "rules", base: { a: 0.6, b: 0.4 }, influences: [], lawchaos: 0, rng })).toMatchObject({ pick: "a", roll: null });
    expect(select({ source: "rules", base: {}, influences: [], lawchaos: 50, rng })).toBeNull();
    expect(draws).toBe(0);
    expect(settled("leave", "the only way out").settled).toBe("the only way out");
  });

  it("draws in proportion to the odds and repeats from its stream", () => {
    const counts: Record<string, number> = {};
    const rng = stream("odds", 1);
    for (let n = 0; n < 4000; n++) { const pick = select({ source: "model", base: { a: 0.7, b: 0.3 }, influences: [], lawchaos: 50, rng })!; counts[pick.pick] = (counts[pick.pick] ?? 0) + 1; }
    const odds = influenced({ a: 0.7, b: 0.3 }, [], 0.5)["a"]!;
    expect(counts["a"]! / 4000).toBeCloseTo(odds, 1);
    const one = stream("fork", 3), two = stream("fork", 3), other = stream("fork", 4);
    const first = [one(), one(), one()];
    expect([two(), two(), two()]).toEqual(first);
    expect([other(), other(), other()]).not.toEqual(first);
  });

  it("repeats a recorded draw without one influence", () => {
    const boldness = trait("boldness", { press: 1.2 });
    const calm = trait("patience", { retreat: 0.01 });
    const played = select({ source: "model", base: { press: 0.45, retreat: 0.55 }, influences: [boldness, calm], lawchaos: 50, rng: () => 0.6 })!;
    expect(played.pick).toBe("press");
    expect(without(played, ["boldness"]).pick).toBe("retreat");
    expect(without(played, ["patience"]).pick).toBe("press");
    expect(without(played, []).probabilities).toEqual(played.probabilities);
  });
});
