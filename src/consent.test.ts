import { describe, expect, it } from "vitest";
import type { AgentCommand, ModNet, RunReport } from "@rpgm-tools/neo-angband-core";
import { readConfig, writeConfig, type SquireConfig } from "./config.js";
import { recordedReply } from "./decision/replay.js";
import { suppliedWorld, type World } from "./harness.js";
import type { Experience } from "./learning/experience.js";
import { memoryStore } from "./memory/kv.js";
import { defaultPersona, type Persona } from "./persona/persona.js";
import { createRuntime, type SquireHost } from "./runtime.js";
import { defaultCfg, type SquireCfg } from "./settings.js";
import type { SystemOneRequest } from "./brain/systemone.js";

const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

/** The local day of the test clock, as the saved spend names it. */
const DAY = ((at: Date) => `${String(at.getFullYear())}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`)(new Date(1000));

/** Squire's own rules, with no server involved. */
const RULES: Partial<SquireCfg> = { useModel: false, errandCampaign: true };

/** A fight worth weighing: a creature in reach of an arrow, room to back off and stairs down. */
const room = (): World => suppliedWorld({
  map: ["####################", "#..................#", "#<.......@........>#", "#..................#", "####################"],
  player: { cls: "Ranger", race: "Dunadan", depth: 2, maxDepth: 2, level: 6, maxLevel: 6, hp: 44, maxHp: 50 }, quiver: ["30 Arrows"], worn: ["a Long Bow (x3) (+0,+0)", "a Dagger (1d4) (+0,+0)"],
  monsters: [{ id: 2, race: "cave spider", level: 2, speed: 120, hp: 3, maxHp: 3, grid: { x: 14, y: 2 } }], monsterRecall: () => "It can bite to hurt (1d4).",
});

interface Setup { readonly key?: boolean; readonly config?: Partial<SquireConfig>; readonly cfg?: Partial<SquireCfg>; readonly mark?: boolean; readonly net?: boolean; readonly saved?: unknown }

/** A game whose network goes nowhere: every request is written down and answered from a recording. */
function game(setup: Setup = {}) {
  let prefs: unknown = writeConfig({ ...readConfig(undefined), backend: "jev", ...setup.config });
  let saved: unknown = setup.saved ?? null;
  let ended: ((report: RunReport) => void) | undefined;
  const asked: { readonly url: string; readonly body: string }[] = [];
  const net = {
    transport: "relay",
    async request(request: { readonly url: string; readonly body?: string }) {
      asked.push({ url: request.url, body: request.body ?? "" });
      const body = recordedReply(JSON.parse(request.body ?? "{}") as SystemOneRequest, { shoot: 0.5, fight: 0.3 });
      return { ok: true, status: 200, headers: {}, body };
    },
    secrets: { storage: "os", has: async () => ({ present: setup.key ?? true }), fromEnv: async () => ({ ok: false, problem: "none" }), set: async () => ({ ok: true }), delete: async () => {} },
  } as unknown as ModNet;
  const host: SquireHost = {
    log: () => {},
    prefs: { get: () => prefs, set: (value) => { prefs = value; } },
    characterStore: { get: () => saved, set: (value) => { saved = JSON.parse(JSON.stringify(value)); } },
    character: { key: () => "Hero", onRunEnd: (listener) => { ended = listener; } },
    ...(setup.net === false ? {} : { net }),
    snapshot: () => ({ token: { epoch: 1, revision: 1 } }) as never,
    ...(setup.mark === false ? {} : { controller: { setStatus: () => {}, markNondeterministic: () => {}, release: () => {} } }),
  };
  const rt = createRuntime(host, { store: memoryStore(), now: () => 1000 });
  return {
    rt, asked, saved: () => saved, config: () => readConfig(prefs), end: (report: RunReport) => ended!(report),
    async play(world: World, tries = 12): Promise<AgentCommand | null> {
      const controller = rt.controllerFor({ ...defaultCfg(), ...setup.cfg }, world.terrain, () => (_view, act) => act.hold());
      for (let n = 0; n < tries; n++) { await settle(); const command = controller(world.view, world.act); if (command !== null) return command; }
      return null;
    },
  };
}

const death = (world: World): RunReport => ({ outcome: "death", cause: "a cave spider", key: "Hero", name: "Hero", race: "Dunadan", cls: "Ranger", level: 6, maxLevel: 6, maxDepth: 2, depth: 2, gold: 0, turn: world.view.turn(), score: 0, scored: false, endedAt: 1, history: [], messages: [], belongings: [], sheet: null, birth: { name: "Hero", race: "Dunadan", cls: "Ranger", stats: [10, 10, 10, 10, 10] } });

describe("permission to ask a model", () => {
  it("asks when the session may use one, and sends the command the recorded answer led to", async () => {
    const g = game();
    const command = await g.play(room());
    expect(command).not.toBeNull();
    expect(g.asked.length).toBeGreaterThan(0);
    const row = g.rt.session()!.recent[0] ?? null;
    g.rt.recordCommand({ code: "hold" }, room().view);
    const [report] = await g.rt.postmortems();
    expect(row ?? report!.reviews[0]).not.toBeNull();
    expect(report!.counts.bySource.model).toBe(1);
  });

  it.each<[string, Setup]>([
    ["the player turned the model off", { cfg: { useModel: false } }], ["the player chose the rules", { cfg: RULES }],
    ["no key is stored", { key: false }],
    ["the game cannot mark the save", { mark: false }],
    ["today's budget is spent", { config: { caps: { perSessionUsd: 0, perDayUsd: 1 }, spend: { day: DAY, usd: 5 } } }],
    ["no server is chosen", { config: { backend: "none" } }],
    ["the game grants no network", { net: false }],
  ])("sends nothing at all when %s, and still plays", async (_why, setup) => {
    const g = game(setup);
    expect(await g.play(room())).not.toBeNull();
    expect(g.asked).toEqual([]);
  });
});

describe("a character's memories", () => {
  const spider: Experience = { family: "spider", goal: "fight", bad: 3, good: 0, lastTurn: 1 };

  it("are written to its own save when something goes badly, and read back", async () => {
    const g = game({ cfg: RULES });
    const world = room();
    const command = await g.play(world);
    expect(command).not.toBeNull();
    world.advance(10);
    world.setPlayer({ hp: 12 });
    await g.play(world, 3);
    g.rt.recordCommand({ code: "hold" }, world.view);
    const kept = g.rt.character().experience ?? [];
    expect(kept).toMatchObject([{ family: "spider", bad: 1 }]);
    const again = game({ saved: g.saved() });
    expect(again.rt.character().experience).toEqual(kept);
  });

  it("reach an heir, and never an unrelated new character", async () => {
    const parent: Persona = { ...defaultPersona("Hero"), sliders: { ...defaultPersona().sliders, inheritance: 100 } };
    const g = game({ cfg: RULES, config: { rollOn: "like" } });
    g.rt.saveCharacter({ ...g.rt.character(), persona: parent, experience: [spider] });
    const world = room();
    await g.play(world);
    world.setPlayer({ hp: 0, dead: true });
    g.end(death(world));
    for (let n = 0; n < 20; n++) await settle();
    expect(Object.keys(g.config().lineages)).toEqual(["Hero"]);
    /* The fight that killed it is a memory too. */
    expect(g.config().lineages["Hero"]?.experience).toHaveLength(2);
    expect(g.config().lineages["Hero"]?.experience).toContainEqual(spider);

    const line = g.config().lineages["Hero"]!;
    const heir = game({ cfg: RULES, config: { lineages: { Hero: line }, pendingHeir: { lineage: "Hero", parent } } });
    await heir.play(room());
    expect(heir.rt.character().experience).toContainEqual({ ...spider, bad: 1.5, lastTurn: 0, inherited: true });
    expect(heir.rt.character().experience!.every((record) => record.inherited === true)).toBe(true);

    const stranger = game({ cfg: RULES, config: { lineages: { Hero: line, Squire: line } } });
    await stranger.play(room());
    expect(stranger.rt.character().experience ?? []).toEqual([]);
  });
});

describe("telemetry", () => {
  const sent = async (setup: Setup): Promise<string[]> => {
    const g = game({ ...setup, cfg: RULES });
    const world = room();
    await g.play(world);
    world.setPlayer({ hp: 0, dead: true });
    g.end(death(world));
    for (let n = 0; n < 30; n++) await settle();
    return g.asked.map((request) => request.body);
  };
  const at = (level: SquireConfig["telemetry"]["level"]): Setup => ({ config: { telemetry: { level, backstoryConsent: false, endpoint: "https://example.invalid", asked: true } } });

  it("sends nothing without consent, and nothing without the network grant", async () => {
    expect(await sent(at("off"))).toEqual([]);
    expect(await sent({ ...at("full"), net: false })).toEqual([]);
  });

  it("keeps the local decision record out of what a consenting player sends", async () => {
    const bodies = await sent(at("decisions"));
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toMatch(/"(candidates|influences|selection|exclusions|experience|roll)"/);
  });
});
