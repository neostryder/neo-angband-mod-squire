/**
 * What taking the stairs down would cost, as prices.
 *
 * Every line here used to be able to forbid the stairs. None of them is a rule of
 * the game, so each is a cost the character's odds can outweigh. They are worked
 * out without a persona, so everyone who stands on this square reads the same list.
 */

import type { AgentView } from "../host-adapter.js";
import { hungry } from "../brain/pack.js";
import { assessShallowTravel, offensiveShortfall, supplies } from "../strategy/readiness.js";
import type { Cost } from "./candidates.js";

export interface DescentExposure {
  /** Hit points a bad walk to the stairs costs. */
  readonly loss: number;
  /** Sleeping creatures the walk passes close enough to wake. */
  readonly wakes: number;
}

export interface DescentPriceFacts {
  readonly steps: number;
  readonly exposure: DescentExposure;
  readonly minutes: number;
  /** A purchase trip already under way, in words, or null. */
  readonly trip: string | null;
}

/** Health a careful character would want before new ground. Below it the price rises steadily. */
const RESERVE = 0.8;

export function descentCosts(view: AgentView, facts: DescentPriceFacts): Cost[] {
  const player = view.player();
  const stock = supplies(view);
  const { debt, training } = assessShallowTravel({ ...view, player: () => player }, null, {
    route: facts.steps, recover: false, fight: null, explore: false, resupply: null, committed: false, stairPermission: true, recalling: false, minutes: facts.minutes,
  });
  const share = player.hp / Math.max(1, player.maxHp);
  const short = offensiveShortfall(view, null);
  const costs: Cost[] = [];
  const add = (kind: string, amount: number, note: string): void => { if (amount > 0.005) costs.push({ kind, amount: Math.min(1.2, amount), note }); };
  add("training", 1.2 * debt.level, `character level ${String(player.level)} where ${String(training.minimum)} is usual for the next level`);
  add("hit points", debt.hp, `only ${String(player.maxHp)} maximum hit points`);
  add("offense", 0.8 * debt.offense, "nothing to attack with from a distance");
  add("offensive stock", short === null ? 0 : 0.5 * (1 - short.have / Math.max(1, short.want)), short === null ? "" : `${String(short.have)} ${short.name} left`);
  add("healing", 0.4 * debt.healing, `${String(stock.cures)} healing potions`);
  add("escapes", 0.4 * debt.escapes, `${String(stock.phase + stock.escapes)} ways to escape carried`);
  add("poison cure", 0.4 * debt.poison, "no cure for poison");
  add("food", hungry(view) ? stock.food === 0 ? 1.2 : 0.8 : 0.4 * debt.food, hungry(view) ? stock.food === 0 ? "the character is hungry and has no food" : "the character is hungry and has food to eat first" : `${String(stock.food)} rations`);
  add("light", 0.8 * debt.light, "little fuel for the light");
  add("wounds", 3 * Math.max(0, RESERVE - share), `${String(player.hp)} of ${String(player.maxHp)} hit points`);
  add("poisoned", player.status.poisoned > 0 || player.status.cut > 0 ? 0.6 : 0, "poison or bleeding goes on at the next level");
  add("impaired", player.status.afraid > 0 || player.status.stun > 0 ? 0.5 : 0, "the character is not in a state to fight");
  add("exposed route", 2.5 * facts.exposure.loss / Math.max(1, player.hp), `a bad walk to the stairs costs up to ${String(Math.round(facts.exposure.loss))} hit points`);
  add("wakes creatures", 0.3 * facts.exposure.wakes, `the way passes close to ${String(facts.exposure.wakes)} sleeping creature${facts.exposure.wakes === 1 ? "" : "s"}`);
  add("trip under way", facts.trip === null ? 0 : 0.5, facts.trip ?? "");
  add("distance", Math.min(0.4, 0.01 * facts.steps), `${String(facts.steps)} steps away`);
  return costs;
}