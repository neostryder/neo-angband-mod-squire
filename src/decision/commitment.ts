/**
 * Keeping to a choice while nothing that mattered to it has changed.
 *
 * A plan ends for many small reasons. Drawing again each time would turn odds of
 * one in ten into a near certainty over a corridor, so the same intention stands
 * until the situation it was chosen in changes.
 */

export interface Circumstance {
  readonly depth: number;
  readonly level: string;
  readonly turn: number;
  /** Awake creatures by identity. */
  readonly awake: readonly number[];
  readonly health: string;
  readonly status: string;
  /** Goals whose forecast is a losing one. */
  readonly losing: readonly string[];
  /** Orders and strategy goals, in any form that changes when they do. */
  readonly purpose: string;
  readonly goals: readonly string[];
}

/** Game turns an intention can stand before it is weighed again. */
export const COMMITMENT_TURNS = 500;

/** Choices that take many commands. A potion or a scroll is done after one, so drinking a second is a new choice. */
const LASTING: ReadonlySet<string> = new Set(["explore", "descend", "rest", "shop", "leave_level", "fetch", "fight", "shoot", "throw_oil", "aim_wand", "cast_attack"]);
/** Choices about a creature, which end when it is gone. */
const ABOUT_A_CREATURE: ReadonlySet<string> = new Set(["fight", "shoot", "throw_oil", "aim_wand", "cast_attack"]);

export interface Commitment {
  /** The goal to keep to, or null with the reason to choose again. */
  holds(now: Circumstance): { readonly goal: string } | { readonly goal: null; readonly why: string };
  made(goal: string, now: Circumstance): void;
  broken(why: string): void;
}

export function createCommitment(): Commitment {
  let kept: { readonly goal: string; readonly then: Circumstance } | null = null;
  let why = "nothing was chosen yet";
  const again = (reason: string): { readonly goal: null; readonly why: string } => { kept = null; why = reason; return { goal: null, why: reason }; };
  return {
    holds(now) {
      if (kept === null) return { goal: null, why };
      const { goal, then } = kept;
      if (now.depth !== then.depth || now.level !== then.level) return again("the level changed");
      if (now.turn < then.turn || now.turn - then.turn > COMMITMENT_TURNS) return again("the choice is old");
      if (now.awake.some((id) => !then.awake.includes(id))) return again("another creature is awake in view");
      if (ABOUT_A_CREATURE.has(goal) && then.awake.some((id) => !now.awake.includes(id))) return again("a creature left the encounter");
      if (now.health !== then.health) return again("the character's health changed");
      if (now.status !== then.status) return again("the character's condition changed");
      if (now.purpose !== then.purpose) return again("the orders or goals changed");
      if (!now.goals.includes(goal)) return again("the chosen option can no longer be carried out");
      if (now.losing.includes(goal) && !then.losing.includes(goal)) return again("the chosen option is now expected to lose");
      const fresh = now.goals.find((option) => !then.goals.includes(option));
      if (fresh !== undefined) return again(`a new option appeared: ${fresh}`);
      return { goal };
    },
    made(goal, now) {
      if (LASTING.has(goal)) kept = { goal, then: now };
      else again("the last choice was over once it was made");
    },
    broken(reason) { again(reason); },
  };
}
