/**
 * The one question a decision puts to a System One server, and the only way its
 * answer is read back.
 *
 * The question is the same for every server that speaks the protocol, so moving
 * between them changes who answers and nothing about what was asked. The answer
 * is a judgment over the options that were sent. It cannot add an option, and an
 * answer that does not fit the options is unusable rather than repaired.
 */

import type { Answer, ChoiceQuestion } from "../brain/systemone.js";
import type { Candidate } from "./candidates.js";

export const NONE = "none_of_these";

/** The name of the question in the request. */
export const QUESTION = "goal";

export interface Option {
  readonly goal: string;
  /** What the option does, as the model reads it. */
  readonly text: string;
}

export type Judgment =
  | { readonly kind: "judged"; readonly odds: Readonly<Record<string, number>>; readonly confidence: number }
  /** The server answered that no option fits. */
  | { readonly kind: "none" }
  | { readonly kind: "unusable"; readonly why: string };

function costsText(candidate: Candidate | undefined): string {
  const told = candidate?.costs.filter((cost) => cost.kind !== "danger" && cost.kind !== "supplies") ?? [];
  return told.length === 0 ? "" : ` Against it: ${told.map((cost) => cost.note).join("; ")}.`;
}

export function decisionQuestion(options: readonly Option[], candidates: readonly Candidate[], inCharacter: string | null): ChoiceQuestion {
  const priced = new Map(candidates.map((candidate) => [candidate.goal, candidate]));
  const criteria: Record<string, string | null> = {};
  for (const option of options) criteria[option.goal] = `${option.text}${costsText(priced.get(option.goal))}`;
  criteria[NONE] = "None of the listed options suits this moment.";
  return {
    type: "choice",
    instructions: `You are playing Angband, a dungeon game where death is permanent. Every option listed is legal and can be carried out now. ${inCharacter === null
      ? "Which option gives this character the best chance to survive and keep making progress?"
      : `Which option would ${inCharacter} take, given the nature and history in the persona entry and the danger described here?`}`,
    criteria,
  };
}

export function readJudgment(answers: Readonly<Record<string, Answer>>, goals: readonly string[]): Judgment {
  const answer = answers[QUESTION];
  if (answer === undefined) return { kind: "unusable", why: "no answer came back" };
  if (answer.type !== "choice") return { kind: "unusable", why: `the answer was a ${answer.type}, not a choice` };
  if (answer.choice === NONE) return { kind: "none" };
  const known = new Set(goals);
  if (!known.has(answer.choice)) return { kind: "unusable", why: `it chose ${answer.choice}, which was not an option` };
  const odds: Record<string, number> = {};
  for (const goal of goals) {
    const p = answer.probabilities[goal] ?? 0;
    if (!Number.isFinite(p) || p < 0) return { kind: "unusable", why: `the odds for ${goal} were not a probability` };
    odds[goal] = p;
  }
  const total = Object.values(odds).reduce((sum, p) => sum + p, 0);
  if (total <= 0) return { kind: "unusable", why: "it gave no option any odds" };
  return { kind: "judged", odds: Object.fromEntries(Object.entries(odds).map(([goal, p]) => [goal, p / total])), confidence: answer.confidence };
}
