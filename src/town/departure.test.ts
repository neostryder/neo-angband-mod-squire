import { describe, expect, it } from "vitest";
import type { StoreView } from "@rpgm-tools/neo-angband-core";
import { FEAT, itemNamed, world } from "../harness.js";
import { readPack } from "../brain/pack.js";
import { defaultPersona } from "../persona/persona.js";
import { archetype } from "../persona/persona.js";
import { basketNeeds, createDeparture, EARNING_TURNS, EARNING_TURNS_MAX, earningTurns } from "./departure.js";
import { supplyNeeds, type SupplyNeed } from "./needs.js";
import { shoppingList } from "./shop.js";

const PANTRY = ["5 Rations of Food", "2 Wooden Torches (5000 turns)"];
const alchemy: StoreView = { feat: FEAT.ALCHEMY, featName: "Alchemy Shop", isHome: false, owner: { name: "Mauser", purse: 10000 }, stock: [
  { ...itemNamed("a Potion of Cure Light Wounds", 0), index: 0, price: 20, number: 8 },
  { ...itemNamed("a Scroll of Phase Door", 0), index: 1, price: 18, number: 8 },
] };

describe("the town survival basket", () => {
  it("checks each requirement against entered stock and actual prices", () => {
    const w = world({ map: ["#####", "#@.A#", "#####"], player: { depth: 0, gold: 20 }, stores: [{ ...alchemy, stock: alchemy.stock.map((item) => ({ ...item, price: item.index === 0 ? 40 : 18 })) }] });
    const departure = createDeparture();
    expect(departure.supplyAffordable(w.view, "healing")).toBe(true);
    w.moveTo({ x: 3, y: 1 });
    departure.observe(w.view, w.terrain);
    expect(departure.supplyAffordable(w.view, "healing")).toBe(false);
    expect(departure.supplyAffordable(w.view, "phase")).toBe(true);
    w.setPlayer({ gold: 40 });
    expect(departure.supplyAffordable(w.view, "healing")).toBe(true);
  });
  it("uses only entered shop prices when deciding whether a reserve can be bought", () => {
    const w = world({ map: ["#####", "#@.A#", "#####"], player: { depth: 0, gold: 16 }, stores: [alchemy] });
    const departure = createDeparture();
    departure.observe(w.view, w.terrain);
    expect(departure.reserveAffordable(w.view)).toBe(true);
    w.moveTo({ x: 3, y: 1 });
    departure.observe(w.view, w.terrain);
    w.setPlayer({ depth: 1 });
    expect(departure.reserveAffordable(w.view)).toBe(false);
    w.setPlayer({ gold: 18 });
    expect(departure.reserveAffordable(w.view)).toBe(true);
    w.setPlayer({ gold: 0 });
    expect(departure.reserveAffordable(w.view)).toBe(false);
  });

  it("does not promise reserves from an entered shop with no stock", () => {
    const w = world({ map: ["#####", "#@.A#", "#####"], player: { depth: 0, gold: 100 }, stores: [{ ...alchemy, stock: [] }] });
    const departure = createDeparture();
    w.moveTo({ x: 3, y: 1 });
    departure.observe(w.view, w.terrain);
    expect(departure.reserveAffordable(w.view)).toBe(false);
  });
  it("retries an empty earning trip after the persona delay", () => {
    const w = world({ map: ["######", "#@..>#", "######"], player: { depth: 0, gold: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: PANTRY });
    const departure = createDeparture();
    departure.observe(w.view, w.terrain);
    departure.begin(w.view, null);
    w.setPlayer({ depth: 1 });
    departure.observe(w.view, w.terrain);
    w.setPlayer({ depth: 0 });
    expect(departure.status(w.view, w.terrain, null, new Set()).earning).toBe(false);
    w.advance(earningTurns(null));
    expect(departure.status(w.view, w.terrain, null, new Set()).earning).toBe(true);
  });

  it("includes offensive oil in the opening basket", () => {
    const w = world({ map: ["@"], player: { depth: 0, maxSp: 2 }, worn: ["a Wooden Torch (5000 turns)"], pack: PANTRY });
    const basket = basketNeeds(w.view, supplyNeeds(w.view, readPack(w.view), null));
    expect(basket.find((need) => need.kind === "oil")).toMatchObject({ want: 6, essential: true });
  });

  it("buys an affordable essential before earning and permits earning after that store is exhausted", () => {
    const w = world({ map: ["######", "#@A.>#", "######"], player: { depth: 0, gold: 20, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: [...PANTRY, "15 Flasks of Oil"], stores: [alchemy] });
    w.moveTo({ x: 2, y: 1 });
    const departure = createDeparture();
    expect(departure.status(w.view, w.terrain, null, new Set())).toMatchObject({ ready: false, earning: false });
    expect(departure.status(w.view, w.terrain, null, new Set([FEAT.ALCHEMY]))).toMatchObject({ earning: true });
    w.setPlayer({ gold: 5 });
    expect(departure.status(w.view, w.terrain, null, new Set([FEAT.ALCHEMY]))).toMatchObject({ ready: false, earning: true, target: 114 });
    departure.begin(w.view, 76);
    w.setPlayer({ depth: 1, gold: 75 });
    expect(departure.finished(w.view)).toBe(false);
    w.setPlayer({ gold: 76 });
    expect(departure.finished(w.view)).toBe(true);
  });
  /* The soak's Rogue, at 2 gold, took the up staircase it arrived on with one
   * command, 161 times in ten minutes. */
  it("runs a trip whose gold goal was already met on the turn limit", () => {
    const w = world({ map: ["######", "#@..>#", "######"], player: { depth: 0, gold: 2, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: PANTRY });
    const departure = createDeparture();
    departure.begin(w.view, 0);
    w.setPlayer({ depth: 1 });
    departure.observe(w.view, w.terrain);
    expect(departure.finished(w.view)).toBe(false);
    w.advance(1000);
    expect(departure.finished(w.view)).toBe(true);
  });

  it("sends the trip after an empty one farther out, for the whole of that trip", () => {
    const w = world({ map: ["######", "#@..>#", "######"], player: { depth: 0, gold: 13, light: 0 }, worn: ["a Wooden Torch (5000 turns)"], pack: PANTRY });
    const departure = createDeparture();
    departure.observe(w.view, w.terrain);
    departure.begin(w.view, 76);
    expect(departure.cameBackEmpty(w.view)).toBe(false);
    w.setPlayer({ depth: 1 });
    departure.observe(w.view, w.terrain);
    w.setPlayer({ depth: 0 });
    departure.observe(w.view, w.terrain);
    expect(departure.cameBackEmpty(w.view)).toBe(true);
    departure.begin(w.view, 76);
    w.setPlayer({ depth: 1, gold: 20 });
    departure.observe(w.view, w.terrain);
    expect(departure.cameBackEmpty(w.view)).toBe(true);
    w.setPlayer({ depth: 0 });
    departure.observe(w.view, w.terrain);
    expect(departure.cameBackEmpty(w.view)).toBe(false);
  });

  it("buys a first Phase Door before discretionary potion top-ups when only 18 gold remains", () => {
    const w = world({ map: ["@"], player: { depth: 0, gold: 18 }, pack: ["a Potion of Cure Light Wounds", ...PANTRY] });
    const needs = basketNeeds(w.view, supplyNeeds(w.view, readPack(w.view), null));
    expect(shoppingList(needs, alchemy, 18, null)).toMatchObject([{ kind: "phase", quantity: 1, index: 1 }]);
  });

  it("buys the cheapest essential before optional oil or savings", () => {
    const needs: SupplyNeed[] = [
      { kind: "food", name: "Ration of Food", have: 0, want: 5, essential: true },
      { kind: "light", name: "Wooden Torch", have: 0, want: 2, essential: true },
      { kind: "oil", name: "Flask of Oil", have: 0, want: 10 },
    ];
    const general: StoreView = { ...alchemy, feat: FEAT.GENERAL, featName: "General Store", stock: [
      { ...itemNamed("a Ration of Food", 0), index: 0, price: 3, number: 10 },
      { ...itemNamed("a Wooden Torch", 0), index: 1, price: 2, number: 10 },
      { ...itemNamed("a Flask of Oil", 0), index: 2, price: 3, number: 10 },
    ] };
    const persona = defaultPersona();
    persona.sliders.savings = 100;
    expect(shoppingList(needs, general, 10, persona).map((purchase) => purchase.kind)).toEqual(["light", "food"]);
  });

  it("keeps the remaining opening cures, Phase and oil eligible across stores", () => {
    const w = world({ map: ["@"], player: { depth: 0 }, pack: ["2 Potions of Cure Light Wounds", "2 Scrolls of Phase Door"] });
    const basket = basketNeeds(w.view, supplyNeeds(w.view, readPack(w.view), null));
    expect(shoppingList(basket, alchemy, 100, null).map((purchase) => purchase.kind)).toEqual(["phase", "healing"]);
    expect(basket.find((need) => need.kind === "oil")).toMatchObject({ essential: true });
  });
});

describe("how long an earning trip runs", () => {
  it("grows with drive and shrinks with a taste for town", () => {
    expect(earningTurns(null)).toBe(EARNING_TURNS);
    expect(earningTurns(archetype("tourist"))).toBeLessThan(earningTurns(defaultPersona()));
    expect(earningTurns(defaultPersona())).toBeLessThan(earningTurns(archetype("berserker")));
    expect(earningTurns(archetype("berserker"))).toBeLessThanOrEqual(EARNING_TURNS_MAX);
  });
});

it("keeps entered prices after an empty refresh instead of treating the shop as unknown", () => {
  const w = world({ map: ["######", "#@A.>#", "######"], player: { depth: 0, gold: 16 }, worn: ["a Wooden Torch (5000 turns)"], pack: [...PANTRY, "15 Flasks of Oil"], stores: [alchemy] });
  const departure = createDeparture();
  w.moveTo({ x: 2, y: 1 });
  expect(departure.status(w.view, w.terrain, null, new Set([FEAT.ALCHEMY]))).toMatchObject({ earning: true, target: 114 });
  w.moveTo({ x: 4, y: 1 });
  departure.observe(w.view, w.terrain);
  w.advance(10);
  w.setPlayer({ depth: 1 });
  departure.observe(w.view, w.terrain);
  w.advance(10);
  w.setPlayer({ depth: 0 });
  expect(departure.status(w.view, w.terrain, null, new Set())).toMatchObject({ earning: true, target: 114 });
  w.setPlayer({ gold: 18 });
  expect(departure.status(w.view, w.terrain, null, new Set()).earning).toBe(false);
});

it("does not scout an unknown shop when no needed item meets its minimum price", () => {
  const w = world({ map: ["######", "#@A.>#", "######"], player: { depth: 0, gold: 2 }, worn: ["a Wooden Torch (5000 turns)"], pack: PANTRY });
  expect(createDeparture().status(w.view, w.terrain, null, new Set()).earning).toBe(true);
});
