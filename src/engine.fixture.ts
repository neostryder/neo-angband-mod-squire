/**
 * The real game engine without a screen, so a test can play Squire against generated Angband levels.
 *
 * The harness in harness.ts describes a small known world by hand. A described world cannot show that a chosen command is one the game accepts or that a staircase leads anywhere, and the DL1 to DL4 tests need both.
 */

import { LOOP_STATUS, installController, runGameLoop, startGame, type AgentSession, type GamePack, type StartedGame } from "@rpgm-tools/neo-angband-core";
import { loadPackFile, loadPackRecords } from "@rpgm-tools/neo-angband-content/pack";
import type { AgentController } from "./host-adapter.js";
import { terrainFromRecords, terrainRecords, type Terrain } from "./terrain.js";

let cached: GamePack | null = null;

export function gamePack(): GamePack {
  if (cached !== null) return cached;
  const r = (name: string): never => loadPackRecords(name) as never;
  const whole = (name: string): never => loadPackFile(name) as never;
  cached = {
    constants: whole("constants"),
    terrain: r("terrain"),
    roomTemplates: r("room_template"),
    vaults: r("vault"),
    dungeonProfiles: r("dungeon_profile"),
    chestTraps: r("chest_trap"),
    world: r("world"),
    obj: { objectBase: whole("object_base"), object: whole("object"), egoItem: whole("ego_item"), artifact: whole("artifact"), curse: whole("curse"), brand: whole("brand"), slay: whole("slay"), activation: whole("activation"), objectProperty: whole("object_property"), flavor: whole("flavor") } as never,
    mon: { pain: r("pain"), blowMethods: r("blow_methods"), blowEffects: r("blow_effects"), monsterSpells: r("monster_spell"), monsterBases: r("monster_base"), monsters: r("monster"), summons: r("summon"), pits: r("pit") },
    projection: r("projection"),
    trap: r("trap"),
    monsterSpells: r("monster_spell"),
    names: r("names"),
    store: r("store"),
    quest: r("quest"),
    uiKnowledge: r("ui_knowledge"),
    hints: r("hints"),
    player: { races: r("p_race"), classes: r("class"), properties: r("player_property"), timed: r("player_timed"), shapes: r("shape"), bodies: r("body"), history: r("history"), realms: r("realm") },
  };
  return cached;
}

export interface EngineRun {
  readonly game: StartedGame;
  readonly session: AgentSession;
  readonly terrain: Terrain;
  /** Run until the controller has nothing to submit, the character dies or a level change is carried out. */
  pump(): "input" | "dead" | "level";
}

export function engineRun(options: { readonly seed: number; readonly depth?: number; readonly raceName?: string; readonly className?: string }, controller: AgentController): EngineRun {
  const game = startGame(gamePack(), { seed: options.seed, depth: options.depth ?? 0, raceName: options.raceName ?? "Dunadan", className: options.className ?? "Ranger" });
  const session = installController(game.state, controller);
  return {
    game,
    session,
    terrain: terrainFromRecords(terrainRecords(loadPackRecords("terrain"))),
    pump() {
      const status = runGameLoop(game.state, game.registry);
      if (status === LOOP_STATUS.DEAD) return "dead";
      if (status !== LOOP_STATUS.LEVEL_CHANGE) return "input";
      game.changeLevel(game.state.targetDepth ?? 0);
      game.state.generateLevel = false;
      return "level";
    },
  };
}