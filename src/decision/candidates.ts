/** What one decision was made from: the options that could be carried out, what each would cost, and how one was picked. */

import type { CandidateEvidence } from "./evidence.js";
import type { Selection } from "./select.js";

export interface DecisionSheet {
  /** The world, floor, control and order state the options were read from. */
  readonly frame: string;
  /** How the pick was made when no model answered. */
  readonly kind: "rules" | "reflex";
  readonly candidates: readonly CandidateEvidence[];
  /** Options left out, each with the rule that left it out. */
  readonly excluded: readonly { readonly goal: string; readonly why: string }[];
  /** The goal of the picked candidate. */
  readonly goal: string;
  readonly selection: Selection;
}
