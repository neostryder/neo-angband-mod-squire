/** Town errands walk remembered streets and inspect stock only while inside. */

import type { AgentView, ItemView } from "../host-adapter.js";
import type { Plan } from "../brain/brain.js";
import { carriedStacks, readPack } from "../brain/pack.js";
import { PACK_LIMIT } from "../brain/items.js";
import { key, type Loc } from "../grid.js";
import { flowFrom, stepDown } from "../flow.js";
import { frontiers, isWalkable } from "../map.js";
import { newProgress } from "../progress.js";
import { defaultCfg } from "../settings.js";
import type { Terrain } from "../terrain.js";
import { travelTo } from "../travel.js";
import type { Persona } from "../persona/persona.js";
import { affordable, type Aim } from "../strategy/aims.js";
import { missingEssentials } from "../strategy/readiness.js";
import { aimPurchase, aimStores, unaimedUpgradePurchase } from "./aims-shop.js";
import { matchesSupplyName, PRICE_FLOOR, shownName, supplyNeeds } from "./needs.js";
import { basketNeeds } from "./departure.js";
import { homeSpares, homeWithdrawal, saleFits, sellList, shoppingList, storesFor } from "./shop.js";
import { emptyFlourishes, trophyHandles, type Flourishes } from "../learning/family-ways.js";
import { stockConfidence, wareName, type StoreMemory } from "./memory.js";
import { writeRecord } from "../memory/log.js";
import { createHomeMemory, type HomeStock } from "./home.js";
import type { Steering } from "../strategy/steer.js";
import type { PurchaseKind } from "../strategy/judgment.js";

export interface ShopEntrance extends Loc {
  readonly feat: number;
  readonly name: string;
}

export const UNNAMED_SHOP = "Shop";

/** Stores with a buy list, which get a sale before the Black Market does. */
const SPECIALISTS: readonly string[] = ["General Store", "Alchemy Shop", "Weapon Smiths", "Armoury", "Bookseller", "Magic Shop"];

/** Only remembered shop grids can be planned toward. */
export function shopEntrances(view: AgentView, terrain: Terrain): ShopEntrance[] {
  const bounds = view.mapBounds();
  const found: ShopEntrance[] = [];
  for (let y = 0; y < bounds.height; y++) {
    for (let x = 0; x < bounds.width; x++) {
      const cell = view.cell(x, y);
      if (cell === null || !cell.known || !terrain.isShopEntrance(cell.feat)) continue;
      const name = terrain.shopName(cell.feat);
      /* A shop terrain.txt does not have, such as one a mod adds, is named
       * "Shop": its buy list is unknown, so it is never taken for the home
       * and is visited only to learn its stock. */
      if (name === null && cell.feat !== 0 && !found.some((entry) => entry.feat === cell.feat)) found.push({ x, y, feat: cell.feat, name: UNNAMED_SHOP });
      else if (name !== null) found.push({ x, y, feat: cell.feat, name });
    }
  }
  return found;
}

/** Visible needs, affordable aims and mapped entrances determine where to walk, without stores(). */
export function neededEntrances(view: AgentView, terrain: Terrain, persona: Persona | null, visited: ReadonlySet<number> = new Set(), aims: readonly Aim[] = [], flourishes: Flourishes = emptyFlourishes(), memories?: readonly StoreMemory[], home?: HomeStock): ShopEntrance[] {
  if (view.player().depth !== 0) return [];
  const pack = readPack(view);
  const needs = basketNeeds(view, supplyNeeds(view, pack, persona, flourishes.darkLesson), persona);
  const sales = sellList(pack, view, persona, trophyHandles(flourishes, view, persona), flourishes.darkLesson);
  const gold = view.player().gold;
  const ready = missingEssentials(view, persona).length === 0;
  return shopEntrances(view, terrain).filter((entrance) => {
    if (visited.has(entrance.feat)) return false;
    if (entrance.name === "Home") {
      /* The home is the first stop when it can fill a basket need, when the
       * pack can shed a spare, or when it has never been seen and must be
       * learned. */
      if (home === undefined) return false;
      const covers = homeWithdrawal(home, needs).length > 0;
      const spares = homeSpares(view, persona, flourishes.darkLesson).length > 0;
      return covers || spares || !home.entered;
    }
    const memory = memories?.find((entry) => entry.feat === entrance.feat && stockConfidence(entry, view.turn()) > 0);
    const buying = needs.some((need) => {
      if (need.have >= need.want || !storesFor(need.kind).includes(entrance.name)) return false;
      const prices = memory?.stock.filter((item) => item.count > 0 && matchesSupplyName(item.name, need.name)).map((item) => item.price);
      return (prices === undefined ? PRICE_FLOOR[need.kind] : Math.min(...prices)) <= gold;
    });
    const aiming = aims.some((aim) => (affordable(aim, gold) || gold > 0 && aim.how === "hunt" && (aim.kind === "free-action" || aim.kind === "see-invisible")) && (aim.stock === undefined ? aimStores(aim).includes(entrance.name) : aim.stock.feat === entrance.feat));
    const exploring = memories !== undefined && memory === undefined && (ready || needs.some((need) => need.have < need.want && gold >= PRICE_FLOOR[need.kind] && storesFor(need.kind).includes(entrance.name)));
    /* The Black Market buys anything, so it is a trip only for what no other store takes. */
    const selling = entrance.name === "Black Market"
      ? sales.some((sale) => !SPECIALISTS.some((shop) => saleFits(sale.tval, shop)))
      : sales.some((sale) => saleFits(sale.tval, entrance.name));
    return buying || aiming || exploring || selling;
  }).sort((a, b) => {
    const rank = (shop: ShopEntrance): number => {
      if (shop.name === "Home") return -1;
      const prices = needs.filter((need) => need.have < need.want && need.essential && storesFor(need.kind).includes(shop.name)).map((need) => {
        const memory = memories?.find((entry) => entry.feat === shop.feat && stockConfidence(entry, view.turn()) > 0);
        return memory === undefined ? PRICE_FLOOR[need.kind] : Math.min(...memory.stock.filter((item) => item.count > 0 && matchesSupplyName(item.name, need.name)).map((item) => item.price));
      });
      return Math.min(...prices, shop.name === "Black Market" ? 10000 : 1000);
    };
    return rank(a) - rank(b);
  });
}

/** Turns a town trip waits for a creature to clear the only way to a shop before skipping that shop for the visit. */
const BLOCKED_WAIT_TURNS = 5;

export interface TownPurchase {
  readonly trip: string | null;
  readonly name: string;
  readonly quantity: number;
  readonly price: number;
  readonly spent: number;
}

/** Re-read the entered shop after each command; buying can move its stock slots. */
export function townTripPlan(terrain: Terrain, persona: Persona | null, visited: Set<number> = new Set(), log: (line: string) => void = () => {}, aims: readonly Aim[] = [], flourishes: () => Flourishes = emptyFlourishes, strategy?: () => Steering, purchaseOrder?: () => readonly PurchaseKind[] | null, home?: HomeStock, saveHome?: (stock: HomeStock) => void, telemetry?: { readonly character: number; trip(): string | null; purchased(purchase: TownPurchase): void }): Plan {
  const progress = newProgress(0);
  /* An aim is bought for once per trip: its list was ranked before the trip,
   * so after one purchase it would still ask for more of the same. */
  const boughtFor = new Set<string>();
  let leftShopForSupplies = false;
  const homeMemory = createHomeMemory(home, saveHome);
  /* A sale the engine refuses leaves the pack unchanged, so a handle already
   * offered at a store is not offered there again on this trip. */
  const offeredSales = new Map<number, Set<number>>();
  /* Home wares taken and stacks left this trip, each tried once. */
  const homeTried = new Set<string>();
  /* Turns spent waiting for a creature to clear the way to one shop. */
  const waited = new Map<number, number>();
  /* A buy, sale or withdrawal that left the pack and the gold untouched. */
  let pending: { feat: number; snapshot: string } | null = null;
  const searched = new Set<string>();
  const refusedSteps = new Set<string>();
  let lastWalk: { from: string; to: string } | null = null;
  let searchSteps = 0;
  let purchaseId = 0;
  let pendingPurchase: { id: string; trip: string | null; name: string; quantity: number; price: number; have: number; gold: number } | null = null;
  const count = (view: AgentView, name: string) => {
    const purchasedName = wareName(name.replace(/\s+\{unseen\}$/iu, ""));
    return carriedStacks(view).reduce((sum, item) => sum + (wareName(shownName(item) ?? "") === purchasedName ? item.number : 0), 0);
  };
  function observePurchase(view: AgentView): void {
    if (pendingPurchase === null) return;
    const before = pendingPurchase;
    pendingPurchase = null;
    const purchase = { trip: before.trip, name: before.name, quantity: Math.min(before.quantity, Math.max(0, count(view, before.name) - before.have)), price: before.price, spent: Math.max(0, before.gold - view.player().gold) };
    writeRecord(log, { event: "town-purchase", id: before.id, character: telemetry?.character ?? 0, turn: view.turn(), depth: view.player().depth,
      ...purchase, requested: before.quantity, result: purchase.quantity > 0 ? "inventory-gained" : "no-inventory-gain" });
    if (purchase.quantity > 0) telemetry?.purchased(purchase);
  }
  return {
    label: "shop for supplies",
    end(view) { if (view !== undefined) observePurchase(view); },
    step(view, act) {
      observePurchase(view);
      if (view.player().depth !== 0) return null;
      const at = view.player().grid;
      if (lastWalk !== null && key(at) === lastWalk.from) refusedSteps.add(lastWalk.to);
      lastWalk = null;
      const cell = view.cell(at.x, at.y);
      const current = strategy?.();
      const currentAims = current?.aims ?? aims;
      const homeNow = homeMemory.current();
      const first = neededEntrances(view, terrain, persona, visited, currentAims, flourishes(), current?.storeMemory, homeNow)[0];
      const suppliesFirst = (first?.name === "Alchemy Shop" || first?.name === "General Store") && first.feat !== cell?.feat &&
        !["Alchemy Shop", "General Store"].includes(terrain.shopName(cell?.feat ?? -1) ?? "");
      /* A command that moved no item and no gold will not start working on a later step. */
      const unchanged = pending !== null && cell !== null && pending.feat === cell.feat && pending.snapshot === packSnapshot(view);
      pending = null;
      if (unchanged && cell !== null && terrain.isShopEntrance(cell.feat) && !visited.has(cell.feat)) {
        visited.add(cell.feat);
        log("shop: the last command changed nothing, so this store is done");
        return act.shopExit();
      }
      /* Leaving a shop the trip has already finished would be a second exit on the same square. */
      if (suppliesFirst && cell !== null && terrain.isShopEntrance(cell.feat) && !visited.has(cell.feat) && !leftShopForSupplies) {
        leftShopForSupplies = true;
        return act.shopExit();
      }
      if (!suppliesFirst) leftShopForSupplies = false;
      if (!suppliesFirst && cell !== null && terrain.isShopEntrance(cell.feat) && !visited.has(cell.feat)) {
        /* stores() exposes the whole town; touch only the matching store's stock. */
        const found = view.stores().find((entry) => entry.feat === cell.feat);
        /* The engine names a store by its terrain code (STORE_ALCHEMY); the
         * shopping rules use the name terrain.txt shows the player. */
        const store = found === undefined ? undefined : { ...found, featName: terrain.shopName(cell.feat) ?? found.featName };
        if (store === undefined) {
          visited.add(cell.feat);
          log("shop: this store has no stock to read");
          return act.shopExit();
        }
        /* The home is visited before the first supply shop so a remembered
         * stack can fill the pack without costing gold, and after the loop so
         * the surplus from a deep pack can ride home. */
        const trade = (command: ReturnType<typeof act.shopBuy>): ReturnType<typeof act.shopBuy> => {
          pending = { feat: cell.feat, snapshot: packSnapshot(view) };
          if (command.code === "shop-buy" && !store.isHome) {
            const index = command.args?.["index"];
            const quantity = command.args?.["quantity"];
            const ware = store.stock.find((item) => item.index === index);
            if (ware !== undefined && typeof quantity === "number") pendingPurchase = { id: `buy${String(view.turn())}:${String(++purchaseId)}`, trip: telemetry?.trip() ?? null,
              name: shownName(ware) ?? "unknown ware", quantity, price: ware.price ?? 0, have: count(view, shownName(ware) ?? ""), gold: view.player().gold };
          }
          return command;
        };
        if (store.isHome) {
          homeMemory.observe(view);
          const stock = homeMemory.current();
          const needs = basketNeeds(view, supplyNeeds(view, readPack(view), persona, flourishes().darkLesson), persona);
          const withdrawal = homeWithdrawal(stock, needs);
          /* Each ware is tried once per trip, so a full pack or a home that
           * refuses cannot hold the character here. */
          const ware = store.stock.find((entry) => !homeTried.has(`take:${entry.name}`) && withdrawal.some((w) => shownMatch(entry, w.name)));
          if (ware !== undefined) {
            const want = withdrawal.find((w) => shownMatch(ware, w.name))?.quantity ?? 1;
            homeTried.add(`take:${ware.name}`);
            log(`home: taking ${String(want)} "${ware.name}" from the home before the shops`);
            return trade(act.shopBuy(ware.index, want));
          }
          /* Either the pack is near full or the spare sits beyond what the
           * basket asks for, so a remembered stack rides home before shops. */
          const packFull = view.inventory().length >= PACK_LIMIT - 1;
          const spares = homeSpares(view, persona, flourishes().darkLesson);
          const spare = spares.find((entry) => !homeTried.has(`leave:${String(entry.handle)}`));
          if (spare !== undefined) {
            homeTried.add(`leave:${String(spare.handle)}`);
            log(`home: storing ${spare.name} at home to ${packFull ? "make room" : "shed excess"}`);
            return trade(act.shopSell(spare.handle, spare.quantity));
          }
          visited.add(cell.feat);
          log("home: nothing to take or leave");
          return act.shopExit();
        }
        const pack = readPack(view);
        const offered = offeredSales.get(cell.feat) ?? new Set<number>();
        const sale = sellList(pack, view, persona, trophyHandles(flourishes(), view, persona), flourishes().darkLesson).find((item) => saleFits(item.tval, store.featName) && !offered.has(item.handle));
        if (sale !== undefined) {
          offered.add(sale.handle);
          offeredSales.set(cell.feat, offered);
          log(`shop: selling ${sale.name} in the ${store.featName}`);
          return trade(act.shopSell(sale.handle, sale.quantity));
        }
        const order = purchaseOrder?.() ?? null;
        const needs = basketNeeds(view, supplyNeeds(view, pack, persona, flourishes().darkLesson), persona);
        const starterPending = needs.some((need) => need.essential && need.have < need.want);
        const otherShops = shopEntrances(view, terrain).filter((shop) => shop.feat !== cell.feat && !visited.has(shop.feat));
        const firstCurrent = needs.filter((need) => need.essential && need.have === 0 && storesFor(need.kind).includes(store.featName)).reduce((sum, need) => {
          const price = Math.min(...store.stock.filter((item) => item.number > 0 && item.price !== undefined && item.price > 0 && matchesSupplyName(shownName(item) ?? "", need.name)).map((item) => item.price!));
          return sum + (Number.isFinite(price) ? price : 0);
        }, 0);
        const spare = Math.max(0, view.player().gold - firstCurrent);
        const held = view.player().level <= 5 && view.player().maxDepth < 5 ? needs.reduce((sum, need) => {
          const shop = otherShops.find((entrance) => storesFor(need.kind).includes(entrance.name));
          if (shop === undefined || need.have >= need.want) return sum;
          const memory = current?.storeMemory?.find((entry) => entry.feat === shop.feat && stockConfidence(entry, view.turn()) > 0);
          const price = memory === undefined ? PRICE_FLOOR[need.kind] : Math.min(...memory.stock.filter((item) => item.count > 0 && matchesSupplyName(item.name, need.name)).map((item) => item.price));
          const quantity = need.kind === "healing" || need.kind === "phase" ? Math.max(0, 1 - need.have) : need.essential ? need.want - need.have : 0;
          /* Gold the next shop could not turn into even one more ware is worth more spent here. */
          return sum + (Number.isFinite(price) && price > 0 ? Math.min(quantity, Math.floor((spare - sum) / price)) * price : 0);
        }, 0) : 0;
        const list = shoppingList(needs, store, Math.max(0, view.player().gold - held), persona, order);
        const purchase = list[0];
        /* With the supplies settled, the gold on hand can fund the top aim, unless the persona chose to keep it. */
        const saving = order !== null && order.includes("save") && order.indexOf("save") < (order.includes("gear") ? order.indexOf("gear") : order.length);
        const aimed = starterPending || missingEssentials(view, persona).length > 0 || saving ? null : aimPurchase(currentAims.filter((aim) => !boughtFor.has(aim.label)), store, view.player().gold, view);
        const gearFirst = aimed !== null && order !== null && purchase !== undefined && order.includes("gear") && order.indexOf("gear") < (order.includes(purchase.kind) ? order.indexOf(purchase.kind) : order.length);
        if (purchase !== undefined && !gearFirst) {
          /* One shelf can fill every unit this list already afforded, instead of one command per unit. */
          const quantity = list.reduce((sum, item) => item.index === purchase.index ? sum + item.quantity : sum, 0);
          log(`shop: buying ${String(quantity)} from "${purchase.name}" in the ${store.featName}`);
          return trade(act.shopBuy(purchase.index, quantity));
        }
        if (aimed !== null) {
          boughtFor.add(aimed.aim);
          log(`shop: buying ${aimed.name} in the ${store.featName} for the aim: ${aimed.aim}`);
          return trade(act.shopBuy(aimed.index, aimed.quantity));
        }
        /* An aim that no aim requested: the gear comparison still knows what is
         * a clear swap, and the gold on hand can fund it, unless the persona
         * ranked saving the gold above gear for this visit. */
        if (!starterPending && !saving && missingEssentials(view, persona).length === 0) {
          const upgrade = unaimedUpgradePurchase(store, view.player().gold, view);
          if (upgrade !== null && !boughtFor.has(upgrade.aim)) {
            boughtFor.add(upgrade.aim);
            log(`shop: buying ${upgrade.name} in the ${store.featName} as a clear upgrade`);
            return trade(act.shopBuy(upgrade.index, upgrade.quantity));
          }
        }
        visited.add(cell.feat);
        const shelf = store.stock.slice(0, 8).map((item) => `${(item as { name?: string }).name ?? "?"} at ${String(item.price ?? "?")}`).join("; ");
        log(`shop: done in the ${store.featName} with ${String(view.player().gold)} gold (${shelf})`);
        return act.shopExit();
      }
      const entrances = neededEntrances(view, terrain, persona, visited, currentAims, flourishes(), current?.storeMemory, homeMemory.current());
      const next = entrances[0];
      if (next === undefined) {
        log("shop: no shop left with anything needed");
        return null;
      }
      /* Walk around a townsperson where the streets allow it. */
      const occupied = (grid: { readonly x: number; readonly y: number }) => view.monsters().some((monster) => monster.visible && monster.grid.x === grid.x && monster.grid.y === grid.y);
      const approaches = entrances.filter((entrance) => entrance.feat === next.feat);
      const travel = travelTo({ view, act, terrain, cfg: defaultCfg(), progress, log: () => {} }, approaches, occupied);
      if (travel.kind === "step") {
        waited.delete(next.feat);
        return travel.command;
      }
      if (travel.kind === "unreachable") {
        /* Mapped shop doors can be disconnected from the streets remembered after a respawn. */
        const enter = (grid: Loc) => {
          const square = view.cell(grid.x, grid.y);
          return square !== null && (square.known || square.inView) && square.passable && !square.trap &&
            !terrain.isHarmful(square.feat) && !occupied(grid) && !refusedSteps.has(key(grid));
        };
        const direct = flowFrom({ goals: approaches, canEnter: enter });
        const candidates = searchSteps >= 100 ? [] : frontiers(view, terrain).filter((grid) => !searched.has(`${String(next.feat)}:${key(grid)}`) && enter(grid));
        searched.add(`${String(next.feat)}:${key(at)}`);
        const field = Number.isFinite(direct.distance(at)) ? direct : flowFrom({ goals: candidates.filter((grid) => key(grid) !== key(at)), canEnter: enter });
        const direction = stepDown(field, at, (grid) => enter(grid) && (isWalkable(view, terrain, grid) || view.cell(grid.x, grid.y)?.inView === true));
        if (direction !== null) {
          const to = { x: at.x + direction.dx, y: at.y + direction.dy };
          lastWalk = { from: key(at), to: key(to) };
          searchSteps += 1;
          log(`shop: checking a passable route toward the ${next.name}`);
          return act.move(direction.key);
        }
      }
      /* A townsperson in the only way through usually moves on within a few
       * turns, so the trip waits for it; one that stays, as Farmer Maggot can
       * when he follows the character, crosses that shop off for this visit. */
      if (travel.kind === "blocked") {
        const turns = (waited.get(next.feat) ?? 0) + 1;
        waited.set(next.feat, turns);
        if (turns <= BLOCKED_WAIT_TURNS) {
          log(`shop: the way to the ${next.name} is blocked; waiting a turn`);
          return act.hold();
        }
      }
      visited.add(next.feat);
      log(`shop: the ${next.name} is ${travel.kind === "unreachable" ? "out of reach" : "still blocked, so it is skipped this visit"}`);
      return neededEntrances(view, terrain, persona, visited, currentAims, flourishes(), current?.storeMemory, homeMemory.current()).length > 0 ? act.hold() : null;
    },
  };
}

function shownMatch(item: { readonly name?: string | null }, wanted: string): boolean {
  return typeof item.name === "string" && item.name.toLowerCase().includes(wanted.toLowerCase());
}

/** Pack and quiver lines plus gold, so a refused trade is visible on the next step. */
function packSnapshot(view: AgentView): string {
  const pack = carriedStacks(view).map((item) => `${String(item.handle)}:${shownName(item) ?? ""}:${String(item.number)}`).sort().join(",");
  return `${String(view.player().gold)}|${pack}`;
}

/** Recall is one read; the level change is handled by the game's own timer. */
export function recallPlan(item: ItemView): Plan {
  let read = false;
  return {
    label: "read Word of Recall",
    step(_view, act) {
      if (read) return null;
      read = true;
      return act.read(item.handle);
    },
  };
}
