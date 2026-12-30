import { describe, expect, it } from "vitest";
import { suppliedWorld } from "../harness.js";
import { archetype, defaultPersona, type Persona } from "../persona/persona.js";
import { createJourney } from "../strategy/journey.js";
import { priced, utility, withoutCatastrophe, type OfferFacts, type PriceFacts } from "./candidates.js";
import { COMMITMENT_TURNS, createCommitment, type Circumstance } from "./commitment.js";
import { readJudgment } from "./contract.js";

const then: Circumstance = { depth: 2, level: "a", turn: 100, awake: [1], health: "fine", status: "", losing: [], purpose: "", goals: ["fight", "descend", "explore"] };

function kept(goal: string, change: Partial<Circumstance>): string | null {
  const commitment = createCommitment();
  commitment.made(goal, then);
  return commitment.holds({ ...then, turn: 110, ...change }).goal;
}

describe("a choice still in force", () => {
  it("stands while nothing that mattered to it changes", () => {
    expect(kept("descend", {})).toBe("descend");
    expect(kept("descend", { goals: ["descend", "explore"] })).toBe("descend");
    expect(kept("descend", { awake: [] })).toBe("descend");
  });

  it.each<[string, Partial<Circumstance>]>([
    ["another creature wakes", { awake: [1, 2] }], ["the level changes", { level: "b" }], ["health changes", { health: "hurt" }], ["a condition starts", { status: "poisoned" }],
    ["an order arrives", { purpose: "order" }], ["it cannot be carried out", { goals: ["fight"] }], ["a new option appears", { goals: [...then.goals, "fetch"] }],
    ["it is now expected to lose", { losing: ["descend"] }], ["it is old", { turn: then.turn + COMMITMENT_TURNS + 1 }],
  ])("is weighed again when %s", (_why, change) => {
    expect(kept("descend", change)).toBeNull();
  });

  it("ends a fight's plan when the creature is gone, and never repeats a potion by itself", () => {
    expect(kept("fight", { awake: [] })).toBeNull();
    expect(kept("heal", { goals: [...then.goals, "heal"] })).toBeNull();
  });

  it("ends when the last command did not do what it was chosen for", () => {
    const commitment = createCommitment();
    commitment.made("descend", then);
    commitment.broken("refused");
    expect(commitment.holds(then)).toEqual({ goal: null, why: "refused" });
  });
});

describe("turning back on a staircase", () => {
  /** Cross between levels 1 and 2 on staircases underfoot, then ask about going down once more. */
  function crossed(persona: Persona, policy: "open" | "legacy", crossings = 12) {
    const w = suppliedWorld({ map: ["#####", "#<@>#", "#####"], player: { cls: "Ranger", depth: 1, maxDepth: 2, level: 6, maxLevel: 6, hp: 40, maxHp: 40 }, worn: ["a Long Bow (x3) (+0,+0)"], quiver: ["40 Arrows"] });
    const journey = createJourney(w.terrain, undefined, undefined, () => 0);
    journey.setPolicy(policy);
    journey.setPersona(persona);
    for (let n = 0; n < crossings; n++) {
      const down = w.view.player().depth === 1;
      w.moveTo({ x: down ? 3 : 1, y: 1 });
      w.advance(10);
      journey.stairCommand({ ...w.view }, down ? w.act.descend() : w.act.ascend());
      w.setPlayer({ depth: down ? 2 : 1 });
      w.advance(10);
      journey.canStair({ ...w.view }, !down);
    }
    w.moveTo({ x: 2, y: 1 });
    w.advance(10);
    return { journey, view: { ...w.view } };
  }

  it("gets dearer for everyone alike instead of being forbidden", () => {
    const rows = [defaultPersona(), archetype("coward"), archetype("berserker")].map((persona) => {
      const { journey, view } = crossed(persona, "open");
      return journey.openOffers([{ goal: "descend", criteria: "", risk: 0 }], view, persona, new Set(), false, null);
    });
    for (const row of rows) {
      expect(row.offers.map((offer) => offer.goal)).toContain("descend");
      expect(row.descent.costs.find((cost) => cost.kind === "back and forth")?.amount).toBeCloseTo(1.2);
      expect(row.descent.costs).toEqual(rows[0]!.descent.costs);
    }
  });

  it("counts each retreat once, and not the trip down that follows it", () => {
    for (const [crossings, retreats] of [[2, 1], [4, 2], [6, 3]] as const) {
      const { journey, view } = crossed(defaultPersona(), "open", crossings);
      const { descent } = journey.openOffers([{ goal: "descend", criteria: "", risk: 0 }], view, defaultPersona(), new Set(), false, null);
      const cost = descent.costs.find((row) => row.kind === "back and forth");
      expect(cost?.amount, `${String(retreats)} retreats`).toBeCloseTo(0.3 * retreats);
      expect(cost?.note).toContain(`${String(retreats)} time${retreats === 1 ? "" : "s"} lately`);
    }
  });

  it("still charges going up again for every crossing, so a retreat gets no cheaper", () => {
    for (const [crossings, amount] of [[3, 0.6], [5, 1.2]] as const) {
      const { journey, view } = crossed(defaultPersona(), "open", crossings);
      const { leaving } = journey.openOffers([{ goal: "leave_level", criteria: "", risk: 0 }], view, defaultPersona(), new Set(), false, null);
      expect(leaving.find((row) => row.kind === "back and forth")?.amount).toBeCloseTo(amount);
    }
  });
});

describe("the danger guard", () => {
  const offer = (goal: string, survival: number, extra: Partial<OfferFacts> = {}): OfferFacts => ({ goal, risk: 0.5, survival, ...extra });
  const goals = (offers: readonly OfferFacts[], deathwish = false) => withoutCatastrophe(offers, deathwish).kept.map((row) => row.goal);

  it("keeps the only way out however bad it is", () => {
    expect(goals([offer("phase", -5)])).toEqual(["phase"]);
  });

  it("keeps the least bad when every option may kill", () => {
    expect(goals([offer("rest", -20), offer("retreat", -3)])).toEqual(["retreat"]);
  });

  it("counts an escape's uncertainty as a chance and an attack's as a chance to miss", () => {
    const lost = { uncertain: true as const, forecast: { meanLoss: 9, scenarioLoss: 9, viable: false, unknown: [] } };
    expect(goals([offer("fight", -3, lost), offer("phase", -3, lost), offer("retreat", 4)])).toEqual(["phase", "retreat"]);
  });

  it("lets an attack stand beside a step that is just as likely to end in death, but not beside a jump away", () => {
    const lost = { forecast: { meanLoss: 20, scenarioLoss: 30, after: -20, viable: false, unknown: [] } };
    expect(goals([offer("shoot", -3, lost), offer("retreat", 0.5, lost)])).toEqual(["shoot", "retreat"]);
    expect(goals([offer("shoot", -3, lost), offer("phase", 0.5, lost)])).toEqual(["phase"]);
  });

  it("is lifted by a death wish", () => {
    expect(goals([offer("fight", -3), offer("retreat", 4)], true)).toEqual(["fight", "retreat"]);
  });
});

describe("the price of danger", () => {
  const facts = (extra: Partial<PriceFacts> = {}): PriceFacts => ({ hp: 10, maxHp: 10, manaMissing: 0, incoming: 10, threatened: true, pursued: false, trainingNeed: 0, supplyNeed: 0, wayDownKnown: false, descentCosts: [], ...extra });
  const attack = (meanLoss: number): OfferFacts => ({ goal: "shoot", risk: 1, forecast: { meanLoss, scenarioLoss: meanLoss, viable: false, unknown: ["hp-prior"] } });
  const step: OfferFacts = { goal: "retreat", risk: 0.5, forecast: { meanLoss: 5, scenarioLoss: 5, viable: false, unknown: ["pursuit"], escaped: false, complete: false } };
  const worth = (offer: OfferFacts, extra: Partial<PriceFacts> = {}) => utility(priced(offer, facts(extra)));

  it("still tells a bad fight from a hopeless one", () => {
    expect(worth(attack(12))).toBeGreaterThan(worth(attack(60)));
    expect(priced(attack(60), facts()).loss).toBe(1);
  });

  it("makes stepping away from a creature that keeps pace worth less, and a real way out no less", () => {
    expect(worth(step, { pursued: true })).toBeLessThan(worth(step));
    const out: OfferFacts = { ...step, forecast: { ...step.forecast!, escaped: true, complete: true } };
    expect(worth(out, { pursued: true })).toBe(worth(out));
  });

  it("prefers a fight it can win over steps that leave the fight still to come", () => {
    expect(worth(attack(4), { pursued: true })).toBeGreaterThan(worth(step, { pursued: true }));
  });
});

describe("errands", () => {
  const facts = (extra: Partial<PriceFacts> = {}): PriceFacts => ({ hp: 20, maxHp: 20, manaMissing: 0, incoming: 0, threatened: false, pursued: false, trainingNeed: 0, supplyNeed: 0, wayDownKnown: true, descentCosts: [], ...extra });
  const worth = (goal: string, extra: Partial<PriceFacts> = {}) => utility(priced({ goal, risk: 0.02 }, facts(extra)));

  it("prices exploring with wounds as the stairs are priced, a little at a time", () => {
    expect(worth("explore", { hp: 16 })).toBeCloseTo(worth("explore"));
    expect(worth("explore", { hp: 10 })).toBeLessThan(worth("explore", { hp: 14 }));
    expect(worth("rest", { hp: 5 })).toBeGreaterThan(worth("explore", { hp: 5 }) + 2);
  });

  it("makes an errand worth less the more a creature close by can hurt the character", () => {
    expect(worth("explore", { incoming: 10 })).toBeLessThan(worth("explore", { incoming: 5 }));
    expect(worth("swing_unseen", { incoming: 60 })).toBeLessThan(worth("swing_unseen", { incoming: 20 }));
  });

  it("makes the shops worth more the emptier the pack is", () => {
    expect(worth("shop", { supplyNeed: 1 })).toBeGreaterThan(worth("shop", { supplyNeed: 0.5 }));
  });
});

describe("reading a judgment", () => {
  const choice = (picked: string, probabilities: Record<string, number>) => ({ goal: { type: "choice" as const, choice: picked, confidence: 0.6, probabilities } });

  it("keeps the odds over the options sent, scaled to one", () => {
    expect(readJudgment(choice("fight", { fight: 0.6, rest: 0.2, none_of_these: 0.2 }), ["fight", "rest"])).toEqual({ kind: "judged", odds: { fight: 0.6 / 0.8, rest: 0.2 / 0.8 }, confidence: 0.6 });
  });

  it("refuses what does not fit the options, and never repairs it", () => {
    expect(readJudgment({}, ["fight"]).kind).toBe("unusable");
    expect(readJudgment({ goal: { type: "noul", noul: 1 } } as never, ["fight"]).kind).toBe("unusable");
    expect(readJudgment(choice("teleport", { teleport: 1 }), ["fight"]).kind).toBe("unusable");
    expect(readJudgment(choice("fight", { fight: Number.NaN }), ["fight"]).kind).toBe("unusable");
    expect(readJudgment(choice("fight", { fight: 0 }), ["fight"]).kind).toBe("unusable");
    expect(readJudgment(choice("none_of_these", { fight: 0.1 }), ["fight"]).kind).toBe("none");
  });
});
