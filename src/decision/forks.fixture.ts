/**
 * The situations the first slice is judged on, from town to dungeon level 4.
 *
 * Each fork is a world two characters could reasonably play differently, or one
 * where the earlier policy left a single option or none. Every variant of a
 * policy, persona or recorded answer starts from the same world.
 */

import { suppliedWorld, world, type World, type WorldSpec } from "../harness.js";

const RATIONS = "5 Rations of Food";
const TORCHES = "2 Wooden Torches (5000 turns)";
const CURES = "3 Potions of Cure Light Wounds";
const PHASES = "3 Scrolls of Phase Door";
const LIT = "a Wooden Torch (5000 turns)";
const BOW = "a Long Bow (x3) (+0,+0)";
const DAGGER = "a Dagger (1d4) (+0,+0)";

const ROOM = [
  "####################",
  "#,.................#",
  "#..................#",
  "#<.......@........>#",
  "#..................#",
  "#..................#",
  "####################",
];

/** Two frontiers and no staircase down in sight. */
const HALLS = [
  "#####################",
  "#...................#",
  "#<......@..........,,",
  "#...................#",
  "#########.###########",
  "        #.#          ",
  "        #,#          ",
];

/** Known floor on both sides of a gap the character has not seen across. */
const SPLIT = [
  "###########   ######",
  "#<...@....,   ....>#",
  "###########   ######",
];

const ranger: NonNullable<WorldSpec["player"]> = { cls: "Ranger", race: "Dunadan" };
const mage: NonNullable<WorldSpec["player"]> = { cls: "Mage", race: "High-Elf" };
const missile = [{ name: "Magic Missile", sidx: 0, mana: 1, fail: 25 }];

export type ForkId = "town" | "town-short" | "dl1-fight" | "dl1-explore" | "dl2-engagement" | "dl3-exposed" | "dl3-unknown" | "dl3-stock" | "dl4-progress";

export const FORKS: Readonly<Record<ForkId, () => World>> = {
  town: () => world({ map: ["###########", "#G...@...>#", "#....A....#", "###########"], player: { ...ranger, depth: 0, maxDepth: 0, level: 1, maxLevel: 1, exp: 0, hp: 18, maxHp: 18, gold: 60 }, pack: [RATIONS, TORCHES, CURES, PHASES], quiver: ["40 Arrows"], worn: [BOW, DAGGER, LIT] }),
  "town-short": () => world({ map: ["###########", "#G...@...>#", "#....A....#", "###########"], player: { ...ranger, depth: 0, maxDepth: 1, level: 3, maxLevel: 3, hp: 28, maxHp: 28, gold: 150 }, pack: ["2 Rations of Food", TORCHES, "a Potion of Cure Light Wounds"], quiver: ["12 Arrows"], worn: [BOW, DAGGER, LIT] }),
  "dl1-fight": () => suppliedWorld({ map: ROOM, player: { ...ranger, depth: 1, level: 3, maxLevel: 3, hp: 26, maxHp: 30 }, quiver: ["40 Arrows"], worn: [BOW, DAGGER], monsters: [{ id: 1, race: "jackal", level: 1, speed: 110, hp: 8, maxHp: 8, grid: { x: 13, y: 3 } }], monsterRecall: () => "It can bite to hurt (1d3)." }),
  "dl1-explore": () => suppliedWorld({ map: HALLS, player: { ...ranger, depth: 1, level: 3, maxLevel: 3, hp: 24, maxHp: 30 }, quiver: ["40 Arrows"], worn: [BOW, DAGGER] }),
  "dl2-engagement": () => suppliedWorld({ map: ROOM, player: { ...ranger, depth: 2, maxDepth: 2, level: 6, maxLevel: 6, hp: 44, maxHp: 50 }, quiver: ["30 Arrows"], worn: [BOW, DAGGER], monsters: [{ id: 2, race: "cave spider", level: 2, speed: 120, hp: 3, maxHp: 3, grid: { x: 14, y: 3 } }], monsterRecall: () => "It can bite to hurt (1d4)." }),
  /* A mage with a known staircase and a creature near the way to it. The danger passes; the route does not go away. */
  "dl3-exposed": () => suppliedWorld({ map: ROOM, player: { ...mage, depth: 3, maxDepth: 3, level: 9, maxLevel: 9, hp: 30, maxHp: 34, sp: 10, maxSp: 12 }, pack: ["5 Flasks of Oil"], worn: [DAGGER], spells: missile, monsters: [{ id: 3, race: "soldier ant", level: 3, speed: 110, hp: 8, maxHp: 8, grid: { x: 14, y: 5 } }], monsterRecall: () => "It can bite to hurt (1d8)." }),
  /* The same mage with a staircase on the map and no known floor leading to it. */
  "dl3-unknown": () => suppliedWorld({ map: SPLIT, player: { ...mage, depth: 3, maxDepth: 3, level: 9, maxLevel: 9, hp: 34, maxHp: 34, sp: 12, maxSp: 12 }, pack: ["5 Flasks of Oil"], worn: [DAGGER], spells: missile }),
  /* A clear walk to the stairs, few arrows left and no money to replace them. */
  "dl3-stock": () => suppliedWorld({ map: ROOM, player: { ...ranger, depth: 3, maxDepth: 3, level: 9, maxLevel: 9, hp: 60, maxHp: 60, gold: 0 }, quiver: ["2 Arrows"], worn: [BOW, DAGGER] }),
  "dl4-progress": () => suppliedWorld({ map: ROOM, player: { ...ranger, depth: 4, maxDepth: 4, level: 12, maxLevel: 12, hp: 88, maxHp: 90, gold: 40 }, quiver: ["40 Arrows"], worn: [BOW, DAGGER] }),
};
