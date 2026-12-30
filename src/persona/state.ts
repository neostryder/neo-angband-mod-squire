import { PARAMETERS } from "./catalog.js";
import { presetRule, type Persona } from "./persona.js";

function traitWord(id: string, scale: string, value: number): string {
  const [low, high] = scale.split(" to ");
  const word = id === "boldness" && value > 50 ? "bold" : value < 50 ? low : high;
  return `${Math.abs(value - 50) >= 30 ? "very" : "somewhat"} ${word}`;
}

/**
 * The groups that describe the character's nature. Lineage, patron and brain
 * dials steer Squire itself, so they never reach the model as traits.
 */
const NATURE_GROUPS: ReadonlySet<string> = new Set(["temperament", "values", "habits", "tactics", "economy"]);

/**
 * The state carries only strong preferences to keep ordinary decisions compact.
 * With `exact`, every slider off the middle is told with its number, for a model
 * that is the only one weighing them: a trait it never hears about has no effect.
 */
export function personaState(persona: Persona, budgetTokens: number, exact = false): Record<string, string> {
  const state: Record<string, string> = {};
  const traits: string[] = [];
  const activeQuirks: string[] = [];
  for (const parameter of PARAMETERS) {
    if (parameter.kind === "slider") {
      if (!NATURE_GROUPS.has(parameter.group)) continue;
      const value = persona.sliders[parameter.id];
      if (exact) {
        if (value !== 50) traits.push(`${parameter.name} ${String(value)} of 100 (${parameter.scale})`);
      } else if (Math.abs(value - 50) >= 15) traits.push(`${parameter.name}: ${traitWord(parameter.id, parameter.scale, value)}`);
    } else if (parameter.kind === "list") {
      if (persona.lists[parameter.id].length > 0) state[parameter.id] = persona.lists[parameter.id].join(", ");
    } else if (parameter.kind === "quirk" && persona.quirks[parameter.id].on) {
      activeQuirks.push(parameter.name.toLowerCase());
    }
  }
  if (traits.length > 0) state["traits"] = traits.join("; ");
  if (activeQuirks.length > 0) state["quirks"] = activeQuirks.join(", ");
  /* A style preset's rule is context like the traits: it says how the
   * character tends to play, and the model weighs it with everything else. */
  const rule = presetRule(persona);
  if (rule !== null) state["play_rule"] = rule;
  const tokens = Math.max(0, Math.min(persona.backstoryCap, Number.isFinite(budgetTokens) ? budgetTokens : 0));
  const limit = Math.floor(tokens * 4 * persona.sliders.backstory / 100);
  if (limit > 0 && persona.backstory.trim()) {
    let excerpt = persona.backstory.trim().slice(0, limit);
    if (excerpt.length < persona.backstory.trim().length) {
      const boundary = Math.max(excerpt.lastIndexOf(". "), excerpt.lastIndexOf("! "), excerpt.lastIndexOf("? "));
      if (boundary >= Math.floor(excerpt.length / 2)) excerpt = excerpt.slice(0, boundary + 1);
    }
    if (excerpt) state["backstory"] = excerpt;
  }
  return state;
}

export function inCharacterInstructions(persona: Persona): string {
  return `Which option would ${persona.name} choose, given the nature and history the persona entry gives for ${persona.name}? Answer as ${persona.name} would act, even when another option seems wiser.`;
}
