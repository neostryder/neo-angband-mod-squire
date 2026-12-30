/**
 * One Squire per page: the settings, the character's own data, the decision
 * log, the token tally and telemetry, shared by the controller, the panel and
 * Knight's Lessons.
 *
 * The host calls `register` and `controller` separately and in no fixed
 * order, and the page reloads between characters, so the runtime is created by
 * whichever call comes first and lives until the page goes.
 */

import type { AgentCommand, AgentController, AgentView, ControllerKeyAnswer, ControllerKeyPress } from "@rpgm-tools/neo-angband-core";
import type { Api2Host } from "./api2/host.js";
import { ask, createBackendClient, JEV, JEV_KEY_VARIABLES, type AskResult, type Backend, type NetLike } from "./brain/backend.js";
import { keyReady, type SecretsLike } from "./brain/boot.js";
import { createBrain, outcomeLine, type Brain, type DecisionRecord, type PlanEnd, type Token } from "./brain/brain.js";
import type { DecisionContext } from "./brain/context.js";
import { answerKeyOf, createGoalPlanner, SAFETY_GOALS, type GoalDigest } from "./brain/goals.js";
import { createDecisionMemory } from "./brain/decision-memory.js";
import type { Steering } from "./strategy/steer.js";
import { townTripPlan } from "./town/plan.js";
import { createErrandDriver, type ErrandDriver } from "./errands/driver.js";
import { rankErrands } from "./errands/rank.js";
import { closeSegment, noteCommand, noteKill, readSegment, segmentLine, startSegment, type PlayerSegment } from "./errands/segment.js";
import { ERRAND_TEXT } from "./errands/text.js";
import { errandMenuView } from "./ui/errand-menu.js";
import { tacticalLog } from "./brain/tactics.js";
import { chaosEntry } from "./brain/chaos.js";
import { createTally, type Tally } from "./brain/tally.js";
import { createStrategy, type Strategy } from "./strategy/review.js";
import { readStoreMemory, type StoreMemory } from "./town/memory.js";
import { readHomeStock, UNKNOWN_HOME, type HomeStock } from "./town/home.js";
import { passableAims } from "./strategy/heirs.js";
import { createOrders, type Orders } from "./orders/book.js";
import { createChannelPoller } from "./orders/channel.js";
import { queueInstruction } from "./orders/input.js";
import { readInstructions } from "./orders/read.js";
import type { Instruction } from "./orders/types.js";
import type { Answer, SystemOneRequest } from "./brain/systemone.js";
import { learned, mergeExperience, readExperience, type Experience } from "./learning/experience.js";
import { activePersona, backendFor, backstoryBudget, confidenceFloor, readConfig, stateBudget, writeConfig, type SquireConfig } from "./config.js";
import { indexedDbStore, type KvStore } from "./memory/kv.js";
import { createDecisionLog, writeRecord, type LoggedDecision } from "./memory/log.js";
import { markRollOn, sessionMarks, takeRollOn } from "./birth.js";
import { dreadedRaces } from "./learning/lessons.js";
import { feelingLine, feelingLog, remembered, settle, settledLine, type Feeling } from "./learning/grudges.js";
import { addMilestone, epitaphFor, familyVoice, milestoneFact, milestoneId, recallMilestones, type Milestone } from "./learning/flourishes.js";
import type { Lineage } from "./learning/lineage.js";
import { celebrationLine, cursedGroundLine, emptyFamilyFlourishes, emptyFlourishes, familyAfterDeath, firstKillBoast, flourishLines, heirloomRecognition, heirloomNames, mottoLine, observeFlourishes, readWays, usedItem, weaponKind, type Flourishes } from "./learning/family-ways.js";
import { installId } from "./memory/install.js";
import { normalize, type Persona } from "./persona/persona.js";
import type { SquireCfg } from "./settings.js";
import type { Terrain } from "./terrain.js";
import { buildBatches } from "./telemetry/batch.js";
import { createJournal, emptyJournal, heirFrom, withAncestor, type Journal, type JournalState } from "./journal.js";
import { buildRunSummary, summaryForTelemetry, type RunReport, type RunSummary } from "./report/summary.js";
import { defaultPersona } from "./persona/persona.js";
import { createSender } from "./telemetry/sender.js";
import { createRows, countRows, exportRows, goalSeqCounter, rowId } from "./laya/rows.js";
import { createShadow } from "./laya/shadow.js";
import { createEvidence, keepReport, reports, runEnding, type FinalView, type Session, type SessionEnd } from "./decision/evidence.js";
import { postmortem, type Postmortem } from "./decision/postmortem.js";
import { unknownFlavour } from "./brain/items.js";
import { turnEnergy } from "./energy.js";
import type { Apprentice } from "./knight.js";

/** The host members Squire's runtime uses: the bridge's, all optional so a test can build a host by hand. */
export type SquireHost = Pick<Api2Host, "log"> & Partial<Pick<Api2Host, "prefs" | "characterStore" | "controller" | "saves" | "character" | "net" | "snapshot" | "options" | "birthChoices" | "controllerArmed" | "ui" | "flags" | "onCommandResult" | "readFinal" | "onHandBack">>;

/** The host's run report. */
export type RunReportLike = RunReport;

/** What Squire keeps on one character's save. */
export interface CharacterData {
  readonly persona: Persona | null;
  readonly runId: string;
  /** Kills by race, counted from combat events. */
  readonly kills: Readonly<Record<string, number>>;
  readonly journal: JournalState;
  /** The family line this character belongs to, when it is an heir or has one. */
  readonly lineage: string | null;
  /** Orders and standing instructions, live and ended. */
  readonly orders: readonly Instruction[];
  readonly flourishes?: Flourishes;
  readonly storeMemory?: readonly StoreMemory[];
  /** The home's remembered stock, once the character has seen it. */
  readonly homeStock?: HomeStock;
  /** What the player did since the last hand-back, while it is still useful context. */
  readonly segment?: PlayerSegment | null;
  /** What this character remembers going badly, with what its family told it at birth. */
  readonly experience?: readonly Experience[];
}

const CHARACTER_FORMAT = "neo-angband/squire/character";

/** Matches manifest.json, which a test checks, so reports name the version the player installed. */
export const MOD_VERSION = "0.2.0";

/** Squire's own commands after taking the keyboard back during which the player's segment stays in its context. */
const SEGMENT_CONTEXT_COMMANDS = 100;

/** Where Knight's Lessons row numbers start, far above any decision sequence number. */
const LESSON_SEQ_BASE = 500_000;

/** Why a session ended when the player took the keyboard. */
const PLAYER_TOOK_OVER = "the player took the keyboard";

function notAllowed(message: string): AskResult {
  return { ok: false, latencyMs: 0, failure: { kind: "not-allowed", message, retryable: false } };
}

function runIdFor(key: string | null | undefined, now: number): string {
  const base = (key ?? "char").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "char";
  return `${base}-${now.toString(36)}`;
}

function readCharacter(stored: unknown): CharacterData | null {
  const env = stored !== null && typeof stored === "object" ? (stored as Record<string, unknown>) : null;
  if (env === null || env["format"] !== CHARACTER_FORMAT) return null;
  const data = env["data"] as Record<string, unknown> | undefined;
  if (data === undefined || typeof data["runId"] !== "string") return null;
  const kills: Record<string, number> = {};
  const raw = data["kills"];
  if (raw !== null && typeof raw === "object") {
    for (const [race, n] of Object.entries(raw as Record<string, unknown>)) if (typeof n === "number") kills[race] = n;
  }
  const j = (data["journal"] ?? {}) as Record<string, unknown>;
  const journal: JournalState = {
    runLog: typeof j["runLog"] === "string" ? j["runLog"] : "",
    chronicle: Array.isArray(j["chronicle"]) ? (j["chronicle"] as unknown[]).filter((l): l is string => typeof l === "string") : [],
    lessons: Array.isArray(j["lessons"]) ? (j["lessons"] as JournalState["lessons"]) : [],
    calibration: j["calibration"] !== null && typeof j["calibration"] === "object" ? (j["calibration"] as JournalState["calibration"]) : {},
  };
  return {
    persona: data["persona"] == null ? null : normalize(data["persona"]),
    runId: data["runId"],
    kills,
    journal,
    lineage: typeof data["lineage"] === "string" ? data["lineage"] : null,
    orders: readInstructions(data["orders"]),
    flourishes: readWays(data["flourishes"]),
    storeMemory: readStoreMemory(data["storeMemory"]),
    homeStock: readHomeStock(data["homeStock"]),
    segment: readSegment(data["segment"]),
    experience: readExperience(data["experience"]),
  };
}

export type DecisionListener = (record: DecisionRecord<GoalDigest>, turn: number) => void;

export interface ConnectionTest {
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs?: number;
  readonly model?: string | null;
}

export interface Runtime {
  config(): SquireConfig;
  saveConfig(next: SquireConfig): void;
  birthChoices: Api2Host["birthChoices"];
  character(): CharacterData;
  saveCharacter(next: CharacterData): void;
  /**
   * Whether this character had no Squire data when the page loaded: one the
   * player has just made, or one made before Squire was installed.
   */
  firstMeeting(): boolean;
  backend(): Backend | null;
  /** Store an API key for Jev through the host's secrets. */
  setJevKey(value: string): Promise<string>;
  /** Read Jev's key from the environment, desktop only. */
  jevKeyFromEnv(): Promise<string>;
  hasJevKey(): Promise<boolean>;
  testConnection(): Promise<ConnectionTest>;
  send(request: SystemOneRequest): ReturnType<typeof ask>;
  tally(): Tally;
  onDecision(listener: DecisionListener): () => void;
  /** The view behind the most recently reported decision. */
  decisionView(): AgentView | null;
  /** Build the controller the host installs, once the key check settles. */
  controllerFor(cfg: SquireCfg, terrain: Terrain, errands: () => AgentController): AgentController;
  /** The host's `onKey` for that controller: the errand key, the menu numbers and the notice. */
  onKey(press: ControllerKeyPress): ControllerKeyAnswer;
  /** The errand driver, once a controller has been built. */
  errands(): ErrandDriver | null;
  /** The brain, while one is running. */
  brain(): Brain | null;
  /**
   * Whether the command the game just reported is the one Squire gave last,
   * used once. Knight's Lessons learns only from the player's own commands.
   */
  takeOwnCommand(command: { readonly code: string; readonly dir?: number; readonly args?: unknown }, now: number): boolean;
  recordKill(race: string, unique: boolean, view: AgentView | null): void;
  /** Where this character's hatred and fear of its ancestors' killers come from, one line each. */
  grudgeLines(): readonly string[];
  familyMemoryLines(): readonly string[];
  flourishLines(): readonly string[];
  recordCommand(command: AgentCommand, view: AgentView): void;
  /** Record what changed since the last look at the game. */
  observe(view: AgentView, terrain?: Terrain): void;
  journal(): Journal;
  /** The aims Squire reviews above its errands. Empty until the first review. */
  strategy(): Strategy;
  /** The orders and standing instructions the player has given. */
  orders(): Orders;
  /** The report for the run that ended on this page, or the last one stored. */
  lastSummary(): Promise<RunSummary | null>;
  onChronicle(listener: (line: string) => void): () => void;
  store(): KvStore;
  exportDecisions(): string;
  exportLayaRows(): Promise<string>;
  /**
   * Save a Knight's Lessons decision as a Laya training row, with the knight's
   * own goal as its human label. `n` is a count that only grows for this run.
   */
  recordLesson(request: SystemOneRequest, answers: Readonly<Record<string, Answer>>, model: string | null, n: number, knightGoal: string, layers?: DecisionContext): Promise<void>;
  layaRowCount(): Promise<number>;
  /** This run's logged decisions, once the saved log has been read back. */
  decisions(): Promise<readonly LoggedDecision[]>;
  /** The host's HTTP relay, or null on a game too old to have one. */
  net(): NetLike | null;
  /** What Squire has done since it last took the keyboard. Local only. */
  session(): Session | null;
  /** The reviews of finished sessions on this browser profile. Local only. */
  postmortems(): Promise<readonly Postmortem[]>;
  /** End the running session because the mod is going away. `final` is the game after the last command, or null when it can't be read. Left out, the host is asked. */
  close(why: SessionEnd, reason: string, final?: FinalView | null): Promise<void>;
}

/**
 * A command's code, direction and the arguments the game reports back, for
 * telling one command from another. The command event carries only a handle, a
 * floor index, a spell and a store index, so those are all the key reads, on
 * the command Squire gave and on the one the game reports alike.
 */
function commandKey(command: { readonly code: string; readonly dir?: number; readonly args?: unknown }): string {
  const args = command.args !== null && typeof command.args === "object" ? (command.args as Record<string, unknown>) : {};
  const pick = (name: string): number | null => (typeof args[name] === "number" ? args[name] : null);
  return JSON.stringify([command.code, command.dir ?? null, pick("handle"), pick("floor"), pick("spell"), pick("index")]);
}

/**
 * The view with its messages read once. The game's `messages()` empties its
 * buffer as it reads, so without this the first reader in a decision (the
 * journal) would leave nothing for the level feeling, the runes learned or the
 * travel checks that read after it.
 */
export function messagesOnce(view: AgentView): AgentView {
  const messages = view.messages();
  return { ...view, messages: () => [...messages] };
}

let current: Runtime | null = null;

/** The page's runtime, created on first use. */
export function runtime(host: SquireHost): Runtime {
  current ??= createRuntime(host);
  return current;
}

/** Forget the page's runtime. For tests. */
export function resetRuntime(): void {
  current = null;
}

export function createRuntime(host: SquireHost, options: { readonly store?: KvStore; readonly now?: () => number } = {}): Runtime {
  const now = options.now ?? (() => Date.now());
  const backendClient = createBackendClient(now, (line) => host.log(line));
  const store = options.store ?? indexedDbStore("neo-angband-squire");
  let config = readConfig(host.prefs?.get());
  const stored = readCharacter(host.characterStore?.get());
  const firstMeeting = stored === null;
  let character = stored ?? {
    persona: null,
    runId: runIdFor(host.character?.key?.(), now()),
    kills: {},
    journal: emptyJournal(),
    lineage: null,
    orders: [],
  };
  const tally = createTally(config.caps, config.spend);
  const log = createDecisionLog(store, character.runId);
  /* Read the saved log back before appending, or a reload would restart the
   * numbering and overwrite the first chunk. */
  const logLoaded = log.load().catch(() => {});
  const layaRows = createRows(store, character.runId);
  const shadow = createShadow({ net: host.net ?? null, rows: layaRows, install: logLoaded.then(() => installId(store)), runId: character.runId, now, log: host.log });
  const listeners = new Set<DecisionListener>();
  let brain: Brain | null = null;
  async function reviewed(session: Session): Promise<void> {
    const report = postmortem(session);
    for (const line of report.lines) host.log(`postmortem: ${line}`);
    try {
      await keepReport(store, report.id, report);
    } catch (error) {
      host.log(`Squire could not keep this session's postmortem and will try again at the next start: ${String(error)}`);
      throw error;
    }
  }
  const evidence = createEvidence(() => character.runId, {
    store, now, onSession: reviewed,
    onOutcome: (row) => {
      const known = character.experience ?? [];
      const next = learned(known, row, character.persona);
      if (next !== known) self.saveCharacter({ ...character, experience: next });
    },
  });
  const evidenceLoaded = evidence.recover(character.runId).catch(() => null);
  host.onCommandResult?.((code, ok, turn) => evidence.result(code, ok, turn));
  /** Both planners decide the same way, from the same memories and the character's own random stream. */
  const decisionPolicy = { policy: "open" as const, seed: () => character.runId, experience: () => character.experience ?? [] };
  /** The brain with its view of the game recorded before it decides anything. */
  function witnessed(inner: Brain): Brain {
    return { ...inner, controller: (view, act) => { evidence.observe(view); return inner.controller(view, act); } };
  }
  let lastTurn = 0;
  /*
   * The command Squire last handed the game, and when. The game reports the
   * player's commands and never an autoplayer's. If a host ever does report
   * one, a report that repeats Squire's last command within two seconds counts
   * as Squire's. Any other command is the player's.
   */
  let ownCommand: { readonly key: string; readonly at: number } | null = null;
  const OWN_COMMAND_WINDOW_MS = 2_000;
  /* Whether Squire has played on this page, and whether the player played after it: the next Squire step is a resume. */
  let squirePlayed = false;
  let playerPlayed = false;
  /* Set from a hand-back until Squire's next command, so one hand-back is noted once. */
  let keyboardWithPlayer = false;
  /* Whether Squire has held the keyboard since the last hand-back, whether or not it has sent a command yet. */
  let squireHeld = false;
  /* Whether the session has had its look at the moment the player took the keyboard. What the player does next is not Squire's. */
  let handedOver = false;
  /* The ending of a run that waits for the game's last reading. */
  let ending: Promise<void> | null = null;
  /** Squire's controller was called, so Squire holds the keyboard. */
  function holding(): void {
    squireHeld = true;
    keyboardWithPlayer = false;
    handedOver = false;
  }
  /** Whether Squire has played since the last hand-back that was noted. */
  function unnoted(): boolean { return (squirePlayed || squireHeld) && !keyboardWithPlayer; }
  host.onHandBack?.((final) => {
    if (!unnoted()) return;
    void final.then((view) => {
      if (view === null || view.player().dead || !unnoted()) return;
      evidence.observe(view);
      handedOver = true;
      void evidence.flush();
    }, () => {});
  });
  /** End the session. One the player already took over ended there, whatever came after. */
  function endSession(why: SessionEnd, reason: string, view: FinalView | null): void {
    if (handedOver) evidence.end("handed back", PLAYER_TOOK_OVER, null);
    else evidence.end(why, reason, view);
  }
  /* Squire's commands since it took the keyboard back, which ages the player's segment out of its context. */
  let commandsSinceResume = 0;
  let driver: ErrandDriver | null = null;
  /* Whether the model answered the key check, so the errand menu may ask it for a short list. */
  let modelReady = false;
  let modelOff = false;
  /** A request made while playing. A session that may not use a model asks nothing, goal reviews included. */
  function playSend(request: SystemOneRequest): Promise<AskResult> {
    if (modelReady) return self.send(request);
    return Promise.resolve(notAllowed("Squire is playing without a model."));
  }
  function commandGiven(command: AgentCommand): void {
    ownCommand = { key: commandKey(command), at: Date.now() };
    squirePlayed = true;
    keyboardWithPlayer = false;
    commandsSinceResume += 1;
    strategy.acted(command);
  }

  /**
   * The keyboard went back to the player, by Escape, by an errand ending or by
   * Squire's own key handler. The tactical plan goes, and what the player does
   * from here is recorded for when Squire takes over again.
   */
  function handedBack(source: string, view: AgentView | null): void {
    if (keyboardWithPlayer) return;
    keyboardWithPlayer = true;
    squireHeld = false;
    brain?.drop(`The keyboard went back to the player (${source}).`);
    endSession("handed back", source, view);
    host.log(`Squire gave the keyboard back: ${source}`);
    if (view !== null) self.saveCharacter({ ...character, segment: startSegment(view) });
  }

  /** Squire has the keyboard again: close the player's segment, so its line reaches the next decisions. */
  function resuming(view: AgentView): void {
    const segment = character.segment;
    if (segment === null || segment === undefined || !segment.open) return;
    const closed = closeSegment(segment, view);
    self.saveCharacter({ ...character, segment: closed });
    commandsSinceResume = 0;
    strategy.resumed();
    host.log(`Squire takes the keyboard back. ${segmentLine(closed) ?? "The player gave no commands."}`);
  }

  /** The player's segment, as context for decisions soon after Squire takes over again. */
  function segmentOutcome(): string | null {
    const segment = character.segment;
    if (segment === null || segment === undefined || segment.open || commandsSinceResume > SEGMENT_CONTEXT_COMMANDS) return null;
    return segmentLine(segment);
  }

  const tracked = (controller: AgentController, terrain: Terrain): AgentController => (live, act) => {
    const view = messagesOnce(live);
    resuming(view);
    lastTurn = view.turn();
    lastView = view;
    journal.observe(view);
    observeFamily(view);
    observeWays(view);
    strategy.remember(view, terrain);
    channel.tick();
    holding();
    if (playerPlayed) strategy.resumed();
    playerPlayed = false;
    if (brain !== null) {
      strategy.observe(view);
      orders.observe(view);
    }
    const command = controller(view, act);
    if (command !== null) rememberUse(command, view);
    if (command !== null) commandGiven(command);
    return command;
  };
  let lastView: AgentView | null = null;
  let unsavedSpend = 0;
  let summary: RunSummary | null = null;
  /* Snapshots the runtime uses to detect level-ups, near-death, cursed-ground arrivals and first-unique kills. */
  let lastLevel = 0;
  let lastHpShare = 1;
  let lastDepth = 0;
  let firstUniqueCelebrated = false;
  /* Per-run guards so cursed-ground and near-death lines never repeat. */
  const cursedDepthsAnnounced = new Set<number>();
  let nearDeathMottoSpoken = false;
  const chronicleListeners = new Set<(line: string) => void>();

  function weaponKindOfEquipment(view: AgentView): string | null {
    const weapon = view.equipment().find((item) => item !== null && weaponKind(item.tval) !== null);
    return weapon === undefined || weapon === null ? null : weaponKind(weapon.tval);
  }

  function recognizeHeirloom(name: string, where: "floor" | "shop"): void {
    const persona = character.persona;
    if (persona === null) return;
    const line_ = heirloomRecognition(persona, name, where);
    if (line_ !== null) host.log(line_);
  }
  const journal = createJournal(character.journal, {
    persona: () => character.persona,
    setPersona: (persona) => self.saveCharacter({ ...character, persona }),
    send: backendFor(config) === null || host.net === undefined ? null : playSend,
    backend: backendFor(config)?.label ?? "none",
    save: (state) => self.saveCharacter({ ...character, journal: state }),
    onChronicle: (line) => {
      for (const l of chronicleListeners) l(line);
    },
  });

  const nextGoalSeq = goalSeqCounter(layaRows);
  let goalRecorded: Promise<void> = Promise.resolve();
  const decisionMemory = createDecisionMemory();
  const strategy = createStrategy({
    stuck: (view) => decisionMemory.facts(view, character.persona ?? activePersona(config)),
    policy: decisionPolicy.policy,
    backend: () => backendFor(config),
    send: playSend,
    tally,
    now,
    log: (message) => host.log(message),
    record: (event) => journal.event(event, false),
    revealLongGoal: () => host.flags?.["squire.revealLongGoal"] === true,
    onAsked: (request, answers) => {
      if (backendFor(config)?.label !== "Jev") return;
      goalRecorded = nextGoalSeq().then((seq) => {
        void shadow.record({
          token: null, backend: "Jev", request, context: null, answers,
          usage: { inputTokens: 0, outputTokens: 0, estimated: true }, model: null, latencyMs: 0, outcome: "goal",
        }, seq, config.backend === "jev" && config.layaShadow.enabled, config.layaShadow.url, config.layaShadow.fallbacks);
      });
    },
    feelings: () => feelingsNow(),
    persona: () => character.persona ?? activePersona(config),
    family: () => {
      const lineage = familyNow();
      if (lineage === null) return null;
      const depths = lineage.ancestors.map((a) => a.deepest ?? a.died?.depth ?? 0);
      return { deepest: depths.length === 0 ? null : Math.max(...depths), heir: lineage.generation > 1 };
    },
    seed: () => character.runId,
    chaosMethod: () => config.chaosMethod,
    storeMemory: character.storeMemory ?? [],
    saveStoreMemory: (storeMemory) => self.saveCharacter({ ...character, storeMemory }),
    homeStock: () => character.homeStock ?? UNKNOWN_HOME,
    saveHomeStock: (homeStock) => self.saveCharacter({ ...character, homeStock }),
  });

  const orders = createOrders({
    backend: () => backendFor(config),
    /* The player can write an order before Squire starts, so this asks unless the player turned the model off. */
    send: (request) => modelOff ? Promise.resolve(notAllowed("Squire is playing without a model.")) : self.send(request),
    tally,
    now,
    persona: () => character.persona,
    setPersona: (persona) => self.saveCharacter({ ...character, persona }),
    kept: () => config.instructionsKept,
    note: (text, notable, turn, depth) => journal.event({ kind: "instruction", turn, depth, text }, notable),
    log: (message) => host.log(message),
    save: (state) => self.saveCharacter({ ...character, orders: state.items }),
  });
  orders.load({ items: character.orders });

  const channel = createChannelPoller({
    url: () => config.channelUrl,
    net: () => host.net ?? null,
    queue: (order) => {
      const result = queueInstruction(orders, order.text, "channel", { deferSort: true, ...(order.viewer === "" ? {} : { viewer: order.viewer }) });
      if (!result.ok) host.log(`Squire didn't take a viewer's order: ${result.problem}`);
    },
    flush: () => orders.flush(),
    log: (message) => host.log(message),
    now,
  });

  const self: Runtime = {
    config: () => config,
    birthChoices: () => host.birthChoices?.() ?? Promise.resolve(null),
    saveConfig(next) {
      config = next;
      host.prefs?.set(writeConfig(next));
    },
    character: () => character,
    saveCharacter(next) {
      if (next.runId !== character.runId) decisionMemory.reset();
      character = next;
      host.characterStore?.set({ format: CHARACTER_FORMAT, schemaVersion: 1, data: next });
    },
    firstMeeting: () => firstMeeting,
    backend: () => backendFor(config),

    async setJevKey(value) {
      const net = host.net;
      if (net === undefined) return "This version of the game cannot store keys for mods.";
      const trimmed = value.trim();
      if (trimmed === "") {
        await net.secrets.delete("jev");
        backendClient.reset();
        return "The Jev key is removed.";
      }
      const result = await net.secrets.set("jev", trimmed, { hosts: [new URL(JEV.url).host] });
      if (!result.ok) return result.problem ?? "The key could not be stored.";
      backendClient.reset();
      return net.secrets.storage === "page"
        ? "The key is saved in this browser's storage, where other mods in the page could read it. The desktop app keeps it encrypted instead."
        : "The key is saved, encrypted by your operating system.";
    },
    async jevKeyFromEnv() {
      const net = host.net;
      if (net === undefined) return "This version of the game cannot read keys for mods.";
      if (net.transport !== "relay") return "Reading a key from the environment works only in the desktop app.";
      const read = await net.secrets.fromEnv("jev", JEV_KEY_VARIABLES, { hosts: [new URL(JEV.url).host] });
      if (read.ok) backendClient.reset();
      return read.ok ? "Squire will use the key from your environment." : read.problem;
    },
    async hasJevKey() {
      const net = host.net;
      if (net === undefined) return false;
      return (await net.secrets.has("jev")).present;
    },

    async testConnection() {
      const backend = backendFor(config);
      if (backend === null) return { ok: false, message: "No model server is chosen. Squire will run its errands." };
      const net = host.net;
      if (net === undefined) return { ok: false, message: "This version of the game cannot send requests for mods. Update the game to use a model." };
      if (backend.secret !== undefined && !(await net.secrets.has(backend.secret)).present) {
        return { ok: false, message: `No API key is set for ${backend.label}. Paste one above, or read it from the environment.` };
      }
      const request: SystemOneRequest = {
        state: { check: "Squire is testing its connection." },
        questions: { ready: { type: "noul", instructions: "Is this a connection test?", criteria: { true: "It is a test.", false: "It is not." } } },
      };
      const result = await ask(net, backend, request, now);
      if (!result.ok) return { ok: false, message: result.failure.message, latencyMs: result.latencyMs };
      tally.record(backend, result.usage, now());
      return {
        ok: true,
        message: `Connected to ${backend.label}${result.model === null ? "" : ` (${result.model})`} in ${String(result.latencyMs)} ms.`,
        latencyMs: result.latencyMs,
        model: result.model,
      };
    },

    async send(request) {
      const backend = backendFor(config);
      const net = host.net;
      if (backend === null || net === undefined) return notAllowed("No model server is set up.");
      const capped = tally.overCap(backend, now());
      if (capped !== null) return { ok: false, latencyMs: 0, failure: capped };
      if (backend.secret !== undefined && !(await net.secrets.has(backend.secret)).present) return notAllowed(`No API key is set for ${backend.label}.`);
      return backendClient.send(net, backend, request);
    },
    tally: () => tally,
    onDecision(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    decisionView: () => lastView,

    controllerFor(cfg, terrain, errands) {
      const errandsDriver = errandDriver(cfg, terrain);
      driver = errandsDriver;
      const driven = errandsDriver.controller(playFor(cfg, terrain, errands));
      return (live, act) => {
        const view = messagesOnce(live);
        /* Free play keeps its own bookkeeping; an errand's turns get the same here. */
        if (errandsDriver.mode() === "free" && !errandsDriver.menuOpen()) return driven(view, act);
        resuming(view);
        lastTurn = view.turn();
        lastView = view;
        journal.observe(view);
        observeFamily(view);
        observeWays(view);
        strategy.remember(view, terrain);
        channel.tick();
        holding();
        const command = driven(view, act);
        if (command !== null) rememberUse(command, view);
        if (command !== null) commandGiven(command);
        return command;
      };
    },
    onKey(press) {
      if (driver === null) return { kind: "keep", message: ERRAND_TEXT.notice(config.errandKey) };
      return driver.onKey(press);
    },
    errands: () => driver,
    brain: () => brain,
    takeOwnCommand(command, now) {
      const own = ownCommand !== null && ownCommand.key === commandKey(command) && now - ownCommand.at >= 0 && now - ownCommand.at <= OWN_COMMAND_WINDOW_MS;
      if (own) ownCommand = null;
      return own;
    },
    recordKill(race, unique, view) {
      if (view !== null) decisionMemory.kill(view);
      const persona = character.persona;
      const kills = { ...character.kills, [race]: (character.kills[race] ?? 0) + 1 };
      const run = character.flourishes ?? emptyFlourishes();
      const weaponKindName = view === null ? null : (weaponKindOfEquipment(view) ?? null);
      const weaponKills = weaponKindName !== null ? { ...run.weaponKills, [weaponKindName]: (run.weaponKills[weaponKindName] ?? 0) + 1 } : run.weaponKills;
      let next = { ...run, weaponKills };
      if (unique) next = { ...next, uniqueKills: [...new Set([...run.uniqueKills, race])] };
      const firstUnique = unique && !firstUniqueCelebrated;
      if (firstUnique) {
        firstUniqueCelebrated = true;
        if (persona !== null && persona.toggles.celebrations) host.log(celebrationLine(persona, "first-unique", race));
      }
      const isFirstKillOfKind = (character.kills[race] ?? 0) === 0 && persona !== null;
      if (!unique && isFirstKillOfKind) {
        const boast = firstKillBoast(persona!, race, Math.random);
        if (boast !== null) {
          next = { ...next, boastedRaces: [...run.boastedRaces, race].slice(-100) };
          host.log(boast);
        }
      }
      const segment = character.segment;
      const played = keyboardWithPlayer && segment !== null && segment !== undefined && segment.open ? { segment: noteKill(segment, race) } : {};
      self.saveCharacter({ ...character, kills, flourishes: next, ...played });
      journal.kill(race, unique, view);
      if (unique) settleGrudge(race);
      if (unique) rememberMilestone("unique", view?.player().depth ?? 0, race);
      if (view !== null) observeWays(view);
    },
    grudgeLines: () => feelingsNow().map(feelingLine),
    familyMemoryLines() {
      const lineage = familyNow();
      const persona = character.persona;
      if (lineage === null || persona === null) return self.grudgeLines();
      const epitaphs = [...(lineage.inheritedEpitaphs ?? []), ...(lineage.epitaphs ?? []).filter((e) => e.generation === lineage.generation)];
      const milestones = [...(lineage.inheritedMilestones ?? []), ...(lineage.milestones ?? []).filter((m) => m.generation === lineage.generation)];
      return [...self.grudgeLines(), ...(persona.toggles.epitaphs ? epitaphs.slice(-3).map((e) => e.line) : []), ...(persona.toggles.milestones ? milestones.slice(-5).map(milestoneFact) : [])];
    },
    flourishLines: () => flourishLines(character.flourishes ?? emptyFlourishes(), character.persona),
    recordCommand(command, view) {
      if (squirePlayed) playerPlayed = true;
      /* The player's first command after Squire played is what notes an Escape,
       * since a host may give the keyboard back without telling the mod. */
      if (unnoted()) {
        if (driver !== null) driver.handBack(PLAYER_TOOK_OVER);
        else handedBack(PLAYER_TOOK_OVER, lastView ?? view);
      }
      const segment = character.segment;
      if (segment !== null && segment !== undefined && segment.open) self.saveCharacter({ ...character, segment: noteCommand(segment, command, view) });
      rememberUse(command, view);
    },
    observe(view, terrain) {
      lastView = view;
      const player = view.player();
      const hpShare = player.maxHp > 0 ? player.hp / player.maxHp : 1;
      const persona = character.persona;
      const line = (text: string): void => host.log(text);
      const nextLevel = player.level;
      const nextDepth = player.depth;
      if (lastLevel !== 0 && nextLevel > lastLevel && persona !== null && persona.toggles.celebrations && !((character.flourishes ?? emptyFlourishes()).celebratedLevels.includes(nextLevel))) {
        const fact = `reached character level ${String(nextLevel)}`;
        line(celebrationLine(persona, "level-up", fact));
        const motto = familyNow()?.flourishRecord?.motto ?? null;
        const motto_ = mottoLine(persona, motto);
        if (motto_ !== null) line(motto_);
        const run = character.flourishes ?? emptyFlourishes();
        self.saveCharacter({ ...character, flourishes: { ...run, celebratedLevels: [...run.celebratedLevels, nextLevel].slice(-50) } });
      }
      if (lastHpShare >= 0.35 && hpShare < 0.2 && !player.dead && !nearDeathMottoSpoken) {
        const motto = familyNow()?.flourishRecord?.motto ?? null;
        const motto_ = mottoLine(persona ?? defaultPersona(), motto);
        if (persona !== null && persona.toggles.familyMotto && motto_ !== null) {
          line(motto_);
          nearDeathMottoSpoken = true;
        }
      }
      if (lastDepth !== nextDepth) {
        const family = familyNow();
        if (family !== null && persona !== null && persona.toggles.cursedGround && family.flourishRecord?.cursedDepth === nextDepth && nextDepth > 0 && !cursedDepthsAnnounced.has(nextDepth)) {
          line(cursedGroundLine(persona, nextDepth));
          cursedDepthsAnnounced.add(nextDepth);
        }
      }
      lastLevel = nextLevel;
      lastHpShare = hpShare;
      lastDepth = nextDepth;
      journal.observe(view);
      observeFamily(view);
      observeWays(view);
      if (terrain !== undefined) strategy.remember(view, terrain);
    },
    journal: () => journal,
    strategy: () => strategy,
    orders: () => orders,
    async lastSummary() {
      if (summary !== null) return summary;
      const stored = await store.get(`squire/reports/${character.runId}`);
      return stored === undefined ? null : (stored as RunSummary);
    },
    onChronicle(listener) {
      chronicleListeners.add(listener);
      return () => chronicleListeners.delete(listener);
    },
    store: () => store,
    exportDecisions: () => log.exportJsonl(),
    async recordLesson(request, answers, model, n, knightGoal, layers) {
      if (config.backend !== "jev") return;
      /* Lesson rows sit above every decision sequence number, so the two kinds never share an id. */
      const seq = LESSON_SEQ_BASE + n;
      await shadow.record({ token: null, backend: "Jev", request, context: null, answers, usage: { inputTokens: 0, outputTokens: 0, estimated: true }, model, latencyMs: 0, outcome: "lesson" }, seq, config.layaShadow.enabled, config.layaShadow.url, config.layaShadow.fallbacks, layers);
      await layaRows.attachHuman(rowId(await installId(store), character.runId, seq, "squire_goal"), { goal: knightGoal });
    },
    async exportLayaRows() { await logLoaded; await goalRecorded; await shadow.rowsReady(); await layaRows.idle(); return exportRows(store); },
    async layaRowCount() { await logLoaded; await goalRecorded; await shadow.rowsReady(); await layaRows.idle(); return countRows(store); },
    decisions: () => logLoaded.then(() => log.records()),
    net: () => host.net ?? null,
    session: () => evidence.session(),
    async postmortems() { await evidenceLoaded; if (ending !== null) await ending; await evidence.flush(); return (await reports(store)) as Postmortem[]; },
    async close(why, reason, final) {
      if (ending !== null) await ending;
      const read = final === undefined && !handedOver && evidence.session() !== null ? host.readFinal : undefined;
      endSession(why, reason, read === undefined ? final ?? null : await read());
      await evidence.flush();
    },
  };

  /** The controller Squire plays with when no errand is running: model play, its own rules, or a fixed errand. */
  function playFor(cfg: SquireCfg, terrain: Terrain, errands: () => AgentController): AgentController {
    const backend = backendFor(config);
    const net = host.net;
    modelOff = !cfg.useModel;
    if (backend === null || net === undefined || !cfg.useModel) {
      if (cfg.useModel && net === undefined) host.log("This game cannot send model requests. Squire chooses from its own offers.");
      return tracked(!cfg.useModel && !cfg.errandCampaign ? errands() : startBrain(backend ?? JEV, cfg, terrain, true) ?? errands(), terrain);
    }
    const ready = keyReady(net.secrets, backend, false, host.log);
    let chosen: AgentController | null = null;
    let picked: boolean | null = null;
    ready.then(
      (ok) => (picked = ok),
      () => (picked = false),
    );
    return (live, act) => {
      const view = messagesOnce(live);
      channel.tick();
      holding();
      if (chosen === null) {
        if (picked === null) return null;
        chosen = startBrain(backend, cfg, terrain) ?? errands();
      }
      resuming(view);
      lastTurn = view.turn();
      lastView = view;
      journal.observe(view);
      observeFamily(view);
      observeWays(view);
      strategy.remember(view, terrain);
      if (playerPlayed) strategy.resumed();
      playerPlayed = false;
      if (brain !== null) {
        strategy.observe(view);
        orders.observe(view);
      }
      const command = chosen(view, act);
      if (command !== null) rememberUse(command, view);
      if (command !== null) commandGiven(command);
      return command;
    };
  }

  /** The persona this character plays with: its own, or the active one adopted under its name. */
  function personaFor(): Persona | null {
    if (character.persona !== null) return character.persona;
    const heir = config.pendingHeir;
    if (heir !== null) {
      const template = activePersona(config) ?? defaultPersona();
      const born = heirFrom(config.lineages[heir.lineage], heir.parent, normalize({ ...template, ...(heir.name === undefined ? {} : { name: heir.name }) }), Math.random);
      self.saveConfig({ ...config, pendingHeir: null, ...(born === null ? {} : { lineages: { ...config.lineages, [heir.lineage]: born.lineage } }) });
      if (born !== null) {
        self.saveCharacter({ ...character, persona: born.persona, lineage: heir.lineage, flourishes: born.lineage.flourishes ?? emptyFlourishes(), experience: mergeExperience(character.experience ?? [], born.lineage.experience ?? []) });
        orders.adopt(born.lineage.creeds ?? [], lastTurn);
        strategy.inherit(born.lineage.aims ?? []);
        host.log(`Squire's new character carries on the ${heir.lineage.trim() || "Squire"} line`);
        for (const feeling of born.lineage.feelings ?? []) host.log(feelingLog(born.persona.name, feeling));
        for (const line of self.flourishLines()) host.log(line);
        return born.persona;
      }
    }
    const chosen = activePersona(config);
    if (chosen === null) return null;
    /* A copy, so drift on this character never edits the library entry. */
    const adopted = normalize(chosen);
    self.saveCharacter({ ...character, persona: adopted });
    return adopted;
  }

  function familyNow(): Lineage | null {
    const name = character.lineage?.trim();
    return name === undefined || name === "" ? null : config.lineages[name] ?? null;
  }

  function saveFamily(lineage: Lineage): void {
    const name = character.lineage?.trim() || character.persona?.name;
    if (name === undefined) return;
    if (!character.lineage?.trim()) self.saveCharacter({ ...character, lineage: name });
    self.saveConfig({ ...config, lineages: { ...config.lineages, [name]: lineage } });
  }

  function rememberMilestone(kind: Milestone["kind"], depth: number, fact: string): void {
    const persona = character.persona;
    if (persona === null || !persona.toggles.milestones) return;
    const lineage = familyNow() ?? { name: persona.name, generation: 1, ancestors: [], lore: [], grudges: [] };
    const milestone = addMilestone(lineage, persona, kind, depth, fact);
    if (milestone === null) return;
    const kept = (lineage.milestones ?? []).filter((m) => kind !== "depth" || m.kind !== "depth");
    saveFamily({ ...lineage, milestones: [...kept, milestone] });
    host.log(familyVoice(persona, milestoneFact(milestone)));
  }

  function observeFamily(view: AgentView): void {
    const persona = character.persona;
    if (persona === null || !persona.toggles.milestones) return;
    const lineage = familyNow();
    if (lineage !== null) {
      const recalled = recallMilestones(lineage, persona, view.player().depth, view.monsters().filter((m) => m.visible && m.raceFlags.includes("UNIQUE")).map((m) => m.race));
      if (recalled.length > 0) {
        saveFamily({ ...lineage, mentionedMilestones: [...(lineage.mentionedMilestones ?? []), ...recalled.map(milestoneId)] });
        for (const milestone of recalled) host.log(familyVoice(persona, milestoneFact(milestone)));
      }
    }
    rememberMilestone("depth", view.player().maxDepth, "");
    const artifact = [...view.inventory(), ...view.equipment()].find((item) => item?.artifact && item.artifactName !== null);
    if (artifact !== undefined && artifact !== null) rememberMilestone("artifact", view.player().depth, artifact.artifactName!);
  }

  /** The heir's feelings, which only a character born into a line holds. */
  function feelingsNow(): readonly Feeling[] {
    const line = character.lineage?.trim();
    if (line === undefined || line === "") return [];
    return config.lineages[line]?.feelings ?? [];
  }

  let seenInventory: ReadonlySet<number> | null = null;
  let seenHeirlooms: ReadonlySet<string> | null = null;
  /* Cached ancestor name sets keyed by lineage, so the floor scan does not rebuild them each tick. */
  const ancestorNameSets = new WeakMap<object, ReadonlySet<string>>();
  function observeWays(view: AgentView): void {
    const run = character.flourishes ?? emptyFlourishes();
    const handles = new Set(view.inventory().map((i) => i.handle));
    const acquired = new Set([...handles].filter((h) => seenInventory !== null && !seenInventory.has(h)));
    seenInventory = handles;
    const before = flourishLines(run, character.persona);
    const next = observeFlourishes(run, view, character.persona, run.uniqueKills, acquired);
    if (JSON.stringify(next) !== JSON.stringify(run)) self.saveCharacter({ ...character, flourishes: next });
    for (const line of flourishLines(next, character.persona)) if (!before.includes(line)) host.log(line);
    const forgotten = run.superstitions.filter((s) => !next.superstitions.some((t) => t.key === s.key));
    for (const s of forgotten) {
      if (character.persona?.toggles.inheritedSuperstitions) host.log(s.key.startsWith("class:")
        ? `${character.persona.name} is willing to try ${s.name} now.`
        : `${character.persona.name} trusts the ${s.name} now.`);
    }
    const lineageName = character.lineage?.trim();
    const lineage = lineageName === undefined ? undefined : config.lineages[lineageName];
    if (character.persona !== null && character.persona.toggles.heirlooms && lineage !== undefined) {
      let names = ancestorNameSets.get(lineage);
      if (names === undefined) {
        names = new Set(heirloomNames(lineage));
        ancestorNameSets.set(lineage, names);
      }
      if (names.size > 0) {
        const stores = typeof view.stores === "function" ? view.stores() : [];
        const onShop = stores.flatMap((store) => store.stock.map((it): { readonly name: string; readonly where: "floor" | "shop" } | null => it.name === undefined ? null : { name: it.name, where: "shop" })).filter((it): it is { readonly name: string; readonly where: "floor" | "shop" } => it !== null);
        const onFloor = knownReadableItems(view);
        if (onFloor.length === 0 && onShop.length === 0) return;
        const seen = seenHeirlooms ?? new Set<string>();
        const matched: { name: string; where: "floor" | "shop" }[] = [];
        for (const item of [...onFloor, ...onShop]) {
          for (const heirloom of names) {
            if (item.name.toLowerCase().includes(heirloom.toLowerCase()) && !seen.has(item.name)) matched.push({ name: item.name, where: item.where });
          }
        }
        if (matched.length > 0) {
          for (const m of matched) recognizeHeirloom(m.name, m.where);
          seenHeirlooms = new Set([...seen, ...matched.map((m) => m.name)]);
        }
      }
    }
  }

  /** Floor items the player can currently see and read the name of. */
  function knownReadableItems(view: AgentView): { readonly name: string; readonly where: "floor" | "shop" }[] {
    const memory = typeof view.knownFloorItems === "function" ? view.knownFloorItems : null;
    if (memory === null) return [];
    const bounds = view.mapBounds();
    const out: { readonly name: string; readonly where: "floor" | "shop" }[] = [];
    for (let y = 0; y < bounds.height; y++) {
      for (let x = 0; x < bounds.width; x++) {
        for (const entry of memory(x, y)) {
          if (entry.visibility !== "seen" || entry.sensed) continue;
          const details = entry.item;
          if (details === null) continue;
          /* An artifact the character has not identified has no name to match. */
          if (details.artifactName === null) continue;
          if (unknownFlavour(details.tval, details.name)) continue;
          out.push({ name: details.name, where: "floor" });
        }
      }
    }
    return out;
  }

  function rememberUse(command: AgentCommand, view: AgentView): void {
    const run = character.flourishes ?? emptyFlourishes();
    const lastUse = usedItem(command, view);
    if (lastUse === null && run.lastUse === null) return;
    self.saveCharacter({ ...character, flourishes: { ...run, lastUse: lastUse === null ? null : { ...lastUse, hp: view.player().hp, turn: view.turn() } } });
  }

  /** A character that kills a unique the family holds a grudge against settles it for every later heir. */
  function settleGrudge(race: string): void {
    const line = character.lineage?.trim();
    const lineage = line === undefined || line === "" ? undefined : config.lineages[line];
    if (line === undefined || lineage === undefined) return;
    const before = (lineage.killers ?? []).find((k) => k.unique && k.name.toLowerCase() === race.toLowerCase());
    const killers = settle(lineage.killers ?? [], race, lineage.generation);
    if (before === undefined || killers === null) return;
    const feelings = (lineage.feelings ?? []).filter((f) => f.name.toLowerCase() !== race.toLowerCase());
    self.saveConfig({ ...config, lineages: { ...config.lineages, [line]: { ...lineage, killers, feelings } } });
    host.log(settledLine(character.persona?.name ?? "Squire", before.name, remembered(before, lineage.generation)));
  }

  /** The aims, goals and outcomes the planner steers by. The player's segment leads the outcomes for a while after a hand-back. */
  function steering(): Steering {
    const longGoal = strategy.longLine();
    const midGoal = strategy.midLine();
    const nearGoal = strategy.nearLine();
    const nearKind = strategy.nearKind();
    const played = segmentOutcome();
    const outcomes = [...(played === null ? [] : [played]), ...strategy.outcomeLines()];
    return {
      aims: orders.promote(strategy.ranked()), tripAllowed: (gold) => strategy.tripAllowed(gold), storeMemory: strategy.shops(), homeStock: strategy.homeStock(), saveHomeStock: (stock) => strategy.saveHomeStock(stock), pursuits: strategy.pursuits(),
      ...(longGoal === null ? {} : { longGoal }),
      ...(midGoal === null ? {} : { midGoal }),
      ...(nearGoal === null ? {} : { nearGoal }),
      ...(nearKind === null ? {} : { nearKind }),
      ...(outcomes.length === 0 ? {} : { outcomes }),
    };
  }

  /** The errand menu and its driver, over whatever controller Squire plays with. */
  function errandDriver(cfg: SquireCfg, terrain: Terrain): ErrandDriver {
    const menu = errandMenuView(host.ui, host.log);
    return createErrandDriver({
      cfg,
      terrain,
      log: host.log,
      errandKey: () => config.errandKey,
      persona: () => character.persona,
      safety: (status) => safetyBrain(cfg, terrain, status),
      shopping: (persona) => townTripPlan(terrain, persona, new Set(), host.log, steering().aims, () => character.flourishes ?? emptyFlourishes(), steering, () => strategy.purchaseOrder(), strategy.homeStock(), (stock) => strategy.saveHomeStock(stock)),
      status: (label, reason) => host.controller?.setStatus(reason === undefined ? { label } : { label, reason }),
      ...(host.controller?.release === undefined ? {} : { release: (reason: string) => host.controller?.release(reason) }),
      menu,
      rank: (view, entries) => {
        const backend = backendFor(config);
        if (!modelReady || backend === null) return Promise.resolve(null);
        return rankErrands({
          send: (request) => playSend(request).then((result) => {
            if (result.ok) tally.record(backend, result.usage, now());
            return result;
          }),
        }, view, entries);
      },
      onHandBack: (source) => handedBack(source, lastView),
    });
  }

  /**
   * The planner an errand hands the decision to while something is dangerous:
   * the goal planner narrowed to the safety goals. Plain unless the persona
   * colours errands, in which case its persona and Law to Chaos come back.
   */
  function safetyBrain(cfg: SquireCfg, terrain: Terrain, status: (label: string, reason?: string) => void): Brain {
    const coloured = cfg.personaErrands;
    return witnessed(createBrain<GoalDigest>({
      backend: backendFor(config) ?? JEV,
      rulesOnly: !modelReady,
      planner: createGoalPlanner({
        ...decisionPolicy,
        kills: () => Object.values(character.kills).reduce((sum, count) => sum + count, 0),
        now,
        decisionMemory,
        cfg,
        terrain,
        speedEnergy: turnEnergy,
        log: host.log,
        persona: () => (coloured ? character.persona : null),
        chaos: coloured,
        chaosMethod: config.chaosMethod,
        focus: () => SAFETY_GOALS,
        backstoryTokens: backstoryBudget(config),
        stateTokens: stateBudget(config),
        lessons: (view) => journal.lessonLines(view),
        grudges: () => (coloured ? feelingsNow() : []),
        dreaded: () => dreadedRaces([...journal.lessons(), ...(config.lineages[character.lineage?.trim() || "Squire"]?.lore ?? [])]),
        calibrate: (probs) => journal.calibrate(probs),
        strategy: steering,
        orders,
      }),
      tally,
      send: playSend,
      token: () => host.snapshot?.()?.token ?? null,
      now,
      log: host.log,
      status,
      onDecision: (record) => {
        evidence.decided(record, lastView);
        void logLoaded.then(() => logDecision(record));
        for (const listener of listeners) listener(record, lastTurn);
      },
      onCommand: (command, view) => evidence.command(command, view),
      onPlanEnd: (end) => {
        evidence.planEnded(end);
        void logLoaded.then(() => endDecision(end));
      },
      gauge: (view) => ({ turn: view.turn(), hp: view.player().hp, depth: view.player().depth }),
      epoch: () => driver?.epoch() ?? 0,
    }));
  }

  function startBrain(backend: Backend, cfg: SquireCfg, terrain: Terrain, rulesOnly = false): AgentController | null {
    const mark = host.controller?.markNondeterministic;
    if (!rulesOnly && mark === undefined) {
      host.log("This game cannot mark a save for model decisions. Squire chooses from its own offers.");
      rulesOnly = true;
    }
    if (!rulesOnly) mark?.call(host.controller);
    const persona = personaFor();
    brain = witnessed(createBrain<GoalDigest>({
      backend,
      rulesOnly,
      planner: createGoalPlanner({
        ...decisionPolicy,
        kills: () => Object.values(character.kills).reduce((sum, count) => sum + count, 0),
        now,
        decisionMemory,
        cfg,
        terrain,
        speedEnergy: turnEnergy,
        log: host.log,
        persona: () => (persona === null ? null : character.persona),
        backstoryTokens: backstoryBudget(config),
        stateTokens: stateBudget(config),
        confidenceFloor: () => confidenceFloor(backendFor(config) ?? backend),
        chaosMethod: config.chaosMethod,
        goalGate: () => config.goalGate,
        lessons: (view) => journal.lessonLines(view),
        grudges: () => feelingsNow(),
        flourishes: () => character.flourishes ?? emptyFlourishes(),
        familyFlourishes: () => familyNow()?.flourishRecord ?? null,
        dreaded: () => dreadedRaces([...journal.lessons(), ...(config.lineages[character.lineage?.trim() || "Squire"]?.lore ?? [])]),
        calibrate: (probs) => journal.calibrate(probs),
        strategy: steering,
        townCall: () => strategy.townCall(),
        purchaseOrder: () => strategy.purchaseOrder(),
        orders,
        birthOptions: () => host.options?.get().entries ?? [],
      }),
      tally,
      send: playSend,
      token: () => host.snapshot?.()?.token ?? null,
      now,
      log: host.log,
      status: (label, reason) => host.controller?.setStatus(reason === undefined ? { label } : { label, reason }),
      onDecision: (record) => {
        evidence.decided(record, lastView);
        void logLoaded.then(() => logDecision(record));
        for (const listener of listeners) listener(record, lastTurn);
      },
      onCommand: (command, view) => evidence.command(command, view),
      onPlanEnd: (end) => {
        evidence.planEnded(end);
        void logLoaded.then(() => endDecision(end));
      },
      gauge: (view) => ({ turn: view.turn(), hp: view.player().hp, depth: view.player().depth }),
      epoch: () => driver?.epoch() ?? 0,
    }));
    modelReady = !rulesOnly;
    host.log(rulesOnly ? "Squire has the keyboard and chooses from its current fight and travel offers." : `Squire has the keyboard and asks ${backend.label} what to do${persona === null ? "" : `, playing as ${persona.name}`}`);
    return brain.controller;
  }

  /* The logged decision whose plan is still running. */
  let openDecision: string | null = null;

  function endDecision(end: PlanEnd): void {
    if (openDecision === null) return;
    log.attachOutcome(openDecision, outcomeLine(end), end);
    openDecision = null;
    void log.flush();
  }

  function logDecision(record: DecisionRecord<GoalDigest>): void {
    const goal = record.answers["goal"];
    const trace = record.context.trace;
    const id = log.append({
      at: now(),
      turn: lastTurn,
      trigger: record.reflex === undefined ? "decision" : "reflex",
      backend: record.backend,
      question: "goal",
      choice: trace?.pick ?? (goal?.type === "choice" ? goal.choice : ""),
      /* No model answered a reflex, so there is no confidence to log or calibrate. */
      confidence: goal?.type === "choice" && record.reflex === undefined ? goal.confidence : null,
      probs: goal?.type === "choice" && record.reflex === undefined ? goal.probabilities : null,
      ...(record.reflex === undefined ? {} : { reflex: record.reflex }),
      ...(record.context.fallback === undefined ? {} : { fallback: record.context.fallback }),
      ...tacticalLog(record.context.pack, record.context.loop),
      ...chaosEntry(record.context.chaos),
      ...(record.context.regret === undefined ? {} : { regret: { ...record.context.regret } }),
      state: record.request.state,
      ...(record.context.requestTokens === undefined ? {} : { requestTokens: record.context.requestTokens }),
      ...(() => {
        const selected = record.context.offers.find((offer) => offer.goal === (record.context.fallback ?? trace?.pick ?? (goal?.type === "choice" ? goal.choice : "")));
        return { ...(selected?.action === undefined ? {} : { action: selected.action }), ...(selected?.forecast === undefined ? {} : { forecast: selected.forecast }) };
      })(),
      ...(record.context.stateHash === undefined ? {} : { stateHash: record.context.stateHash }),
      ...(record.context.stateHash === undefined || record.reflex !== undefined ? {} : { answerKey: record.context.answerKey ?? answerKeyOf(record.model, record.context.stateHash) }),
      options: record.context.offers.map((o) => o.goal),
      plan: record.outcome,
      latencyMs: record.latencyMs,
      ...(record.server === undefined ? {} : { server: record.server }),
      inputTokens: record.usage.inputTokens,
      outputTokens: record.usage.outputTokens,
      estimatedTokens: record.usage.estimated,
      ...(trace === undefined
        ? {}
        : {
            persona: {
              best: trace.advice,
              inCharacter: trace.inCharacter === null ? "" : (Object.entries(trace.inCharacter).sort((a, b) => b[1] - a[1])[0]?.[0] ?? ""),
              blended: trace.pick,
              strength: trace.strength,
              removed: trace.removed.length > 0,
            },
          }),
    });
    openDecision = id;
    if (record.reflex === undefined) void shadow.record(record, Number(id.slice(id.lastIndexOf("/") + 1)), config.backend === "jev" && config.layaShadow.enabled, config.layaShadow.url, config.layaShadow.fallbacks, record.context.layers);
    const logged = log.records().find((r) => r.id === id);
    if (logged !== undefined && lastView !== null) journal.decided(logged, lastView);
    if (record.reflex === undefined) unsavedSpend += 1;
    if (unsavedSpend >= 20) persistSpend();
    void log.flush();
  }

  function persistSpend(): void {
    unsavedSpend = 0;
    const t = now();
    const d = new Date(t);
    const day = `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    self.saveConfig({ ...config, spend: { day, usd: tally.todayUsd(t) } });
  }

  const finishedRuns = new Set<string>();
  const ignoredRuns = new Set<string>();
  host.character?.onRunEnd?.((report) => {
    void finishRun(report);
  });

  /** End the session at the run's last moment. The report comes before any controller call could show it. */
  function endRun(report: RunReportLike): Promise<void> | null {
    const before = lastView;
    const finish = (seen: FinalView | null): void => endSession(report.outcome === "death" ? "death" : report.outcome === "winner" ? "victory" : "quit", report.cause, runEnding(report, seen, before));
    if (host.readFinal === undefined || handedOver || evidence.session() === null) { finish(null); return null; }
    return host.readFinal().then(finish, () => finish(null));
  }

  async function finishRun(report: RunReportLike): Promise<void> {
    const identity = host.character?.key() ?? null;
    const signature = JSON.stringify([report.key ?? character.runId, report.turn, report.endedAt, report.outcome]);
    const mismatch = report.key != null && identity !== null && report.key !== identity || report.key == null && lastView !== null && !lastView.player().dead &&
      (report.turn < lastView.turn() || report.race !== lastView.player().race || report.cls !== lastView.player().cls);
    const reason = mismatch ? "character-key-mismatch" : finishedRuns.has(signature) ? "duplicate" : null;
    if (reason !== null) {
      const ignored = `${signature}:${reason}`;
      if (!ignoredRuns.has(ignored)) {
        ignoredRuns.add(ignored);
        writeRecord(host.log, { event: "run-end-ignored", id: signature, key: report.key ?? null, turn: report.turn, reason });
      }
      return;
    }
    finishedRuns.add(signature);
    writeRecord(host.log, { event: "character-end", id: signature, key: report.key ?? identity, turn: report.turn, depth: report.depth, outcome: report.outcome });
    if (report.outcome === "death") brain?.death?.(lastView ?? undefined);
    ending = endRun(report);
    const passable = passableAims(strategy.ranked());
    strategy.reset();
    const creeds = orders.creeds();
    orders.reset();
    channel.reset();
    persistSpend();
    if (ending !== null) await ending;
    const blamed = report.outcome === "death" ? await journal.died(log.records(), report.cause, lastView) : null;
    await log.flush();
    if (identity !== null && host.character?.key() !== identity) return;
    const persona = character.persona ?? activePersona(config) ?? defaultPersona();
    /* A character can die nameless; its line still needs a name to be found by. */
    /* A blank lineage, saved by an earlier version, falls back like a missing one. */
    const lineageName = character.lineage?.trim() || (report.name.trim() === "" ? "Squire" : report.name);
    const lineage = config.lineages[lineageName];
    try {
      const storedApprentice = await store.get("squire/apprentice") as Apprentice | undefined;
      summary = buildRunSummary({
        report,
        runLog: journal.runLog(),
        decisions: log.records(),
        tally,
        persona,
        lessonsLearned: journal.lessons().map((l) => l.line),
        lessonsInherited: (lineage?.lore ?? []).map((l) => l.line),
        lineageNames: (lineage?.ancestors ?? []).map((a) => a.name),
        calibration: {},
        ...(blamed === null ? {} : { blamedDecisionId: blamed }),
        chronicleHighlights: journal.chronicle().slice(-5),
        ...(storedApprentice === undefined ? {} : { apprentice: storedApprentice }),
      });
      await store.set(`squire/reports/${character.runId}`, summary);
    } catch (error) {
      host.log(`Squire could not build this run's report: ${String(error)}`);
    }
    if (report.outcome === "death" && character.persona !== null) {
      const died = { depth: report.maxDepth, cause: report.cause, turn: report.turn };
      const last = log.records().at(-1);
      const epitaph = epitaphFor(persona, { name: report.name.trim() || persona.name, generation: lineage?.generation ?? 1, cause: report.cause, depth: report.depth, level: report.level, action: last?.choice ?? "unknown" });
      if (epitaph !== null) host.log(epitaph.line);
      const next = { ...withAncestor(lineage, report.name, report.race, report.cls, died, journal.lessons(), lastView?.monsters() ?? []), deepest: report.maxDepth, turns: report.turn, epitaphs: [...(lineage?.epitaphs ?? []), ...(epitaph === null ? [] : [epitaph])].slice(-12), creeds, ...(passable.length > 0 ? { aims: passable } : {}), experience: character.experience ?? [],
        flourishRecord: familyAfterDeath(lineage?.flourishRecord ?? emptyFamilyFlourishes(), character.flourishes ?? emptyFlourishes(), lastView, persona) };
      if (!character.lineage?.trim()) self.saveCharacter({ ...character, lineage: lineageName });
      self.saveConfig({
        ...config,
        lineages: { ...config.lineages, [lineageName]: next },
        pendingHeir: brain !== null && config.rollOn !== "wait" ? { lineage: lineageName, parent: character.persona } : config.pendingHeir,
      });
    }
    await sendTelemetry();
    await rollOn(report);
  }

  async function sendTelemetry(): Promise<void> {
    const level = config.telemetry.level;
    if (level === "off" || config.telemetry.endpoint === "" || host.net === undefined || summary === null) return;
    try {
      const batches = buildBatches(
        {
          installId: await installId(store),
          runId: character.runId,
          seq: 0,
          modVersion: MOD_VERSION,
          gameVersion: "unknown",
          summary: summaryForTelemetry(summary),
          decisions: log.records(),
          ...(level === "full" ? { extra: { chronicle: journal.chronicle() } } : {}),
          ...(level === "full" && config.telemetry.backstoryConsent && character.persona !== null
            ? { backstory: character.persona.backstory, backstoryConsent: true }
            : {}),
        },
        level,
      );
      const sender = createSender({ net: host.net, store, endpoint: config.telemetry.endpoint, now, log: host.log });
      for (const batch of batches) await sender.send(batch);
    } catch (error) {
      host.log(`Squire could not build this run's telemetry, so none was sent: ${String(error)}`);
    }
  }

  async function rollOn(report: RunReportLike): Promise<void> {
    if (report.outcome !== "death" || config.rollOn === "wait" || brain === null) return;
    const create = host.saves?.create;
    /* When no new character is coming, nothing Squire armed for one may be left
     * behind: a later character the player makes by hand is not an heir, and its
     * birth screens are the player's. */
    const abandon = (why: string | null) => {
      takeRollOn(sessionMarks(), now());
      if (config.pendingHeir !== null) self.saveConfig({ ...config, pendingHeir: null });
      if (why !== null) host.log(`Squire could not start the next character: ${why}`);
    };
    if (create === undefined) {
      abandon(null);
      return;
    }
    const like = config.rollOn === "like" ? report.birth : undefined;
    markRollOn(sessionMarks(), now());
    try {
      const result = await create.call(host.saves, like === undefined ? { resumeAutoplayer: true } : { like, resumeAutoplayer: true });
      if (!result.ok) abandon(result.reason ?? "the game refused");
    } catch (error) {
      abandon(String(error));
    }
  }

  return self;
}
