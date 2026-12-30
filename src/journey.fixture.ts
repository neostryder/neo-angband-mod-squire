/**
 * The mod host over the real engine, without a screen: Squire's own bridge, tick and runtime play a character born in town, and the game decides everything that happens to it.
 *
 * Nothing here touches the character. Hit points, gold and items change only through commands the engine carried out, and the same game goes on across every level change. Squire sees the game's known world, as it does in play, and never the engine's state.
 *
 * No request leaves the process. A run plays by Squire's own rules, or a recording answers for a server, and the result says which.
 */

import { ContentIdResolver, GameEvents, LOOP_STATUS, ODESC, bumpInputRevision, buildKnownWorld, createAgentActions, createAgentView, describeObject, gearGet, inputToken, knownLoadoutSimulation, knownMonsterMidx, runGameLoop, simulateLoadout, startGame, targetAble, tokenIsCurrent, type AgentCommand, type AgentViewDeps, type GameObject, type RunReport, type StartedGame } from "@rpgm-tools/neo-angband-core";
import { loadPackRecords } from "@rpgm-tools/neo-angband-content/pack";
import type { Api2Intent, ModApi2 } from "@rpgm-tools/neo-angband-mod-sdk";
import { createTick } from "./api2/controller.js";
import { createBridge } from "./api2/host.js";
import type { DecisionRecord } from "./brain/brain.js";
import type { GoalDigest } from "./brain/goals.js";
import type { SystemOneRequest } from "./brain/systemone.js";
import { readConfig, writeConfig, type SquireConfig } from "./config.js";
import { recordedReply, type RecordedAnswer } from "./decision/replay.js";
import type { Postmortem } from "./decision/postmortem.js";
import { stream } from "./decision/select.js";
import { gamePack } from "./engine.fixture.js";
import { contentTerrain } from "./host-adapter-api2.js";
import type { AgentView } from "./host-adapter.js";
import { memoryStore, type KvStore } from "./memory/kv.js";
import type { Persona } from "./persona/persona.js";
import { createRuntime, type Runtime } from "./runtime.js";
import { defaultCfg } from "./settings.js";

const STORE_CODES: ReadonlySet<string> = new Set(["shop-buy", "shop-sell", "shop-exit"]);
/** Commands that can bring the character onto a shop's square and open its screen. */
const ENTERING: ReadonlySet<string> = new Set(["walk", "hold", "pathfind", "run"]);
/** What one command takes at the keyboard, for the parts of Squire that read a clock. */
const COMMAND_MS = 100;

export interface JourneyOptions {
  readonly seed: number;
  readonly race: string;
  readonly cls: string;
  readonly persona: Persona;
  /** A recorded answer to every question. Left out, no server is set up and Squire plays by its own rules. */
  readonly recorded?: RecordedAnswer;
  /** Stop on arriving at this dungeon level. */
  readonly goal: number;
  /** Stop after this many commands. */
  readonly commands: number;
  readonly store?: KvStore;
  /** Every decision, with the world it was made from. */
  readonly onDecision?: (record: DecisionRecord<GoalDigest>, view: AgentView) => void;
}

/** What the character carried at one moment, read from the engine. */
export interface Holdings {
  readonly depth: number;
  readonly turn: number;
  readonly level: number;
  readonly exp: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly gold: number;
  readonly items: readonly string[];
}

export interface JourneyResult {
  readonly seed: number;
  readonly character: string;
  readonly persona: string;
  /** Who answered: Squire's own rules, or a recording standing in for a model. */
  readonly answers: "rules" | "recording";
  readonly end: "arrived" | "died" | "out of commands" | "stopped";
  readonly reason: string;
  readonly commands: number;
  readonly turns: number;
  readonly deepest: number;
  readonly start: Holdings;
  readonly finish: Holdings;
  /** Each level change, with the character just before and just after it. */
  readonly arrivals: readonly { readonly command: number; readonly by: string; readonly before: Holdings; readonly after: Holdings }[];
  /** What the shopkeepers said was bought and sold. */
  readonly trades: readonly { readonly turn: number; readonly text: string }[];
  readonly spent: number;
  readonly codes: Readonly<Record<string, number>>;
  readonly refused: Readonly<Record<string, number>>;
  readonly picks: Readonly<Record<string, number>>;
  readonly requests: number;
  readonly messages: readonly string[];
  readonly postmortem: Postmortem | null;
  readonly log: readonly string[];
}

function holdings(game: StartedGame): Holdings {
  const { state } = game;
  const player = state.actor.player;
  const handles = [...new Set([...state.gear.pack, ...player.equipment.filter((handle) => handle > 0)])];
  return {
    depth: state.chunk.depth, turn: state.turn, level: player.lev, exp: player.exp, hp: player.chp, maxHp: player.mhp, gold: player.au,
    items: handles.flatMap((handle) => { const obj = gearGet(state.gear, handle); return obj ? [describeObject(state, obj, ODESC.PREFIX | ODESC.FULL)] : []; }).sort(),
  };
}

function viewDeps(game: StartedGame): AgentViewDeps {
  const { state } = game;
  const { registries } = game.booted;
  return {
    knowledgeSafe: true,
    resolver: new ContentIdResolver({ objects: registries.objects, monsters: registries.monsters, playerRaces: game.players.races, playerClasses: game.players.classes }),
    reg: registries.objects,
    describe: (obj: GameObject) => describeObject(state, obj, ODESC.PREFIX | ODESC.FULL),
    describeStore: (obj: GameObject) => describeObject(state, obj, ODESC.PREFIX | ODESC.FULL | ODESC.STORE),
    ignored: (obj: GameObject) => state.isIgnored?.(obj) ?? false,
    inspect: {
      objectInfo: { projections: registries.projections ?? [], constants: registries.constants },
      races: registries.monsters.races,
      projections: registries.projections ?? [],
      loreDeps: () => ({ playerLevel: state.actor.player.lev, playerMaxDepth: state.actor.player.maxDepth, playerSpeed: state.actor.speed, effectiveSpeed: false, purpleUniques: false, spells: registries.monsters.spells, breathProjection: (subtype: number) => registries.projections?.[subtype] }) as never,
    },
  };
}

let playing = false;

/** Play one character from birth in town until it arrives, dies or runs out of commands. One at a time: a run owns the process's random source while it lasts. */
export async function playJourney(options: JourneyOptions): Promise<JourneyResult> {
  if (playing) throw new Error("Another journey is still being played.");
  playing = true;
  /* Parts of Squire draw from Math.random when nothing else is given to them, as they do in play. Drawn from the run's seed, the same seed is the same whole game. */
  const random = Math.random;
  Math.random = stream(`journey ${String(options.seed)}`, 0, 0);
  try {
    return await play(options);
  } finally {
    Math.random = random;
    playing = false;
  }
}

async function play(options: JourneyOptions): Promise<JourneyResult> {
  const game = startGame(gamePack(), { seed: options.seed, depth: 0, raceName: options.race, className: options.cls });
  const { state } = game;
  const bus = new GameEvents();
  state.events = bus;
  const messages: string[] = [];
  const trades: { turn: number; text: string }[] = [];
  state.msg = (text) => {
    messages.push(text);
    if (messages.length > 60) messages.shift();
    if (/^You (bought|sold) /.test(text)) trades.push({ turn: state.turn, text });
    bus.emit("message", { msg: text, type: 0 } as never);
  };
  let pending: AgentCommand | null = null;
  state.nextCommand = () => { const command = pending; pending = null; return command; };
  game.resolveInitialStoreDiscounts();
  game.announceArrival();

  const deps = viewDeps(game);
  const known = createAgentView(state, undefined, deps);
  const actions = createAgentActions(state);
  const log: string[] = [];
  const say = (line: string): void => { log.push(line); if (log.length > 4000) log.splice(0, 1000); };
  const ok = <T,>(value: T) => Promise.resolve({ ok: true as const, value });
  const refuse = (message: string) => Promise.resolve({ ok: false as const, reason: "refused" as const, code: "rejected", message });
  const plain = <T,>(value: T): T => structuredClone(value);

  let commands = 0;
  let requests = 0;
  let shopOpen = false;
  let stopped: string | null = null;
  let last: AgentCommand | null = null;
  const codes: Record<string, number> = {};
  const refused: Record<string, number> = {};
  const picks: Record<string, number> = {};
  const arrivals: { command: number; by: string; before: Holdings; after: Holdings }[] = [];
  let report: ((event: { report: RunReport }) => void) | null = null;
  let prefs: unknown = writeConfig({ ...readConfig(undefined), backend: options.recorded === undefined ? "none" : "jev", personas: [options.persona], activePersona: 0, knightsLessons: { enabled: false, ghost: false } } satisfies SquireConfig);
  let saved: unknown = null;
  const input = () => ({ token: inputToken(state), driver: { kind: "controller" }, phase: state.isDead ? "dead" : shopOpen ? "store" : "play", messagePending: false, prompt: null, resting: false });

  /** What the game's intent gate checks before it takes a command. */
  function submit(token: { epoch: number; revision: number }, intent: Api2Intent) {
    if (!tokenIsCurrent(state, token as never)) return refuse("stale input token");
    if (intent.kind === "target") {
      if ("midx" in intent) {
        const midx = knownMonsterMidx(state, intent.midx) ?? 0;
        if (midx <= 0 || !targetAble(state, state.monsters[midx] ?? null)) return refuse("malformed target");
        actions.setTargetMonster(midx);
      } else actions.setTargetLocation(intent.x, intent.y);
      return ok(null);
    }
    if (intent.kind !== "command") return refuse("malformed intent");
    const command = plain(intent.command) as AgentCommand;
    if (shopOpen !== STORE_CODES.has(command.code)) return refuse(shopOpen ? "input is not in play phase" : "store is not open");
    if (!game.registry.has(command.code)) return refuse("unknown command code");
    pending = command;
    last = command;
    return ok(null);
  }

  const net = options.recorded === undefined ? undefined : {
    credential: () => "",
    async request(request: { readonly body?: string }) {
      requests += 1;
      const body = recordedReply(JSON.parse(request.body ?? "{}") as SystemOneRequest, options.recorded!);
      return { ok: true, value: { status: 200, headers: {}, body } };
    },
    credentials: { status: () => ok({ present: true, storage: "os" }), set: () => refuse("no keys here"), fromEnvironment: () => refuse("no keys here"), remove: () => ok(null) },
  };

  const listeners = new Map<number, () => void>();
  const events = {
    on(name: string, listener: (event: unknown) => void) {
      const id = listeners.size + 1;
      if (name === "run-end") report = listener as never;
      else if (name === "message" || name === "combat-outcome") {
        const heard = (_type: string, raw: Record<string, unknown>): void => {
          if (name === "message") { listener({ text: raw["msg"], type: raw["type"] }); return; }
          const target = raw["perceivedTarget"];
          const attacker = raw["perceivedAttacker"] ?? null;
          /* The player hears of what happens to the player, and of what it sees happen to a creature. */
          if (attacker !== "player" && target !== "player" && raw["seen"] !== true || target !== "player" && (target === "unseen" || raw["seen"] !== true)) return;
          const who = (actor: unknown): unknown => actor !== null && typeof actor === "object" ? { monster: (actor as { monster: unknown }).monster } : actor;
          listener(plain({ attacker: who(attacker), target: who(target), kind: raw["kind"], hit: raw["hit"], died: raw["died"], grid: raw["grid"], ...(target === "player" ? { playerDamage: raw["damage"] } : {}) }));
        };
        bus.on(name as never, heard as never);
        listeners.set(id, () => { bus.off(name as never, heard as never); });
      }
      return ok({ id });
    },
    off: (subscription: { id: number }) => { listeners.get(subscription.id)?.(); return ok(null); },
  };

  const mod = {
    meta: { id: "squire", log: say, flags: {}, settings: () => ok({}), controllerArmed: true, granted: () => true },
    store: { prefs: { get: () => ok(prefs), set: (value: unknown) => { prefs = plain(value); return ok(null); } }, character: { get: () => ok(saved), set: (value: unknown) => { saved = plain(value); return ok(null); } } },
    events,
    content: { records: (file: string) => ok(loadPackRecords(file)) },
    view: {
      world: () => ok(buildKnownWorld(state, deps)),
      input: () => ok(input()),
      player: () => ok({ autoplayed: true }),
      character: () => ok({ key: `replay${String(options.seed)}`, sheet: null, history: [], report: null }),
      options: () => ok({ birth: {} }),
      inspect: {
        item: (ref: never) => ok(plain(known.inspectItem!(ref))),
        monsterRecall: (race: number) => ok(plain(known.monsterRecall!(race))),
        spell: (spell: number) => ok(plain(known.spellInfo!(spell))),
        projectionPath: (to: never) => ok(plain(known.projectionPath!(to))),
        blastArea: (to: never, radius: number, arc?: number) => ok(plain(known.blastArea!(to, radius, arc))),
        simulateLoadout: (change: never) => {
          const simulation = simulateLoadout(state, plain(change), { viewDeps: deps, includeSpells: true });
          return simulation ? ok(plain(knownLoadoutSimulation(state, simulation, null))) : refuse("no loadout");
        },
      },
    },
    act: { submit, answer: () => refuse("no prompt is open"), controller: { setStatus: () => ok(null), markNondeterministic: () => ok(null), release: (reason: string) => { stopped = reason; return ok(null); } } },
    ...(net === undefined ? {} : { net }),
  } as unknown as ModApi2;

  /** Let the engine run until it wants the next command. */
  function advance(): "input" | "dead" {
    for (;;) {
      const status = runGameLoop(state, game.registry);
      if (status === LOOP_STATUS.DEAD || state.isDead) return "dead";
      if (status !== LOOP_STATUS.LEVEL_CHANGE) return "input";
      const before = holdings(game);
      game.changeLevel(state.targetDepth ?? 0);
      state.generateLevel = false;
      arrivals.push({ command: commands, by: last?.code ?? "", before, after: holdings(game) });
    }
  }

  const start = holdings(game);
  const bridge = createBridge(mod);
  await bridge.prime();
  const rt: Runtime = createRuntime(bridge.host, { store: options.store ?? memoryStore(), now: () => 1_700_000_000_000 + commands * COMMAND_MS });
  const terrain = await contentTerrain(mod);
  rt.onDecision((record) => {
    const goal = record.context?.decision?.goal ?? record.context?.trace?.pick ?? "recover";
    picks[goal] = (picks[goal] ?? 0) + 1;
    const view = bridge.host.viewNow();
    if (view !== null) options.onDecision?.(record, view);
  });
  bridge.host.onCommandResult?.((code, accepted) => { if (!accepted) refused[code] = (refused[code] ?? 0) + 1; });
  const tick = createTick(bridge, rt.controllerFor({ ...defaultCfg(), ...(options.recorded === undefined ? { useModel: false, errandCampaign: true } : {}) }, terrain, () => () => null));

  let status = advance();
  let idle = 0;
  let deepest = 0;
  while (status === "input" && stopped === null && commands < options.commands && deepest < options.goal) {
    await tick(mod, input() as never);
    if (pending === null) {
      idle += 1;
      if (idle > 200) { stopped = "Squire sent no command in 200 tries."; break; }
      await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      continue;
    }
    idle = 0;
    commands += 1;
    const { code } = pending as AgentCommand;
    codes[code] = (codes[code] ?? 0) + 1;
    status = advance();
    /* A trade and leaving a shop take no game turn, so the engine's own count of what changed can miss them. */
    if (STORE_CODES.has(code)) bumpInputRevision(state);
    shopOpen = code === "shop-exit" ? false : shopOpen || ENTERING.has(code) && state.chunk.isShop(state.actor.grid);
    deepest = Math.max(deepest, state.chunk.depth);
  }
  const end = status === "dead" ? "died" : deepest >= options.goal ? "arrived" : stopped !== null ? "stopped" : "out of commands";
  const player = state.actor.player;
  const reason = end === "died" ? player.diedFrom : end === "arrived" ? `Dungeon level ${String(options.goal)}.` : stopped ?? `${String(options.commands)} commands.`;
  const finish = holdings(game);
  if (end === "died") {
    await bridge.readWorld();
    report!({ report: { outcome: "death", cause: reason, key: `replay${String(options.seed)}`, name: options.persona.name, race: options.race, cls: options.cls, level: player.lev, maxLevel: player.maxLev, maxDepth: player.maxDepth, depth: state.chunk.depth, gold: player.au, turn: state.turn, score: 0, scored: false, endedAt: 1, history: [], messages: [], belongings: [], sheet: null, birth: { name: options.persona.name, race: options.race, cls: options.cls, stats: [] } } as unknown as RunReport });
  } else await rt.close("quit", reason);
  const [postmortem] = await rt.postmortems();
  await bridge.dispose();
  return {
    seed: options.seed, character: `${options.race} ${options.cls}`, persona: options.persona.name, answers: options.recorded === undefined ? "rules" : "recording", end, reason, commands, turns: finish.turn - start.turn, deepest, start, finish, arrivals, trades,
    spent: trades.reduce((sum, trade) => sum + Number(/^You bought .* for (\d+) gold/.exec(trade.text)?.[1] ?? 0), 0), codes, refused, picks, requests, messages, postmortem: postmortem ?? null, log,
  };
}
