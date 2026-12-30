import { describe, expect, it } from "vitest";
import { createGoalPlanner } from "../brain/goals.js";
import { archetype, defaultPersona } from "../persona/persona.js";
import { defaultCfg } from "../settings.js";
import { LEGACY_BASELINE, type BaselineRow } from "./baseline.fixture.js";
import { FORKS, type ForkId } from "./forks.fixture.js";
import { playFork, recordedTransport } from "./replay.js";

const PERSONAS = { default: defaultPersona(), coward: archetype("coward"), berserker: archetype("berserker") } as const;
const RECORDED = { descend: 0.4, fight: 0.3, shoot: 0.2 };

async function row(fork: ForkId, persona: keyof typeof PERSONAS, mode: "rules" | "model"): Promise<BaselineRow> {
  const world = FORKS[fork]();
  const planner = createGoalPlanner({ cfg: defaultCfg(), terrain: world.terrain, persona: PERSONAS[persona], log: () => {}, now: () => 0, rng: () => 0.5 });
  const played = await playFork(world, { planner, transport: mode === "rules" ? null : recordedTransport(RECORDED) });
  const command = played.command;
  return [played.decision.candidates.map((candidate) => candidate.goal).join(" "), played.decision.source, played.decision.pick, command === null ? null : `${command.code}${command.dir === undefined ? "" : ` ${String(command.dir)}`}`, played.asked];
}

describe("the policy before the shared decision, on the slice's forks", () => {
  it("still plays every fork as it was recorded", async () => {
    const now: Record<string, BaselineRow> = {};
    for (const fork of Object.keys(FORKS) as ForkId[]) for (const persona of Object.keys(PERSONAS) as (keyof typeof PERSONAS)[]) for (const mode of ["rules", "model"] as const) now[`${fork}/${persona}/${mode}`] = await row(fork, persona, mode);
    if (process.env["SQUIRE_PRINT_BASELINE"] !== undefined) process.stdout.write(`BASE ${JSON.stringify(now)}\n`);
    expect(now).toEqual(LEGACY_BASELINE);
  });

  it("records that most forks gave no persona a choice", () => {
    const sole = Object.entries(LEGACY_BASELINE).filter(([, [offers]]) => !offers.includes(" "));
    const asked = Object.values(LEGACY_BASELINE).filter((entry) => entry[4] > 0);
    expect(sole.length).toBeGreaterThan(Object.keys(LEGACY_BASELINE).length / 2);
    expect(asked.length).toBeLessThan(4);
    /* The two DL3 stalls: no way down is offered, whoever is playing. */
    for (const [key, [offers]] of Object.entries(LEGACY_BASELINE)) if (key.startsWith("dl3-stock") || key.startsWith("dl3-unknown")) expect(offers).toBe("explore");
  });
});
