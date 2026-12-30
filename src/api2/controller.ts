/**
 * One decision, at one input wait.
 *
 * The game calls a mod's controller each time it needs a command, with the
 * wait's token, and the mod answers by submitting intents under it. Squire's
 * decision code is synchronous and wants the game as a view, so a tick reads the
 * world, asks the decision code for one command, and submits the targets it
 * chose and then the command. A tick that has nothing to do, or whose command
 * the game refuses, submits nothing more and the game asks again; a run of
 * refusals ends the errand so the keyboard goes back instead of looping.
 */

import type { AgentCommand, AgentController } from "@rpgm-tools/neo-angband-core";
import type { Api2InputState, Api2Prompt, Api2PromptAnswer, ModApi2 } from "@rpgm-tools/neo-angband-mod-sdk";
import type { Bridge } from "./host.js";
import { createActFacade, intentOf } from "./act.js";

/** Consecutive refusals after which the errand ends and the keyboard goes back. */
export const REFUSALS_BEFORE_RELEASE = 25;

const CALL_TIMEOUT_MS = 5000;

/** The only command codes the game accepts while a store is open. */
const STORE_CODES: ReadonlySet<string> = new Set(["shop-buy", "shop-sell", "shop-exit"]);

export interface Tick {
  (mod: ModApi2, input: Api2InputState): Promise<void>;
}

/** What to say to a prompt the game raised at Squire's turn. Squire asks nothing of the player. */
export function promptAnswer(prompt: Api2Prompt): Api2PromptAnswer {
  switch (prompt.kind) {
    case "ack": return { action: "acknowledge" };
    case "confirm": return true;
    case "quantity": return prompt.defaultValue;
    case "text": return prompt.defaultValue;
    default: return { action: "cancel" };
  }
}

export function createTick(bridge: Bridge, decide: AgentController): Tick {
  let refusals = 0;
  let announced = false;
  let pendingTrade: AgentCommand | null = null;
  let pendingPurchaseQuantity: number | undefined;
  let refusedTrade = false;
  const bounded = async <T,>(call: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([call, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Squire's ${label} timed out; the keyboard goes back.`)), CALL_TIMEOUT_MS);
      })]);
    } finally { clearTimeout(timer); }
  };
  const tick: Tick = async (mod, input) => {
    bridge.setInput(input);
    const purchaseQuantity = pendingPurchaseQuantity;
    pendingPurchaseQuantity = undefined;
    if (input.prompt !== null) {
      const { prompt } = input;
      const isPurchase = input.phase === "store" && prompt.kind === "quantity" && purchaseQuantity !== undefined;
      const answer = isPurchase
        ? purchaseQuantity < prompt.min ? { action: "cancel" } as const : Math.min(purchaseQuantity, prompt.max)
        : promptAnswer(prompt);
      const result = await bounded(mod.act.answer(prompt.promptId, answer), "prompt answer");
      if (!result.ok) mod.meta.log(`Squire's answer to a ${prompt.kind} prompt was refused: ${result.message}`);
      return;
    }
    if (input.phase !== "play" && input.phase !== "store") return;
    const view = await bounded(bridge.readWorld(), "world read");
    if (view === null) return;
    const facade = createActFacade();
    const command = refusedTrade && input.phase === "store" ? facade.act.shopExit() : pendingTrade ?? decide(view, facade.act);
    refusedTrade = false;
    const targets = facade.take();
    if (command === null) return;
    if (!announced) {
      announced = true;
      mod.meta.log("Squire is playing.");
    }
    let token = input.token;
    for (const target of targets) {
      const result = await bounded(mod.act.submit(token, target), "target submission");
      if (!result.ok) mod.meta.log(`Squire's target was refused: ${result.message}`);
    }
    if (targets.length > 0) {
      const fresh = await bounded(mod.view.input(), "input read");
      if (fresh.ok) token = fresh.value.token;
    }
    /* A store is open and the decision is a walk or a rest, which the game refuses until the store is left. */
    const code = (command as { code: string }).code;
    /* Standing on a shop grid does not mean its store screen is open. */
    const opening = input.phase === "play" && (code === "shop-buy" || code === "shop-sell");
    pendingTrade = opening ? command : null;
    let submitted = opening ? facade.act.hold() : input.phase === "store" && !STORE_CODES.has(code) ? facade.act.shopExit() : command;
    if (!opening && code === "shop-buy") {
      const at = view.player().grid;
      const store = view.stores().find((entry) => entry.feat === view.cell(at.x, at.y)?.feat);
      const ware = store?.stock.find((entry) => entry.index === command.args?.["index"]);
      const price = ware?.price;
      const quantity = Math.min(Number(command.args?.["quantity"] ?? 1), ware?.number ?? 0,
        store?.isHome === true ? Infinity : price !== undefined && price > 0 ? Math.floor(view.player().gold / price) : 0);
      /* Opening the store can change the gold and stock behind a pending trade. */
      if (quantity > 0) submitted = facade.act.shopBuy(Number(command.args?.["index"]), quantity);
      else {
        mod.meta.log("Squire ended the purchase because the shown price or stock no longer permits it.");
        submitted = facade.act.shopExit();
      }
    }
    const sent = await bounded(mod.act.submit(token, intentOf(submitted)), "command submission");
    bridge.host?.recordCommandResult?.(submitted.code, sent.ok, view.turn());
    if (sent.ok) {
      refusals = 0;
      const quantity = submitted.args?.["quantity"];
      if (submitted.code === "shop-buy" && typeof quantity === "number") pendingPurchaseQuantity = quantity;
      return;
    }
    refusals += 1;
    refusedTrade = submitted.code === "shop-buy" || submitted.code === "shop-sell";
    if (refusals === 1 || refusals % 10 === 0) mod.meta.log(`Squire's ${(command as { code: string }).code} was refused: ${sent.message}`);
    if (refusals >= REFUSALS_BEFORE_RELEASE) {
      refusals = 0;
      await bounded(mod.act.controller.release("The game kept refusing Squire's commands."), "keyboard release");
    }
  };
  return async (mod, input) => {
    try { await tick(mod, input); }
    catch (error: unknown) {
      pendingTrade = null;
      refusedTrade = false;
      const reason = error instanceof Error ? error.message : "Squire's input step failed; the keyboard goes back.";
      mod.meta.log(reason);
      try { await bounded(mod.act.controller.release(reason), "keyboard release"); }
      catch { mod.meta.log("Squire could not confirm the keyboard release."); }
    }
  };
}
