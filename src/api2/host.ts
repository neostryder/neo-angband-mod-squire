/**
 * What Squire's runtime reads from the game, built over the API 2 object.
 *
 * Squire's code is written against a small set of host members: stored
 * preferences and character data, the controller's status line, the run-end
 * report, the model server's net, the panel API and the world as an AgentView.
 * Under API 2 every one of them is an asynchronous call that answers with a
 * result, and the runtime wants a plain value now. The bridge keeps a copy of
 * each value it reads, fills the copies before the mod does any work (`prime`),
 * and writes a change through to the store as it is made. The world is read
 * fresh for each decision and kept for the handlers that need "the game as the
 * player last saw it" at once.
 */

import type { Api2CombatEvent, Api2CreateCharacter, Api2CommandEvent, Api2Driver, Api2InputState, Api2HealEvent, Api2RunEndEvent, JsonValue, ModApi2 } from "@rpgm-tools/neo-angband-mod-sdk";
import type { ModNet, RunReport } from "@rpgm-tools/neo-angband-core";
import type { AgentView } from "../host-adapter.js";
import type { FinalView } from "../decision/evidence.js";
import { viewFinal, viewWorld, watchMessages, type MessageFeed } from "../host-adapter-api2.js";
import { createEncounterCapture, type EncounterFrame } from "../journal.js";
import { netFromApi2 } from "./net.js";

type Panels = NonNullable<NonNullable<ModApi2["presentation"]>["panels"]>;

/** How long an ending waits for the game's last reading. */
export const FINAL_READ_MS = 1_000;

/** One birth option, as the brain reads it. */
export interface HostBirthOption {
  readonly name: string;
  readonly value: boolean;
}

export interface BirthChoices {
  readonly races: readonly string[];
  readonly classes: readonly string[];
  readonly options: readonly string[];
}

/** What `saves.create` is asked to make. */
export type HostCreateCharacter = Api2CreateCharacter;

/** The members of the bridge that the runtime, the panel and the lessons use. */
export interface Api2Host {
  readonly log: (message: string) => void;
  readonly flags: Readonly<Record<string, boolean>>;
  readonly settings: { get(id: string): number | undefined };
  readonly prefs: { get(): unknown; set(value: unknown): void };
  readonly characterStore: { get(): unknown; set(value: unknown): void };
  readonly controller: {
    setStatus(status: { readonly label?: string; readonly reason?: string }): void;
    markNondeterministic(): void;
    release(reason: string): void;
  };
  readonly saves: { create(options: HostCreateCharacter): Promise<{ readonly ok: boolean; readonly reason?: string }> } | undefined;
  readonly character: { key(): string | null; onRunEnd(listener: (report: RunReport) => void): void };
  readonly net: ModNet | undefined;
  readonly snapshot: () => Api2InputState | null;
  readonly options: { get(): { readonly entries: readonly HostBirthOption[] } };
  readonly birthChoices: () => Promise<BirthChoices | null>;
  readonly controllerArmed: boolean;
  readonly ui: Pick<Panels, "openPanel" | "registerPanelKind"> | undefined;
  readonly events: {
    on(name: "combat-outcome", listener: (payload: Api2CombatEvent) => void): void;
    on(name: "player-command", listener: (payload: Api2CommandEvent) => void): void;
  };
  /** The game as it was last read: at the last decision, or the last `readWorld`. */
  readonly viewNow: () => AgentView | null;
  /** Read the game now. Null while the game has no character to show. */
  readonly readWorld: () => Promise<AgentView | null>;
  /** The character as it is now, for a session that is ending. The read starts before this returns. Null when the game can't say. */
  readonly readFinal?: () => Promise<FinalView | null>;
  /** Hear when a controller gives the keyboard to the player, with the reading taken at that moment. */
  readonly onHandBack?: (listener: (final: Promise<FinalView | null>) => void) => void;
  readonly encounterFrames: () => readonly EncounterFrame[];
  readonly recordCommandResult?: (code: string, ok: boolean, turnAtSubmit: number) => void;
  /** Hear what the game said to each command sent for Squire. */
  readonly onCommandResult?: (listener: (code: string, ok: boolean, turnAtSubmit: number) => void) => void;
}

export interface Bridge {
  readonly host: Api2Host;
  /** Read every stored value and the character's key, so the synchronous reads answer. */
  prime(): Promise<void>;
  /** Read the world once, keep it for `viewNow`, and answer it. */
  readWorld(): Promise<AgentView | null>;
  /** Record the input wait the controller was called at. */
  setInput(input: Api2InputState): void;
  /** Whether the character carries the autoplayer mark, as of the last read. */
  autoplayed(): boolean;
  /** Whether the keyboard is Squire's right now, as of the last event. */
  driver(): Api2Driver | null;
  dispose(): Promise<void>;
}

const unit = (): void => undefined;

export function createBridge(mod: ModApi2): Bridge {
  const log = (message: string): void => mod.meta.log(message);
  let settings: Readonly<Record<string, number>> = {};
  let prefs: unknown = null;
  let character: unknown = null;
  let key: string | null = null;
  let birth: readonly HostBirthOption[] = [];
  let input: Api2InputState | null = null;
  let driver: Api2Driver | null = null;
  let autoplayed = false;
  let world: AgentView | null = null;
  let worldToken: string | null = null;
  let worldDirty = true;
  let worldVersion = 0;
  let feed: MessageFeed | null = null;
  const capture = createEncounterCapture();
  let combatEvents: Api2CombatEvent[] = [];
  const stops: (() => Promise<void>)[] = [];
  const handBackListeners: ((final: Promise<FinalView | null>) => void)[] = [];
  const resultListeners: ((code: string, ok: boolean, turnAtSubmit: number) => void)[] = [];
  let contentRecords = new Map<string, ReturnType<ModApi2["content"]["records"]>>();
  const content = { ...mod.content, records(file: string) {
    /* A composed table has no input revision. Failed reads can recover at the next wait. */
    const cache = contentRecords;
    const existing = cache.get(file);
    if (existing !== undefined) return existing;
    const pending = mod.content.records(file).then((result) => {
      if (!result.ok) cache.delete(file);
      return result;
    }, (error: unknown) => {
      cache.delete(file);
      throw error;
    });
    cache.set(file, pending);
    return pending;
  } };

  const kept = <T,>(call: Promise<{ readonly ok: boolean } & ({ readonly ok: true; readonly value: T } | object)>, onValue: (value: T) => void): Promise<void> =>
    call.then((result) => { if (result.ok) onValue((result as { value: T }).value); }, unit);

  const write = (slot: { set(value: JsonValue | null): Promise<{ readonly ok: boolean }> }, value: unknown, what: string): void => {
    void slot.set((value ?? null) as JsonValue | null).then((result) => { if (!result.ok) log(`Squire could not keep ${what}.`); }, () => log(`Squire could not keep ${what}.`));
  };

  const subscribe = <K extends "combat-outcome" | "player-command" | "heal" | "run-end" | "driver-changed">(
    name: K,
    listener: (payload: K extends "combat-outcome" ? Api2CombatEvent : K extends "player-command" ? Api2CommandEvent : K extends "heal" ? Api2HealEvent : K extends "run-end" ? Api2RunEndEvent : Api2Driver) => void,
  ): void => {
    const call = mod.events.on(name, listener as never);
    void call.then((result) => {
      if (!result.ok) { log(`Squire is not told about ${name}: ${result.message}`); return; }
      stops.push(async () => { await mod.events.off(result.value); });
    }, unit);
  };

  const refreshCharacter = async (): Promise<void> => {
    await Promise.all([
      kept(mod.view.character(), (value) => { key = value.key; }),
      kept(mod.view.options(), (value) => { birth = Object.entries(value.birth).map(([name, on]) => ({ name, value: on })); }),
      kept(mod.view.player(), (value) => { autoplayed = value.autoplayed; }),
    ]);
  };

  const readWorld = async (): Promise<AgentView | null> => {
    const token = input === null ? null : JSON.stringify(input.token);
    if (!worldDirty && world !== null && token !== null && token === worldToken) return world;
    const version = worldVersion;
    const read = await viewWorld({ view: mod.view, events: mod.events, content }, { ...(feed === null ? {} : { messages: feed }), capture: (frame, prepared) => capture.frame(frame, key, prepared) });
    if (read !== null) {
      const identity = key;
      const events = combatEvents;
      combatEvents = [];
      world = { ...read, characterKey: () => identity, combatEvents: () => events };
      worldToken = token;
      worldDirty = version !== worldVersion;
    }
    return read === null ? null : world;
  };

  const readFinal = async (): Promise<FinalView | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([viewFinal(mod), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), FINAL_READ_MS); })]);
    } catch {
      return null;
    } finally { clearTimeout(timer); }
  };

  const host: Api2Host = {
    log,
    flags: mod.meta.flags,
    settings: { get: (id) => settings[id] },
    prefs: { get: () => prefs, set: (value) => { prefs = value ?? null; write(mod.store.prefs, value, "its settings"); } },
    characterStore: { get: () => character, set: (value) => { character = value ?? null; write(mod.store.character, value, "this character's data"); } },
    controller: {
      setStatus: (status) => { void mod.act.controller.setStatus(status).catch(unit); },
      markNondeterministic: () => { void mod.act.controller.markNondeterministic().catch(unit); },
      release: (reason) => { void mod.act.controller.release(reason).catch(unit); },
    },
    saves: mod.manage === undefined ? undefined : {
      create: async (options) => {
        const result = await mod.manage!.saves.create(options);
        return result.ok ? { ok: true } : { ok: false, reason: result.message };
      },
    },
    character: {
      key: () => key,
      onRunEnd: (listener) => subscribe("run-end", (event) => { if (event.report !== null) listener(event.report); }),
    },
    net: mod.net === undefined ? undefined : netFromApi2(mod.net),
    snapshot: () => input,
    options: { get: () => ({ entries: birth }) },
    async birthChoices() {
      const [races, classes] = await Promise.all([content.records("p_race"), content.records("class")]);
      if (!races.ok || !classes.ok) return null;
      const names = (records: typeof races.value): string[] => records.flatMap(
        (record) => typeof record["name"] === "string" ? [record["name"]] : [],
      );
      return { races: names(races.value), classes: names(classes.value), options: birth.map(({ name }) => name) };
    },
    controllerArmed: mod.meta.controllerArmed,
    ui: mod.presentation?.panels,
    events: {
      on: ((name: "combat-outcome" | "player-command", listener: (payload: never) => void) => subscribe(name, listener as never)) as Api2Host["events"]["on"],
    },
    viewNow: () => world,
    readFinal,
    onHandBack: (listener) => { handBackListeners.push(listener); },
    encounterFrames: () => capture.frames(),
    recordCommandResult: (code, ok, turnAtSubmit) => {
      /* Store trades change stock and gold without spending a game turn. */
      worldDirty = true;
      worldVersion++;
      capture.event({ kind: "result", value: { code, ok, turnAtSubmit } });
      for (const listener of resultListeners) listener(code, ok, turnAtSubmit);
    },
    onCommandResult: (listener) => { resultListeners.push(listener); },
    readWorld: async () => {
      if (!worldDirty && world !== null && input !== null && JSON.stringify(input.token) === worldToken) return world;
      await refreshCharacter();
      return readWorld();
    },
  };

  return {
    host,
    async prime() {
      await Promise.all([
        kept(mod.meta.settings(), (value) => { settings = value; }),
        kept(mod.store.prefs.get(), (value) => { prefs = value; }),
        kept(mod.store.character.get(), (value) => { character = value; }),
        refreshCharacter(),
      ]);
      feed = await watchMessages(mod);
      stops.push(() => feed?.stop() ?? Promise.resolve());
      subscribe("driver-changed", (event) => {
        const gaveBack = driver?.kind === "controller" && event.kind === "player";
        driver = event;
        if (!gaveBack || handBackListeners.length === 0) return;
        /* The player's first command runs before a later read could answer. */
        const final = readFinal();
        for (const listener of handBackListeners) listener(final);
      });
      subscribe("player-command", (value) => { worldDirty = true; worldVersion++; capture.event({ kind: "command", value }); });
      subscribe("combat-outcome", (value) => { worldDirty = true; worldVersion++; combatEvents.push(value); capture.event({ kind: "combat", value }); });
      subscribe("heal", (value) => { worldDirty = true; worldVersion++; capture.event({ kind: "heal", value }); });
      subscribe("run-end", (value) => { worldDirty = true; worldVersion++; capture.event({ kind: "boundary", value: { report: value.report !== null } }); });
      await readWorld();
    },
    readWorld: host.readWorld,
    setInput(next) {
      if (input !== null && input.token.epoch !== next.token.epoch) contentRecords = new Map();
      input = next;
      driver = next.driver;
    },
    autoplayed: () => autoplayed,
    driver: () => driver,
    async dispose() {
      for (const stop of stops.splice(0)) await stop().catch(unit);
    },
  };
}
