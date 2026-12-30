import { describe, expect, it, vi } from "vitest";
import type { Api2EventMap, Api2InputState, Api2Subscription, JsonRecord, KnownItem, KnownMonster, KnownPlayer, KnownStore, KnownTarget, KnownWorldData, ModApi2 } from "@rpgm-tools/neo-angband-mod-sdk";
import { squareIsDisarmableTrap, TRF, TV, type InputSnapshot, type ItemView, type PlayerView, type StoreView, type TargetView } from "@rpgm-tools/neo-angband-core";
import { FEAT, suppliedWorld, world, type World } from "./harness.js";
import { GAME_TERRAIN } from "./terrain-records.fixture.js";
import { recordFlags } from "./terrain.js";
import { clearShot, forecastExposure } from "./brain/threat-model.js";
import { attackOutcome } from "./brain/combat-kit.js";
import { floorAmmunitionIndex } from "./brain/items.js";
import { createGoalPlanner } from "./brain/goals.js";
import { defaultCfg } from "./settings.js";
import { defaultPersona } from "./persona/persona.js";
import { createEncounterCapture } from "./journal.js";
import { createBridge } from "./api2/host.js";
import { createTick } from "./api2/controller.js";
import { HUNGRY_BELOW } from "./brain/pack.js";
import { contentTerrain as contentTerrain1, viewInput as viewInput1, viewWorld as viewWorld1, type HostReads } from "./host-adapter.js";
import { contentTerrain, viewInput, viewWorld, watchMessages, type Api2Reads } from "./host-adapter-api2.js";

/*
 * Each test states one set of game facts twice: once as the API 1 host hands it over (an AgentView and an input snapshot), and once as API 2 hands it over (the known world Core builds from the same game, and the content records). The two adapters must then give the same answer wherever the known world carries the fact.
 */

const ok = <T>(value: T) => Promise.resolve({ ok: true as const, value });
const refused = () => Promise.resolve({ ok: false as const, reason: "unavailable" as const, message: "no game" });

interface FakeSpec {
  readonly world?: KnownWorldData | null;
  readonly input?: Api2InputState | null;
  readonly records?: Readonly<Record<string, readonly JsonRecord[]>>;
  readonly knowledge?: Awaited<ReturnType<ModApi2["view"]["knowledge"]>>;
}

interface Fake {
  readonly api: Api2Reads;
  emit(text: string): void;
  readonly listening: () => number;
}

function fakeApi(spec: FakeSpec): Fake {
  const listeners = new Map<string, (payload: Api2EventMap["message"]) => void>();
  let next = 0;
  const api = {
    view: {
      knowledge: () => Promise.resolve(spec.knowledge ?? { ok: false, reason: "unavailable", message: "no knowledge" }),
      world: () => (spec.world === undefined || spec.world === null ? refused() : ok(spec.world)),
      input: () => (spec.input === undefined || spec.input === null ? refused() : ok(spec.input)),
    },
    content: {
      records: (file: string) => {
        const records = spec.records?.[file];
        return records === undefined ? refused() : ok(records);
      },
    },
    events: {
      on: (name: string, listener: (payload: Api2EventMap["message"]) => void) => {
        if (name !== "message") return refused();
        const subscription: Api2Subscription = { id: `s${String(++next)}` };
        listeners.set(subscription.id, listener);
        return ok(subscription);
      },
      off: (subscription: Api2Subscription) => {
        listeners.delete(subscription.id);
        return ok(null);
      },
    },
  } as unknown as Api2Reads;
  return {
    api,
    emit: (text) => {
      for (const listener of listeners.values()) listener({ text, type: 0 });
    },
    listening: () => listeners.size,
  };
}

/** The look command's health bands (look_mon_desc), as Core's known world applies them. */
function bandOf(hp: number, maxHp: number): KnownMonster["health"] {
  if (hp >= maxHp) return "unhurt";
  const perc = Math.trunc((100 * hp) / maxHp);
  if (perc >= 60) return "somewhat";
  if (perc >= 25) return "wounded";
  if (perc >= 10) return "badly";
  return "almost";
}

/** Terrain records indexed by the harness's feature numbers, with PASSABLE where the harness map lets the character walk. */
function harnessTerrainRecords(): JsonRecord[] {
  const passable = new Set<number>([FEAT.FLOOR, FEAT.DOWN_STAIR, FEAT.LAVA, FEAT.GENERAL, FEAT.ALCHEMY, FEAT.WEAPON, FEAT.ARMOUR, FEAT.UP_STAIR, FEAT.OPEN_DOOR, FEAT.HOME]);
  const size = Math.max(...Object.values(FEAT)) + 1;
  return Array.from({ length: size }, (_, feat) => ({ code: `F${String(feat)}`, flags: passable.has(feat) ? ["LOS | PASSABLE"] : ["WALL"] }));
}

/** The first seven trap kinds, numbered and flagged as in the game's trap records. Only the trap door and the pit carry TRAP. */
const TRAP_RECORDS: JsonRecord[] = [
  { name: { name: "no trap" } },
  { name: { name: "glyph of warding" }, flags: ["GLYPH | VISIBLE | FLOOR"] },
  { name: { name: "decoy" }, flags: ["GLYPH | VISIBLE | FLOOR"] },
  { name: { name: "door lock" }, flags: ["LOCK | INVISIBLE"] },
  { name: { name: "web" }, flags: ["WEB | VISIBLE"] },
  { name: { name: "trap door" }, flags: ["TRAP | FLOOR | DOWN"] },
  { name: { name: "pit" }, flags: ["TRAP | FLOOR | PIT"] },
];

/** A trap on the live map: its kind, whether the character has found it, and how many turns it stays disabled. */
interface LiveTrap {
  readonly x: number;
  readonly y: number;
  readonly kind: number;
  readonly found: boolean;
  readonly timeout?: number;
}

/** The trap's live flags: its kind's flags, plus VISIBLE once the character has found it. */
function liveFlags(trap: LiveTrap): Set<number> {
  const names = recordFlags(TRAP_RECORDS[trap.kind]?.["flags"]);
  if (trap.found) names.add("VISIBLE");
  return new Set([...names].map((name) => TRF[name as keyof typeof TRF]));
}

/** The trap kind's name, as the known world reports it. */
function kindName(kind: number): string {
  const name = TRAP_RECORDS[kind]?.["name"];
  return name !== null && typeof name === "object" && !Array.isArray(name) && typeof name["name"] === "string" ? name["name"] : "";
}

/** Whether the API 1 view reports a trap on the trap's square, asked of the game's own CellView.trap predicate over the same live traps. */
function api1Trap(traps: readonly LiveTrap[], at: LiveTrap): boolean {
  const width = 64;
  const live = new Map<number, unknown[]>();
  for (const trap of traps) {
    const index = trap.y * width + trap.x;
    live.set(index, [...(live.get(index) ?? []), { tidx: trap.kind, kind: { tidx: trap.kind, name: kindName(trap.kind) }, grid: { x: trap.x, y: trap.y }, power: 0, timeout: trap.timeout ?? 0, flags: liveFlags(trap) }]);
  }
  const state = { chunk: { width }, traps: live } as unknown as Parameters<typeof squareIsDisarmableTrap>[0];
  return squareIsDisarmableTrap(state, { x: at.x, y: at.y });
}

/** The traps on a square as the known world remembers them: the visible ones, by kind index and name, as Core's known level lists them. */
function rememberedTraps(traps: readonly LiveTrap[], x: number, y: number): { index: number; name: string; disabled: boolean }[] {
  return traps.filter((trap) => trap.x === x && trap.y === y && liveFlags(trap).has(TRF.VISIBLE)).map((trap) => ({ index: trap.kind, name: kindName(trap.kind), disabled: false }));
}

/** The harness world over these live traps, its API 1 view showing a trap wherever the game's predicate does. */
function worldWithTraps(spec: Parameters<typeof world>[0], traps: readonly LiveTrap[]): World {
  return world({ ...spec, traps: traps.filter((trap) => api1Trap(traps, trap)).map((trap) => ({ x: trap.x, y: trap.y })) });
}

/** The flags the character's monster lore has learned, for the known world. */
const LEARNED = new Set(["ANIMAL", "EVIL"]);

/** The timed effects with more than one grade, and a few with one, as the game's player_timed records grade them. */
const TIMED_RECORDS: JsonRecord[] = [
  { name: "BLIND", grade: [{ max: 10000, name: "Blind" }] },
  { name: "CONFUSED", grade: [{ max: 10000, name: "Confused" }] },
  { name: "AFRAID", grade: [{ max: 10000, name: "Afraid" }] },
  { name: "POISONED", grade: [{ max: 10000, name: "Poisoned" }] },
  { name: "PARALYZED", grade: [{ max: 10000, name: "Paralyzed!" }] },
  { name: "CUT", grade: [{ max: 10, name: "Graze" }, { max: 25, name: "Light Cut" }, { max: 50, name: "Bad Cut" }, { max: 100, name: "Nasty Cut" }, { max: 200, name: "Severe Cut" }, { max: 1000, name: "Deep Gash" }, { max: 10000, name: "Mortal Wound" }] },
  { name: "STUN", grade: [{ max: 50, name: "Stun" }, { max: 150, name: "Heavy Stun" }, { max: 10000, name: "Knocked Out" }] },
];

/** The status field each timed record stands for. */
const STATUS_RECORD: Readonly<Record<string, string>> = { blind: "BLIND", confused: "CONFUSED", afraid: "AFRAID", poisoned: "POISONED", paralyzed: "PARALYZED", cut: "CUT", stun: "STUN" };

const TIMED_FIELDS = ["blind", "confused", "afraid", "poisoned", "cut", "stun", "paralyzed", "fast", "sprint", "protEvil", "hero", "shero", "shield", "stoneskin", "blessed", "fastcast", "resAcid", "resElec", "resFire", "resCold", "resPois", "terror", "amnesia", "image"] as const;

/** The name of the grade a duration falls in, by the status line's walk (prt_tmd): the first grade whose maximum covers it. Core says "active" when it has no grades to walk. */
function gradeName(field: string, value: number): string | null {
  if (value <= 0) return null;
  const grades = TIMED_RECORDS.find((record) => record["name"] === STATUS_RECORD[field])?.["grade"];
  if (!Array.isArray(grades)) return "active";
  const found = grades.find((grade) => grade !== null && typeof grade === "object" && !Array.isArray(grade) && typeof grade["max"] === "number" && value <= grade["max"]) ?? grades[grades.length - 1];
  return found !== null && typeof found === "object" && !Array.isArray(found) && typeof found["name"] === "string" ? found["name"] : null;
}

/** The player as the known world shows it: grade names for timed effects, the food meter as a percentage, and recall and descent as on or off. */
function knownPlayer(player: PlayerView): KnownPlayer {
  const { status, recall, descent, ...rest } = player;
  const timed = Object.fromEntries(TIMED_FIELDS.map((field) => [field, gradeName(field, (status as unknown as Record<string, number | undefined>)[field] ?? 0)]));
  return {
    ...rest,
    status: { ...timed, food: Math.trunc(status.food / 100), foodGrade: null, fearful: status.fearful ?? false } as KnownPlayer["status"],
    recall: (recall ?? 0) > 0,
    descent: (descent ?? 0) > 0,
  } as unknown as KnownPlayer;
}

/** An item as the known world shows it: a charging count where API 1 had a timeout. A light's fuel shows only in its name, so it charges nothing. */
function knownItem(item: ItemView): KnownItem {
  const { timeout, ...rest } = item;
  return { ...rest, charging: item.tval !== TV.LIGHT && timeout > 0 ? 1 : 0, unknownRunes: false } as unknown as KnownItem;
}

function knownTarget(target: TargetView | null): KnownTarget | null {
  return target === null ? null : { monster: target.midx > 0 ? target.midx : null, grid: target.grid };
}

function knownStore(store: StoreView): KnownStore {
  return { ...store, stock: store.stock.map((item) => ({ ...knownItem(item), index: item.index, ...(item.price === undefined ? {} : { price: item.price }) })) };
}

/** The known world Core builds from the same game the API 1 view shows, holding these live traps. */
function knownFrom(w: World, traps: readonly LiveTrap[] = SCENE_TRAPS): KnownWorldData {
  const view = w.view;
  const { width, height } = view.mapBounds();
  const cells: NonNullable<KnownWorldData["level"]>["cells"][number][] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cell = view.cell(x, y);
      if (cell === null || !cell.known) continue;
      cells.push({
        x,
        y,
        visible: cell.inView,
        lit: cell.inView ? true : null,
        seen: cell.inView,
        glow: false,
        vault: false,
        remembered: {
          feat: cell.feat,
          passable: true,
          items: null,
          traps: rememberedTraps(traps, x, y),
          objects: Array.from({ length: cell.objectCount }, () => ({ sensed: true as const, money: false })),
        },
      });
    }
  }
  const token = { epoch: 1, revision: 7 };
  const player = view.player();
  return {
    version: 1,
    token,
    turn: view.turn(),
    player: knownPlayer(player),
    inventory: view.inventory().map(knownItem),
    equipment: view.equipment().map((item) => (item === null ? null : knownItem(item))),
    quiver: (view.quiver?.() ?? []).map(knownItem),
    floorHere: view.floorItems(player.grid.x, player.grid.y).map(knownItem),
    monstersHidden: null,
    equipmentSlots: null,
    monsters: view.monsters().map((m): KnownMonster => ({
      id: m.id,
      race: m.race,
      raceIndex: m.raceIndex,
      grid: m.grid,
      visible: m.visible,
      health: bandOf(m.hp, m.maxHp),
      living: true,
      status: [...(m.asleep ? ["asleep" as const] : []), ...(m.confused ? ["confused" as const] : []), ...(m.afraid ? ["afraid" as const] : []), ...(m.stunned ? ["stunned" as const] : [])],
      look: "",
      raceLevel: m.level,
      raceSpeed: m.speed,
      knownFlags: m.raceFlags.filter((flag) => LEARNED.has(flag)),
      knownSpells: [...(m.knownSpellFlags ?? [])],
      unique: m.unique,
      questGuardian: m.questGuardian ?? false,
      finalGuardian: m.finalGuardian ?? false,
      blows: [],
      spellFrequency: null,
      innateFrequency: null,
      averageHp: null,
    })),
    target: knownTarget(view.target()),
    targetReadable: true,
    stores: view.stores().map(knownStore),
    spellbooks: view.spellbooks(),
    level: { token, levelId: 1, depth: player.depth, width, height, cells },
  };
}

/** The API 1 host for the same world: the view builder, a state, and an input snapshot carrying the pack and the worn gear. */
function api1Host(w: World): Pick<HostReads, "core" | "state" | "snapshot"> {
  const snapshot = { token: { epoch: 1, revision: 7 }, core: { inventory: w.view.inventory(), equipment: w.view.equipment() } } as unknown as InputSnapshot;
  return {
    core: { createAgentView: () => w.view } as unknown as NonNullable<HostReads["core"]>,
    state: {} as NonNullable<HostReads["state"]>,
    snapshot: () => snapshot,
  };
}

/** The scene's one trap: a trap door the character has found. */
const SCENE_TRAPS: readonly LiveTrap[] = [{ x: 2, y: 2, kind: 5, found: true }];

function scene(): World {
  return worldWithTraps({
    map: [
      "##########",
      "#@..*..>.#",
      "#..r.....#",
      "#...,,,..#",
      "#+########",
    ],
    player: { hp: 30, maxHp: 40, depth: 3 },
    monsters: [
      { grid: { x: 3, y: 2 }, race: "jackal", raceIndex: 12, hp: 7, maxHp: 8, level: 1, raceFlags: ["ANIMAL", "GROUP_AI"], asleep: true },
      { grid: { x: 6, y: 1 }, race: "white jelly", raceIndex: 10, hp: 3, maxHp: 20, level: 5, raceFlags: ["NEVER_MOVE", "EVIL"], afraid: true, stunned: true },
    ],
    target: { midx: 2, grid: { x: 6, y: 1 } },
    pack: ["3 Flasks of Oil", "2 Potions of Cure Light Wounds"],
    quiver: ["12 Arrows"],
    worn: ["a Dagger"],
    spells: [{ name: "Magic Missile", sidx: 0, mana: 1, fail: 22 }],
    floor: [{ x: 1, y: 1, name: "a Scroll of Phase Door" }],
  }, SCENE_TRAPS);
}

/*
 * One square for each trap kind. The door lock sits on a closed door, where the game puts one. The hidden pit has not been found, and the disabled pit has been found and switched off for three turns.
 */
const KIND_TRAPS: readonly LiveTrap[] = [
  { x: 2, y: 1, kind: 1, found: false },
  { x: 3, y: 1, kind: 2, found: false },
  { x: 4, y: 1, kind: 3, found: false },
  { x: 5, y: 1, kind: 4, found: false },
  { x: 6, y: 1, kind: 5, found: true },
  { x: 7, y: 1, kind: 6, found: true },
  { x: 8, y: 1, kind: 6, found: false },
];
const DISABLED_PIT: LiveTrap = { x: 2, y: 2, kind: 6, found: true, timeout: 3 };

function trapScene(traps: readonly LiveTrap[]): World {
  return worldWithTraps({
    map: [
      "##########",
      "#@..+....#",
      "#........#",
      "##########",
    ],
  }, traps);
}

function records(): Record<string, readonly JsonRecord[]> {
  const monsters: JsonRecord[] = [];
  monsters[10] = { name: "white jelly", "hit-points": 20 };
  monsters[12] = { name: "jackal", "hit-points": 8 };
  return {
    terrain: harnessTerrainRecords(),
    trap: TRAP_RECORDS,
    monster: Array.from({ length: 13 }, (_, i) => monsters[i] ?? { name: `race ${String(i)}` }),
    constants: [{ store: [{ label: "turns", value: 1000 }], player: [{ label: "max-sight", value: 20 }] }],
    player_timed: TIMED_RECORDS,
  };
}

describe("viewWorld under API 2", () => {
  it("keeps composed records across input waits and retries an unavailable table", async () => {
    const w = scene();
    let known = knownFrom(w);
    const api = fakeApi({ world: known }).api;
    const tables = records();
    let trapUnavailable = true;
    const readRecords = vi.fn((file: string) => file === "trap" && trapUnavailable ? refused() : ok(tables[file] ?? []));
    const readWorld = vi.fn(() => ok(known));
    const mod = { ...api, meta: { log: () => {} }, content: { ...api.content, records: readRecords }, view: { ...api.view, world: readWorld,
      character: () => ok({ key: "hero" }), options: () => ok({ birth: {} }), player: () => ok({ autoplayed: true }) } } as unknown as ModApi2;
    const bridge = createBridge(mod);
    const input = { token: known.token, phase: "play", prompt: null } as Api2InputState;
    bridge.setInput(input);
    const first = await bridge.readWorld();
    expect(readRecords).toHaveBeenCalledTimes(6);
    trapUnavailable = false;
    w.setPlayer({ hp: 7 });
    known = knownFrom(w);
    bridge.setInput({ ...input, token: { ...input.token, revision: input.token.revision + 1 } });
    const second = await bridge.readWorld();
    expect(second?.player().hp).toBe(7);
    expect(first?.player().hp).not.toBe(7);
    expect(readRecords.mock.calls.slice(6)).toEqual([["trap"]]);
    bridge.setInput({ ...input, token: { ...input.token, revision: input.token.revision + 2 } });
    await bridge.readWorld();
    expect(readWorld).toHaveBeenCalledTimes(3);
    expect(readRecords).toHaveBeenCalledTimes(7);
    bridge.setInput({ ...input, token: { epoch: input.token.epoch + 1, revision: 0 } });
    await bridge.readWorld();
    expect(readRecords).toHaveBeenCalledTimes(13);
  });

  it("indexes occupants and retains cells only within the current snapshot", async () => {
    const w = scene();
    const known = knownFrom(w);
    const first = (await viewWorld(fakeApi({ world: known, records: records() }).api))!;
    const monster = first.monsters()[0]!;
    const cell = first.cell(monster.grid.x, monster.grid.y);
    expect(cell?.monster).toBe(monster.id);
    expect(first.cell(monster.grid.x, monster.grid.y)).toBe(cell);
    const second = (await viewWorld(fakeApi({ world: { ...known, monsters: [] }, records: records() }).api))!;
    expect(second.cell(monster.grid.x, monster.grid.y)?.monster).toBe(0);
    expect(second.cell(monster.grid.x, monster.grid.y)).not.toBe(cell);
  });

  it("skips unchanged world construction and refreshes after an input revision", async () => {
    const known = knownFrom(scene());
    const api = fakeApi({ world: known, records: records() }).api;
    const read = vi.fn(() => ok(known));
    const mod = { ...api, meta: { log: () => {} }, view: { ...api.view, world: read,
      character: () => ok({ key: "hero" }), options: () => ok({ birth: {} }), player: () => ok({ autoplayed: true }) } } as unknown as ModApi2;
    const bridge = createBridge(mod);
    const input = { token: known.token, phase: "play", prompt: null } as Api2InputState;
    bridge.setInput(input);
    const first = await bridge.readWorld();
    expect(await bridge.readWorld()).toBe(first);
    expect(read).toHaveBeenCalledTimes(1);
    bridge.setInput({ ...input, token: { ...known.token, revision: known.token.revision + 1 } });
    expect(await bridge.readWorld()).not.toBe(first);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reads the last moment on its own, leaving the world and messages kept for decisions alone", async () => {
    const w = scene();
    let known = knownFrom(w);
    const fake = fakeApi({ world: known, records: records() });
    const { api } = fake;
    const events = { ...api.events, on: (name: string, listener: never) => name === "message" ? api.events.on(name, listener) : ok({ id: name }) };
    const mod = { ...api, events, meta: { log: () => {}, settings: () => ok({}) }, store: { prefs: { get: () => ok(null) }, character: { get: () => ok(null) } }, view: { ...api.view, world: () => ok(known),
      character: () => ok({ key: "hero" }), options: () => ok({ birth: {} }), player: () => ok({ autoplayed: true }) } } as unknown as ModApi2;
    const bridge = createBridge(mod);
    await bridge.prime();
    const kept = bridge.host.viewNow();
    w.advance(10);
    w.setPlayer({ hp: 7, depth: 4 });
    w.setMonsters([{ grid: { x: 3, y: 2 }, race: "jackal", asleep: false }]);
    known = knownFrom(w);
    fake.emit("You enter a maze of down staircases.");
    const final = (await bridge.host.readFinal!())!;
    expect([final.turn(), final.player().hp, final.player().depth, final.monsters().map((m) => [m.race, m.asleep])]).toEqual([11, 7, 4, [["jackal", false]]]);
    expect(bridge.host.viewNow()).toBe(kept);
    expect((await bridge.readWorld())?.messages()).toEqual(["You enter a maze of down staircases."]);
  });

  it("refreshes gold and inventory after a timeless trade under the same token", async () => {
    const w = scene();
    let known = knownFrom(w);
    const api = fakeApi({ world: known, records: records() }).api;
    const mod = { ...api, meta: { log: () => {} }, view: { ...api.view, world: () => ok(known),
      character: () => ok({ key: "hero" }), options: () => ok({ birth: {} }), player: () => ok({ autoplayed: true }) } } as unknown as ModApi2;
    const bridge = createBridge(mod);
    bridge.setInput({ token: known.token, phase: "store", prompt: null } as Api2InputState);
    const first = (await bridge.readWorld())!;
    w.setPlayer({ gold: 200 });
    w.setPack(["2 Rations of Food"]);
    known = knownFrom(w);
    bridge.host.recordCommandResult!("shop-buy", true, first.turn());
    const next = (await bridge.readWorld())!;
    expect(next.turn()).toBe(first.turn());
    expect(next.player().gold).toBe(200);
    expect(next.inventory().some((item) => item.name?.includes("Rations of Food") && item.number === 2)).toBe(true);
  });

  it("invalidates an unchanged input snapshot when a combat event arrives", async () => {
    const known = knownFrom(scene());
    const api = fakeApi({ world: known, records: records() }).api;
    const listeners = new Map<string, (payload: unknown) => void>();
    const mod = { ...api, meta: { log: () => {}, settings: () => ok({}) },
      store: { prefs: { get: () => ok(null) }, character: { get: () => ok(null) } },
      events: { on: (name: string, listener: (payload: unknown) => void) => { listeners.set(name, listener); return ok({ id: name }); }, off: () => ok(null) },
      view: { ...api.view, character: () => ok({ key: "hero" }), options: () => ok({ birth: {} }), player: () => ok({ autoplayed: true }) } } as unknown as ModApi2;
    const bridge = createBridge(mod);
    await bridge.prime();
    bridge.setInput({ token: known.token, phase: "play", prompt: null } as Api2InputState);
    const first = await bridge.readWorld();
    expect(await bridge.readWorld()).toBe(first);
    listeners.get("combat-outcome")!({ attacker: "unseen", target: "player", kind: "melee", hit: true, died: false, grid: { x: 1, y: 1 }, playerDamage: 1 });
    const changed = await bridge.readWorld();
    expect(changed).not.toBe(first);
    expect(changed?.characterKey?.()).toBe("hero");
    expect(changed?.combatEvents?.()).toMatchObject([{ playerDamage: 1 }]);
    expect(first?.combatEvents?.()).toEqual([]);
    const reads = mod.view as { world: () => Promise<{ ok: true; value: KnownWorldData }> };
    let finish: ((result: { ok: true; value: KnownWorldData }) => void) | undefined;
    reads.world = () => new Promise((resolve) => { finish = resolve; });
    bridge.setInput({ token: { ...known.token, revision: known.token.revision + 1 }, phase: "play", prompt: null } as Api2InputState);
    const pending = bridge.readWorld();
    await vi.waitFor(() => expect(finish).toBeDefined());
    listeners.get("heal")!({ who: "player", grid: { x: 1, y: 1 }, playerAmount: 1 });
    finish!({ ok: true, value: known });
    const interrupted = await pending;
    reads.world = () => ok(known);
    expect(await bridge.readWorld()).not.toBe(interrupted);
    await bridge.dispose();
  });

  it.runIf(process.env["SQUIRE_BENCHMARK"] === "1")("measures snapshot and idle read cost", async () => {
    const w = world({ map: Array.from({ length: 66 }, (_, y) => y === 32 ? "#@" + ".".repeat(194) + ",#" : "#".repeat(198)) });
    const known = knownFrom(w, []);
    const api = fakeApi({ world: known, records: records() }).api;
    const capture = createEncounterCapture();
    const timings: number[] = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      const view = (await viewWorld(api, { capture: (frame, prepared) => capture.frame(frame, "hero", prepared) }))!;
      for (let y = 0; y < 66; y++) for (let x = 0; x < 198; x++) view.cell(x, y);
      if (i >= 10) timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    console.log(JSON.stringify({ snapshotMedianMs: timings[7], min: timings[0], max: timings.at(-1) }));
    const mod = { ...api, meta: { log: () => {} }, view: { ...api.view,
      character: () => ok({ key: "hero" }), options: () => ok({ birth: {} }), player: () => ok({ autoplayed: true }) } } as unknown as ModApi2;
    const bridge = createBridge(mod);
    const tick = createTick(bridge, () => null);
    const input = { token: known.token, phase: "play", prompt: null } as Api2InputState;
    const idle: number[] = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      await tick(mod, input);
      if (i >= 10) idle.push(performance.now() - start);
    }
    idle.sort((a, b) => a - b);
    console.log(JSON.stringify({ idleTickMedianMs: idle[7], min: idle[0], max: idle.at(-1) }));
    const active: number[] = [];
    const activeMod = { ...mod, act: { submit: () => ok(null) } } as unknown as ModApi2;
    const activeBridge = createBridge(activeMod);
    let chosen: string | undefined;
    const activeTick = createTick(activeBridge, (view, act) => {
      const planner = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, now: () => 1234, rng: () => 0.5 });
      const choice = planner.rules!(view, "decision timing");
      if (!("plan" in choice)) throw new Error(choice.handBack);
      const command = choice.plan.step(view, act);
      chosen = command?.code;
      return command;
    });
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      await activeTick(activeMod, { ...input, token: { ...known.token, revision: i + 1 } });
      if (i >= 10) active.push(performance.now() - start);
      expect(chosen).toBe("walk");
    }
    active.sort((a, b) => a - b);
    console.log(JSON.stringify({ decisionTickMedianMs: active[7], min: active[0], max: active.at(-1) }));
    expect(idle[7]).toBeLessThan(5);
    expect(active[7]).toBeLessThan(20);
  });

  it("reuses player and monster objects within one immutable view", async () => {
    const api = fakeApi({ world: knownFrom(scene()), records: records() }).api;
    const first = await viewWorld(api);
    const second = await viewWorld(api);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.player()).toBe(first!.player());
    expect(first!.monsters()).toBe(first!.monsters());
    expect(second!.player()).not.toBe(first!.player());
    expect(second!.monsters()).not.toBe(first!.monsters());
  });

  it("gives the same player, gear, target, shops, spells, turn and map size as API 1", async () => {
    const w = scene();
    const one = viewWorld1(api1Host(w));
    const two = await viewWorld(fakeApi({ world: knownFrom(w), records: records() }).api);
    expect(one).not.toBeNull();
    expect(two).not.toBeNull();
    if (one === null || two === null) return;
    /* The API 2 player also carries every timed effect, recall and descent, at 0 here; the harness player leaves them out. */
    expect(two.player()).toMatchObject(one.player());
    expect(two.inventory()).toEqual(one.inventory());
    expect(two.equipment()).toEqual(one.equipment());
    expect(two.quiver?.()).toEqual(one.quiver?.());
    expect(two.target()).toEqual(one.target());
    expect(two.stores()).toEqual(one.stores());
    expect(two.spellbooks()).toEqual(one.spellbooks());
    expect(two.turn()).toBe(one.turn());
    expect(two.mapBounds()).toEqual(one.mapBounds());
    expect(two.floorItems(1, 1)).toEqual(one.floorItems(1, 1));
    expect(two.inputToken?.()).toEqual({ epoch: 1, revision: 7 });
  });

  it("gives the same answer for every square the character knows", async () => {
    const w = scene();
    const one = viewWorld1(api1Host(w));
    const two = await viewWorld(fakeApi({ world: knownFrom(w), records: records() }).api);
    if (one === null || two === null) throw new Error("no view");
    const { width, height } = one.mapBounds();
    let compared = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const a = one.cell(x, y);
        if (a === null || !a.known) continue;
        const b = two.cell(x, y);
        expect(b, `${String(x)},${String(y)}`).toMatchObject({ x, y, feat: a.feat, passable: a.passable, inView: a.inView, known: true, monster: a.monster, objectCount: a.objectCount, trap: a.trap });
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(30);
    expect(two.cell(-1, 0)).toBeNull();
    expect(two.cell(width, 0)).toBeNull();
  });

  it("reads a trap on the same squares as API 1 for every trap kind", async () => {
    const w = trapScene(KIND_TRAPS);
    const known = knownFrom(w, KIND_TRAPS);
    const one = viewWorld1(api1Host(w));
    const two = await viewWorld(fakeApi({ world: known, records: records() }).api);
    if (one === null || two === null) throw new Error("no view");
    /* Every kind the character can see reaches the API 2 adapter as a remembered trap. The door lock is invisible and the hidden pit not yet found, so the known world leaves both out. */
    const remembered = new Map(known.level?.cells.map((c) => [`${String(c.x)},${String(c.y)}`, c.remembered.traps.map((t) => t.index)]));
    for (const trap of KIND_TRAPS) expect(remembered.get(`${String(trap.x)},${String(trap.y)}`), kindName(trap.kind)).toEqual(trap.kind === 3 || (trap.kind === 6 && !trap.found) ? [] : [trap.kind]);
    for (const trap of KIND_TRAPS) {
      const label = `${kindName(trap.kind)} at ${String(trap.x)},${String(trap.y)}`;
      expect(two.cell(trap.x, trap.y)?.trap, label).toBe(one.cell(trap.x, trap.y)?.trap);
    }
    /* API 1 reports only a found trap that carries TRAP: the found trap door and pit. A glyph, a decoy, a door lock and a web do not count. */
    expect(KIND_TRAPS.filter((trap) => one.cell(trap.x, trap.y)?.trap === true).map((trap) => trap.x)).toEqual([6, 7]);
  });

  it("still reads a trap the character has disabled as a trap, which API 1 does not", async () => {
    /* A remembered trap carries no timeout, so the API 2 adapter cannot tell a disabled trap from a live one (docs/API2-MIGRATION.md, request 25). */
    const w = trapScene([DISABLED_PIT]);
    const one = viewWorld1(api1Host(w));
    const two = await viewWorld(fakeApi({ world: knownFrom(w, [DISABLED_PIT]), records: records() }).api);
    expect(one?.cell(DISABLED_PIT.x, DISABLED_PIT.y)?.trap).toBe(false);
    expect(two?.cell(DISABLED_PIT.x, DISABLED_PIT.y)?.trap).toBe(true);
  });

  it("reads no trap from a remembered entry whose kind lacks TRAP, the door lock included", async () => {
    /* Core leaves the invisible door lock out of the known world. If a remembered entry ever names one, it still reads as no trap. */
    const w = trapScene([]);
    const known = knownFrom(w, []);
    const cells = (known.level?.cells ?? []).map((c) => (c.y === 1 && c.x >= 2 && c.x <= 7 ? { ...c, remembered: { ...c.remembered, traps: [{ index: c.x - 1, name: kindName(c.x - 1), disabled: false }] } } : c));
    const two = await viewWorld(fakeApi({ world: { ...known, level: known.level === null ? null : { ...known.level, cells } }, records: records() }).api);
    for (let kind = 1; kind <= 6; kind++) {
      const found: LiveTrap = { x: kind + 1, y: 1, kind, found: true };
      expect(two?.cell(found.x, 1)?.trap, kindName(kind)).toBe(api1Trap([found], found));
    }
    expect([1, 2, 3, 4, 5, 6].map((kind) => two?.cell(kind + 1, 1)?.trap)).toEqual([false, false, false, false, true, true]);
  });

  it("shows nothing of a square the character has never seen", async () => {
    const w = scene();
    const one = viewWorld1(api1Host(w));
    const two = await viewWorld(fakeApi({ world: knownFrom(w), records: records() }).api);
    if (one === null || two === null) throw new Error("no view");
    /* The API 1 view reads the real map: the unseen floor at 4,3 shows as walkable. */
    expect(one.cell(4, 3)).toMatchObject({ known: false, passable: true, feat: FEAT.FLOOR });
    expect(two.cell(4, 3)).toMatchObject({ known: false, passable: false, feat: 0, trap: false, objectCount: 0 });
  });

  it("gives the same monsters, with hit points in the same health band and only the flags the lore has learned", async () => {
    const w = scene();
    const one = viewWorld1(api1Host(w));
    const two = await viewWorld(fakeApi({ world: knownFrom(w), records: records() }).api);
    if (one === null || two === null) throw new Error("no view");
    const a = one.monsters();
    const b = two.monsters();
    expect(b.map((m) => m.id)).toEqual(a.map((m) => m.id));
    for (const [i, m] of a.entries()) {
      const n = b[i];
      if (n === undefined) throw new Error("missing monster");
      expect(n).toMatchObject({ id: m.id, race: m.race, raceIndex: m.raceIndex, grid: m.grid, visible: m.visible, asleep: m.asleep, afraid: m.afraid, confused: m.confused, stunned: m.stunned, level: m.level, unique: m.unique });
      expect(n.maxHp).toBe(10 + 6 * m.level);
      expect(bandOf(n.hp, n.maxHp)).toBe(bandOf(m.hp, m.maxHp));
      expect(n.raceFlags).toEqual(m.raceFlags.filter((flag) => LEARNED.has(flag)));
    }
  });

  it("keeps the decision's message batch for every reader and drains it before the next snapshot", async () => {
    const w = scene();
    const fake = fakeApi({ world: knownFrom(w), records: records() });
    const feed = await watchMessages(fake.api);
    fake.emit("You hit the jackal.");
    fake.emit("The jackal dies.");
    const two = await viewWorld(fake.api, { messages: feed });
    expect(two?.messages()).toEqual(["You hit the jackal.", "The jackal dies."]);
    expect(two?.messages()).toEqual(["You hit the jackal.", "The jackal dies."]);
    expect((await viewWorld(fake.api, { messages: feed }))?.messages()).toEqual([]);
    await feed.stop();
    expect(fake.listening()).toBe(0);
    expect(await viewWorld(fake.api).then((v) => v?.messages())).toEqual([]);
  });

  it("keeps level identity and the public monster and spell inspections in the decision snapshot", async () => {
    const w = world({ map: ["########", "#.@....#", "########"], monsters: [{ grid: { x: 5, y: 1 }, race: "floating eye" }], spells: [{ name: "Magic Missile", sidx: 0, mana: 1 }] });
    const known = knownFrom(w);
    const fake = fakeApi({ world: known, records: records() });
    const monsterRecall = vi.fn(async () => ({ ok: true as const, value: { token: known.token, title: "floating eye", text: "It does not deign to chase intruders. It can gaze to paralyze." } }));
    const spell = vi.fn(async () => ({ ok: true as const, value: { token: known.token, name: "Magic Missile", description: "Inflicts an average of 7.5 damage.", level: 1, mana: 1, failChance: 5, canCastNow: true } }));
    Object.assign(fake.api.view, { inspect: { monsterRecall, spell } });
    const view = await viewWorld(fake.api);
    expect(view?.knownLevel?.()?.levelId).toBe(known.level?.levelId);
    expect(view?.monsterRecall?.(10)?.text).toContain("does not deign to chase intruders");
    expect(view?.spellInfo?.(0)).toMatchObject({ mana: 1, failChance: 5, canCastNow: true });
    view?.monsterRecall?.(10);
    view?.spellInfo?.(0);
    expect(monsterRecall).toHaveBeenCalledTimes(1);
    expect(spell).toHaveBeenCalledTimes(1);
  });

  it("preserves learned blows, uncertain HP, frequencies and temporary monster statuses", async () => {
    const w = scene();
    const original = knownFrom(w);
    const monster = { ...original.monsters![0]!, health: "wounded" as const, averageHp: null, status: ["hasted", "held"] as const,
      blows: [{ method: "HIT", effect: "HURT", damage: { base: 1, dice: 2, sides: 4, mBonus: 0 } }],
      spellFrequency: { percent: 20, exact: false }, innateFrequency: { percent: 10, exact: true } };
    const api = fakeApi({ world: { ...original, monsters: [monster] }, records: records() }).api;
    const view = await viewWorld(api);
    expect(view!.monsters()[0]).toMatchObject({ speed: monster.raceSpeed + 10, maxHp: 10 + 6 * monster.raceLevel, knownCombat: {
      averageHp: null, health: "wounded", blows: monster.blows, spellFrequency: monster.spellFrequency, innateFrequency: monster.innateFrequency, status: ["hasted", "held"] } });
  });

  it("keeps an urchin's learned null-damage touch harmless with unknown HP", async () => {
    const w = world({ map: ["#####", "#.@.#", "#####"], player: { depth: 0, level: 1, hp: 10, maxHp: 10 }, monsters: [{ grid: { x: 3, y: 1 }, level: 0 }] });
    const original = knownFrom(w);
    const monster = { ...original.monsters![0]!, race: "filthy street urchin", averageHp: null,
      blows: [{ method: "BEG", effect: "NONE", damage: null }, { method: "TOUCH", effect: "EAT_GOLD", damage: null }] };
    const view = (await viewWorld(fakeApi({ world: { ...original, monsters: [monster] }, records: records() }).api))!;
    expect(view.monsters()[0]!.knownCombat?.averageHp).toBeNull();
    expect(forecastExposure(view, view.player().grid, 1, w.terrain).upper).toBe(0);
  });

  it("prefetches bounded item, baseline and projection reads for synchronous combat readers", async () => {
    const w = world({ map: ["########", "#.@....#", "########"], pack: ["5 Flasks of Oil"], monsters: [{ grid: { x: 5, y: 1 }, hp: 20, maxHp: 20 }] });
    const known = knownFrom(w);
    const api = fakeApi({ world: known, records: records() }).api;
    const item = vi.fn(async () => ok({ token: known.token, title: "oil", text: "Inflicts an average of 12 damage." }));
    const loadout = { player: known.player, inventory: known.inventory, equipment: known.equipment, stats: { resistElements: ["FIRE"], resists: [1] } };
    const baseline = { before: loadout, after: loadout, delta: {}, placements: [], unresolved: [] };
    const simulateLoadout = vi.fn(async () => ok(baseline));
    const projectionPath = vi.fn(async () => ok({ token: known.token, grids: [{ x: 3, y: 1 }, { x: 4, y: 1 }] }));
    Object.assign(api.view, { inspect: { item, simulateLoadout, projectionPath, monsterRecall: async () => ok(null), spell: async () => ok(null) } });
    let prepared: import("./host-adapter-api2.js").PreparedReads | undefined;
    const view = (await viewWorld(api, { capture: (_world, reads) => { prepared = reads; } }))!;
    expect(prepared?.items[0]?.[1]?.text).toContain("12 damage");
    expect(view.inspectItem?.(1)?.text).toContain("12 damage");
    expect(view.simulateLoadout?.({})?.before.stats.resists).toEqual([1]);
    expect(view.simulateLoadout?.({})?.before.player.status.blind).toBe(0);
    expect(view.simulateLoadout?.({ remove: [1] })).toBeNull();
    expect(clearShot(view, view.monsters()[0]!)).toBe(false);
    expect(attackOutcome(view, view.monsters()[0]!, "throw_oil", { handle: 1, name: "oil", power: 1 }).damage).toBe(12);
    view.inspectItem?.(1);
    expect(item).toHaveBeenCalledTimes(1);
    expect(simulateLoadout).toHaveBeenCalledTimes(1);
    expect(projectionPath).toHaveBeenCalledTimes(1);
  });

  it("rejects an intervening creature on a prefetched missile path", async () => {
    const w = world({ map: ["########", "#.@....#", "########"], monsters: [{ grid: { x: 5, y: 1 } }, { grid: { x: 4, y: 1 } }] });
    const known = knownFrom(w);
    const api = fakeApi({ world: known, records: records() }).api;
    Object.assign(api.view, { inspect: { monsterRecall: async () => ok(null), spell: async () => ok(null),
      projectionPath: async (to: { x: number; y: number }) => ok({ token: known.token, grids: [{ x: 3, y: 1 }, { x: 4, y: 1 }, ...(to.x === 5 ? [{ x: 5, y: 1 }] : [])] }) } });
    const view = (await viewWorld(api))!;
    expect(clearShot(view, view.monsters()[0]!)).toBe(false);
    expect(clearShot(view, view.monsters()[1]!)).toBe(true);
  });

  it("replays a captured public adapter fixture with a fixed clock and answer", async () => {
    const w = scene();
    const frames: KnownWorldData[] = [];
    await viewWorld(fakeApi({ world: knownFrom(w), records: records() }).api, { capture: (frame) => frames.push(structuredClone(frame)) });
    const decide = async () => {
      const view = (await viewWorld(fakeApi({ world: frames[0]!, records: records() }).api))!;
      const planner = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {}, reflex: false, rng: () => 0.5, now: () => 100 });
      const q = planner.ask(view);
      if ("handBack" in q) throw new Error(q.handBack);
      const goal = q.context.offers[0]!.goal;
      const choice = planner.choose({ goal: { type: "choice", choice: goal, confidence: 1, probabilities: { [goal]: 1 } } }, q.context, view);
      if (!("plan" in choice)) throw new Error(choice.handBack);
      return { offers: q.context.offers, command: choice.plan.step(view, w.act) };
    };
    expect(await decide()).toEqual(await decide());
  });

  it("reads the store day from the constants records", async () => {
    const w = scene();
    const stock = await viewWorld(fakeApi({ world: knownFrom(w), records: records() }).api);
    expect(stock?.constants().storeTurns).toBe(1000);
    const changed = await viewWorld(fakeApi({ world: knownFrom(w), records: { ...records(), constants: [{ store: [{ label: "turns", value: 500 }] }] } }).api);
    expect(changed?.constants().storeTurns).toBe(500);
    const none = await viewWorld(fakeApi({ world: knownFrom(w), records: { terrain: harnessTerrainRecords() } }).api);
    expect(none?.constants().storeTurns).toBe(1000);
  });

  it("answers every cut, stun and hunger check the decision code makes as API 1 does", async () => {
    /* goals.ts checks a cut against 25 and 50, the danger marks against 100 and 200, and pack.ts the food store against HUNGRY_BELOW. Each is a grade boundary, so the floor of the named grade answers the same way. */
    for (const cut of [0, 5, 11, 25, 26, 40, 50, 51, 99, 100, 101, 150, 200, 201, 999, 1001, 5000]) {
      const w = world({ map: ["#####", "#@..#", "#####"], player: { status: { cut, stun: cut } } });
      const one = viewWorld1(api1Host(w))?.player().status;
      const two = (await viewWorld(fakeApi({ world: knownFrom(w, []), records: records() }).api))?.player().status;
      if (one === undefined || two === undefined) throw new Error("no view");
      for (const line of [0, 25, 50, 100, 200]) expect(two.cut > line, `cut ${String(cut)} over ${String(line)}`).toBe(one.cut > line);
      for (const line of [0, 50, 150]) expect(two.stun > line, `stun ${String(cut)} over ${String(line)}`).toBe(one.stun > line);
      expect(gradeName("cut", two.cut)).toBe(gradeName("cut", one.cut));
    }
    for (const food of [99, 1499, 1500, 1501, 5000]) {
      const w = world({ map: ["#####", "#@..#", "#####"], player: { status: { food } } });
      const one = viewWorld1(api1Host(w))?.player().status.food ?? -1;
      const two = (await viewWorld(fakeApi({ world: knownFrom(w, []), records: records() }).api))?.player().status.food ?? -1;
      expect(two < HUNGRY_BELOW, `food ${String(food)}`).toBe(one < HUNGRY_BELOW);
    }
  });

  it("reads Word of Recall as under way exactly when API 1 does", async () => {
    for (const recall of [0, 1, 15, 35]) {
      const w = world({ map: ["#####", "#@..#", "#####"], player: { recall } });
      const one = viewWorld1(api1Host(w))?.player();
      const two = (await viewWorld(fakeApi({ world: knownFrom(w, []), records: records() }).api))?.player();
      expect((two?.recall ?? 0) > 0).toBe((one?.recall ?? 0) > 0);
    }
  });

  it("eats at API 2 food 5 with the Hungry grade before fainting", async () => {
    const w = world({ map: ["#######", "#@...>#", "#######"], player: { depth: 0, hp: 13, maxHp: 13, status: { food: 500 } }, pack: ["2 Rations of Food"] });
    const known = knownFrom(w, []);
    if (known.player === null) throw new Error("expected a player");
    const adapted = await viewWorld(fakeApi({ world: { ...known, player: { ...known.player, status: { ...known.player.status, food: 5, foodGrade: "Hungry" } } }, records: records() }).api);
    if (adapted === null) throw new Error("expected a view");
    expect(adapted.player().status.food).toBe(500);
    const p = createGoalPlanner({ cfg: defaultCfg(), terrain: w.terrain, log: () => {} });
    const choice = p.rules!(adapted, "food replay");
    if (!("plan" in choice)) throw new Error(choice.handBack);
    expect(choice.plan.step(adapted, w.act)?.code).toBe("eat");
  });

  it("reads only known kinds from the public object knowledge list", async () => {
    const w = world({ map: ["@"] });
    const two = await viewWorld(fakeApi({ world: knownFrom(w, []), records: records(), knowledge: { ok: true, value: {
      categories: [], recall: null, lists: { objects: { title: "Objects", groups: [{ name: "Potions", entries: [
        { id: "4", name: "Cure Light Wounds", color: "white", known: true },
        { id: "7", name: "Smoky Potion", color: "white", known: false },
      ] }] } },
    } } }).api);
    expect(two?.knownItemKinds?.()).toEqual([{ key: "knowledge:4", name: "Cure Light Wounds", group: "Potions" }]);
    const unavailable = await viewWorld(fakeApi({ world: knownFrom(w, []), records: records() }).api);
    expect(unavailable?.knownItemKinds?.()).toEqual([]);
  });

  it("reads displayed torch fuel when an older snapshot omits the fuel field", async () => {
    const w = world({ map: ["#####", "#@..#", "#####"], worn: ["a Wooden Torch (2500 turns)"] });
    const one = viewWorld1(api1Host(w));
    const two = await viewWorld(fakeApi({ world: knownFrom(w, []), records: records() }).api);
    const light = (v: typeof one) => v?.equipment().find((item) => item?.tval === TV.LIGHT);
    expect(light(one)?.timeout).toBe(2500);
    expect(light(two)?.timeout).toBe(2500);
  });

  it.each([0, 1200])("uses the public fuel field %i ahead of a light's displayed name", async (fuel) => {
    const w = world({ map: ["#####", "#@..#", "#####"], worn: ["a Wooden Torch (2500 turns)"] });
    const known = knownFrom(w, []);
    const snapshot = { ...known, equipment: known.equipment?.map((item) => item === null ? null : { ...item, fuel }) ?? null };
    const two = await viewWorld(fakeApi({ world: snapshot, records: records() }).api);
    expect(two?.equipment().find((item) => item?.tval === TV.LIGHT)?.timeout).toBe(fuel);
  });

  it("is null when the known world or the player cannot be read, as API 1 is without a game", async () => {
    expect(viewWorld1({})).toBeNull();
    expect(await viewWorld(fakeApi({ world: null }).api)).toBeNull();
    const w = scene();
    expect(await viewWorld(fakeApi({ world: { ...knownFrom(w), player: null } }).api)).toBeNull();
  });
});

describe("viewInput under API 2", () => {
  it("gives the same input wait as API 1", async () => {
    const input = { token: { epoch: 2, revision: 9 }, driver: { kind: "controller", owner: "squire" }, phase: "play", messagePending: false, prompt: null } as unknown as Api2InputState;
    const snapshot = { ...input, core: {} } as unknown as InputSnapshot;
    const one = viewInput1({ snapshot: () => snapshot });
    const two = await viewInput(fakeApi({ input }).api);
    expect(two).toEqual({ token: one?.token, driver: one?.driver, phase: one?.phase, messagePending: one?.messagePending, prompt: one?.prompt });
    expect(viewInput1({ snapshot: () => null })).toBeNull();
    expect(await viewInput(fakeApi({ input: null }).api)).toBeNull();
  });
});

describe("contentTerrain under API 2", () => {
  it("classifies every feature the same way API 1 does", async () => {
    const one = contentTerrain1({ composedRecords: { terrain: GAME_TERRAIN } as unknown as NonNullable<HostReads["composedRecords"]> });
    const two = await contentTerrain(fakeApi({ records: { terrain: GAME_TERRAIN as unknown as JsonRecord[] } }).api);
    expect(two.size).toBe(one.size);
    for (let feat = 0; feat < GAME_TERRAIN.length; feat++) {
      const answers = (t: typeof one): unknown[] => [t.isDownStair(feat), t.isUpStair(feat), t.isClosedDoor(feat), t.isOpenDoor?.(feat), t.isShopEntrance(feat), t.shopName(feat), t.isHarmful(feat), t.isDiggable?.(feat)];
      expect(answers(two), GAME_TERRAIN[feat]?.code).toEqual(answers(one));
    }
    expect(two.isDownStair(6)).toBe(true);
  });

  it("classifies nothing without the terrain records", async () => {
    expect((await contentTerrain(fakeApi({}).api)).size).toBe(0);
  });
});

describe("ammunition in a mixed pile under API 2", () => {
  const pile = (names: readonly string[]): World => suppliedWorld({
    map: ["#####", "#.@.#", "#####"], player: { cls: "Ranger", depth: 3, maxDepth: 3, level: 6, maxLevel: 6, hp: 40, maxHp: 40, gold: 0 }, quiver: ["2 Arrows"], worn: ["a Short Bow (x2) (+0,+0)", "a Dagger (1d4) (+0,+0)"],
    floor: names.map((name) => ({ x: 2, y: 1, name })),
  });
  const read = async (w: World) => (await viewWorld(fakeApi({ world: knownFrom(w, []), records: records() }).api))!;

  it("finds the arrows by their place in the pile, as API 1 does", async () => {
    const w = pile(["a Cloak [1,+0]", "5 Iron Shots (1d4)", "12 Arrows (1d4)"]);
    expect(floorAmmunitionIndex(w.view, defaultPersona())).toBe(2);
    expect(floorAmmunitionIndex(await read(w), defaultPersona())).toBe(2);
  });

  it("asks the game for those arrows and leaves the rest of the pile", async () => {
    const w = pile(["a Cloak [1,+0]", "12 Arrows (1d4)"]);
    const view = await read(w);
    for (const policy of ["legacy", "open"] as const) {
      const planner = createGoalPlanner({ policy, seed: () => "a", cfg: defaultCfg(), terrain: w.terrain, persona: defaultPersona(), log: () => {}, now: () => 0, rng: () => 0.5, chaos: false });
      const question = planner.ask(view);
      const context = question.context!;
      expect(context.offers.map((offer) => offer.goal), policy).toContain("pick_up");
      const probabilities = { pick_up: 1 };
      const picked = "plan" in question ? { plan: question.plan } : planner.choose({ goal: { type: "choice", choice: "pick_up", confidence: 1, probabilities } }, context, view);
      expect("plan" in picked ? picked.plan.step(view, w.act) : null, policy).toEqual({ code: "pickup", args: { floor: 1 } });
    }
  });

  it("names nothing when no ammunition fits the launcher", async () => {
    expect(floorAmmunitionIndex(await read(pile(["a Cloak [1,+0]", "5 Iron Shots (1d4)"])), defaultPersona())).toBeNull();
  });
});

/* The API 2 adapter is held to the API 2 boundary: it imports nothing from the game at run time and never names the members API 2 takes away. */
describe("the API 2 adapter's own boundary", () => {
  it("imports only types from the game and the SDK", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(new URL("./host-adapter-api2.ts", import.meta.url), "utf8");
    const imports = text.split("\n").filter((line) => line.startsWith("import "));
    for (const line of imports.filter((l) => l.includes("@rpgm-tools/"))) expect(line.startsWith("import type ")).toBe(true);
    expect(text).not.toMatch(/\.\s*(?:core|state|registries|truth|snapshot)\b/);
  });
});
