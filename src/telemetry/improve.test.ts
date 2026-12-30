import { describe, expect, it } from "vitest";
import type { Batch, TelemetryDecision } from "./batch.js";
import { MIN_INSTALLS, proposeImprovements, type ReviewedBatch } from "./improve.js";

const VERSION = "9.9.9";

function decisions(choices: readonly string[]): TelemetryDecision[] {
  return choices.map((choice, t) => ({ t, kind: "x", question: "goal", choice, confidence: null, probs: null, outcome: null }));
}

function entry(install: number, over: Partial<ReviewedBatch> & { readonly died?: boolean; readonly choices?: readonly string[]; readonly version?: string } = {}): ReviewedBatch {
  const batch: Batch = {
    schema: 1, level: "decisions", install_id: `made-up-${String(install)}`, run_id: `run-${String(install)}`, seq: 0, sent_at: "2026-01-01T00:00:00Z", mod_version: over.version ?? VERSION, game_version: "test",
    summary: { persona: { name: "x", race: "x", class: "x" }, outcome: { ended: true, won: false, depth_max: 3, turns: 100, cause_of_death: over.died === false ? null : "a made-up creature" }, top_kills: [], tokens: { input: 0, output: 0, calls: 0 }, calibration: {} },
    decisions: decisions(over.choices ?? [...Array<string>(20).fill("explore"), ...Array<string>(5).fill("fight")]),
  };
  return { batch, consent: over.consent ?? "decisions", granted: over.granted ?? true, reviewedBy: over.reviewedBy === undefined ? "a person" : over.reviewedBy };
}

const many = (count: number, over: Parameters<typeof entry>[1] = {}): ReviewedBatch[] => Array.from({ length: count }, (_, i) => entry(i, over));

describe("proposing shared changes", () => {
  it("names a choice that comes before deaths more often than others, and asks for review", () => {
    const { proposals, used } = proposeImprovements(many(MIN_INSTALLS), VERSION);
    expect(used).toBe(MIN_INSTALLS);
    expect(proposals.map((proposal) => proposal.choice)).toEqual(["fight"]);
    expect(proposals[0]).toMatchObject({ installs: MIN_INSTALLS, needsReview: true, fatalShare: 1 });
    expect(proposals[0]!.summary).toContain("does not show a cause");
  });

  it.each([
    ["no consent", { consent: "off" as const }], ["consent for summaries only", { consent: "summary" as const }], ["no network grant", { granted: false }],
    ["no review", { reviewedBy: null }], ["another version", { version: "1.0.0" }],
  ])("uses nothing with %s", (_name, over) => {
    const { used, refused, proposals } = proposeImprovements(many(MIN_INSTALLS, over), VERSION);
    expect([used, proposals]).toEqual([0, []]);
    expect(refused.reduce((sum, item) => sum + item.count, 0)).toBe(MIN_INSTALLS);
  });

  it("says nothing about too few players, or one player many times, or the same batch twice", () => {
    expect(proposeImprovements(many(MIN_INSTALLS - 1), VERSION).proposals).toEqual([]);
    expect(proposeImprovements(Array.from({ length: 10 }, (_, seq) => { const one = entry(1); return { ...one, batch: { ...one.batch, seq } }; }), VERSION).proposals).toEqual([]);
    expect(proposeImprovements([...many(3), ...many(3)], VERSION)).toMatchObject({ used: 3, proposals: [] });
  });

  it("counts a save copied to another install as that install's own run", () => {
    const copied = many(MIN_INSTALLS).map((one) => ({ ...one, batch: { ...one.batch, run_id: "run-shared" } }));
    expect(proposeImprovements(copied, VERSION)).toMatchObject({ used: MIN_INSTALLS, refused: [], proposals: [{ choice: "fight", installs: MIN_INSTALLS, runs: MIN_INSTALLS }] });
  });

  it("takes the later of two exports of one run and never adds them up", () => {
    const later = many(MIN_INSTALLS).map((one) => ({ ...one, batch: { ...one.batch, sent_at: "2026-02-01T00:00:00Z" } }));
    const both = proposeImprovements([...later, ...many(MIN_INSTALLS)], VERSION);
    expect(both).toMatchObject({ used: MIN_INSTALLS, refused: [{ why: "a later export of the same run replaces it", count: MIN_INSTALLS }] });
    expect(both.proposals).toEqual(proposeImprovements(later, VERSION).proposals);
  });

  it("refuses a batch that holds more than was agreed to", () => {
    const more = many(MIN_INSTALLS).map((one) => ({ ...one, batch: { ...one.batch, level: "full" as const } }));
    expect(proposeImprovements(more, VERSION)).toMatchObject({ used: 0, proposals: [], refused: [{ why: "it holds more than the player agreed to send", count: MIN_INSTALLS }] });
  });

  it("gives the same answer in any order, even when copies disagree", () => {
    const odd = many(2, { choices: Array<string>(12).fill("rest") });
    const entries = [...many(MIN_INSTALLS), ...odd, ...many(2, { reviewedBy: null }), ...many(1, { granted: false })];
    expect(proposeImprovements([...entries].reverse(), VERSION)).toEqual(proposeImprovements(entries, VERSION));
  });

  it("carries no player or run identifier out", () => {
    expect(JSON.stringify(proposeImprovements(many(MIN_INSTALLS), VERSION))).not.toMatch(/made-up|run-/);
  });
});
