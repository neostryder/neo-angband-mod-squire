/**
 * The review written when a session ends, whatever ended it.
 *
 * It reports what was known, what was offered, what was chosen and what the
 * character saw happen. A trait is said to have changed a choice only when the
 * recorded draw, repeated without that trait, lands somewhere else. The options
 * not taken appear with their forecasts, marked as forecasts. A model's answer is
 * quoted as an answer; nothing here guesses at why it answered that way.
 */

import type { DecisionEvidence, GoalTally, Session, SessionEnd } from "./evidence.js";
import { without } from "./select.js";

export const POSTMORTEM_VERSION = 1;

/** Decisions reviewed in full. */
const REVIEWED = 8;

export interface ReplayedInfluence {
  readonly name: string;
  readonly kind: string;
  /** The odds of the chosen option as played and with this influence left out. */
  readonly odds: { readonly played: number; readonly without: number };
  readonly changed: boolean;
  /** What the same roll picks without it. */
  readonly pickWithout: string;
}

export interface Review {
  readonly n: number;
  readonly turn: number;
  readonly depth: number;
  readonly known: { readonly hp: number; readonly maxHp: number; readonly creatures: readonly string[] };
  readonly candidates: DecisionEvidence["candidates"];
  readonly exclusions: readonly string[];
  readonly intention: string;
  readonly source: DecisionEvidence["source"];
  readonly answer: DecisionEvidence["answer"];
  readonly pick: string | null;
  readonly probabilities: Readonly<Record<string, number>> | null;
  readonly roll: number | null;
  readonly commands: DecisionEvidence["commands"];
  readonly commandCount: number;
  readonly outcome: DecisionEvidence["outcome"];
  /** Influences code applied, each checked by repeating the draw without it. */
  readonly influences: readonly ReplayedInfluence[];
  /** Traits the model was told about. Their effect cannot be separated from its answer. */
  readonly toldToModel: readonly string[];
  readonly untested: readonly { readonly goal: string; readonly forecastLoss: number | null; readonly basis: "forecast" }[];
}

export interface Postmortem {
  readonly v: typeof POSTMORTEM_VERSION;
  readonly id: string;
  readonly character: string;
  readonly end: SessionEnd;
  readonly reason: string;
  readonly span: { readonly turns: number; readonly minutes: number; readonly from: number; readonly to: number; readonly deepest: number };
  readonly counts: Session["counts"];
  readonly goals: Readonly<Record<string, GoalTally>>;
  readonly reviews: readonly Review[];
  readonly lines: readonly string[];
}

function review(row: DecisionEvidence): Review {
  const selection = row.selection;
  const played = selection?.probabilities[selection.pick] ?? 0;
  const influences = (selection?.influences ?? []).filter((influence) => influence.owner === "code").map((influence): ReplayedInfluence => {
    const again = without(selection!, [influence.name]);
    return { name: influence.name, kind: influence.kind, odds: { played, without: again.probabilities[selection!.pick] ?? 0 }, changed: again.pick !== selection!.pick, pickWithout: again.pick };
  });
  return {
    n: row.n, turn: row.turn, depth: row.depth, known: { hp: row.hp, maxHp: row.maxHp, creatures: row.creatures }, candidates: row.candidates, exclusions: row.exclusions,
    intention: row.intention, source: row.source, answer: row.answer, pick: row.pick, probabilities: selection?.probabilities ?? row.answer?.probabilities ?? null, roll: selection?.roll ?? null,
    commands: row.commands, commandCount: row.commandCount, outcome: row.outcome, influences,
    toldToModel: (selection?.influences ?? []).filter((influence) => influence.owner === "model").map((influence) => influence.name),
    untested: row.candidates.filter((candidate) => candidate.goal !== row.pick).map((candidate) => ({ goal: candidate.goal, forecastLoss: candidate.forecastLoss ?? null, basis: "forecast" as const })),
  };
}

function percent(value: number): string { return `${String(Math.round(value * 100))}%`; }

function plural(n: number, word: string): string { return `${String(n)} ${word}${n === 1 ? "" : "s"}`; }

const ENDINGS: Readonly<Record<SessionEnd, string>> = {
  "handed back": "The player has the keyboard", quit: "The game was closed", timeout: "The session went quiet", interrupted: "The session was cut off", death: "The character died", victory: "The character won",
};

function told(row: Review): string {
  const out = row.outcome;
  const result = out === null ? "The outcome was not seen."
    : `It lasted ${plural(row.commandCount, "command")} and ${plural(Math.max(0, out.turns), "game turn")}; ${out.hpUnseen === true ? `${out.depth === 0 ? "" : `the level changed by ${String(out.depth)}; `}the last hit points were not seen` : `hit points changed by ${String(out.hp)}${out.depth === 0 ? "" : ` and the level by ${String(out.depth)}`}`}.`;
  const blame = out === null || out.hp >= 0 ? "" : out.cause === null ? " What caused the loss is unknown." : ` The ${out.cause} was the only creature that could have caused the loss.`;
  const why = row.answer !== null ? `The model answered ${row.answer.choice} (${percent(row.answer.probabilities[row.answer.choice] ?? row.answer.confidence)})` : "Squire chose by its own rules";
  const odds = row.pick !== null && row.probabilities?.[row.pick] !== undefined ? `, and ${row.pick} was taken at ${percent(row.probabilities[row.pick]!)}` : `, and ${row.pick ?? "a recovery"} was taken`;
  const swayed = row.influences.filter((influence) => influence.changed).map((influence) => `Without ${influence.name} the same draw picks ${influence.pickWithout}.`).join(" ");
  return `Turn ${String(row.turn)}, level ${String(row.depth)}, ${String(row.known.hp)} of ${String(row.known.maxHp)} hit points: ${why}${odds}. ${result}${blame}${swayed === "" ? "" : ` ${swayed}`}`;
}

/** The decisions worth reading: the last ones before the end and the costliest before those. */
function chosen(session: Session): DecisionEvidence[] {
  const tail = session.recent.slice(-3);
  const seen = new Set(tail.map((row) => row.n));
  const costly = session.notable.filter((row) => !seen.has(row.n)).sort((a, b) => (a.outcome?.hp ?? 0) - (b.outcome?.hp ?? 0) || b.n - a.n).slice(0, REVIEWED - tail.length);
  return [...costly, ...tail].sort((a, b) => a.n - b.n);
}

export function postmortem(session: Session): Postmortem {
  const end = session.end ?? "interrupted";
  const reviews = chosen(session).map(review);
  const { counts } = session;
  const span = { turns: session.last.turn - session.startedTurn, minutes: Math.max(0, (session.endedAt ?? session.last.at) - session.startedAt) / 60_000, from: session.startedDepth, to: session.last.depth, deepest: session.deepest };
  const busiest = Object.entries(session.goals).sort((a, b) => b[1].turns - a[1].turns)[0];
  const costliest = Object.entries(session.goals).filter(([, row]) => row.hpLost > 0).sort((a, b) => b[1].hpLost - a[1].hpLost)[0];
  const lines = [
    `${ENDINGS[end]}: ${session.endReason ?? "no reason was given"}`,
    `${plural(counts.decisions, "decision")} (${String(counts.bySource.model)} by a model, ${String(counts.decisions - counts.bySource.model)} without one) and ${plural(counts.commands, "command")} over ${plural(span.turns, "game turn")}, from level ${String(span.from)} to level ${String(span.to)}, deepest ${String(span.deepest)}.`,
    ...(counts.rejected + counts.noEffect === 0 ? [] : [`The game refused ${plural(counts.rejected, "command")}, and ${plural(counts.noEffect, "command")} changed nothing the character could see.`]),
    ...(busiest === undefined ? [] : [`Most game time went to ${busiest[0]} (${plural(busiest[1].turns, "game turn")}).`]),
    ...(costliest === undefined ? [] : [`Most hit points were lost during ${costliest[0]} (${String(costliest[1].hpLost)}).`]),
    ...reviews.map(told),
  ];
  return { v: POSTMORTEM_VERSION, id: session.id, character: session.character, end, reason: session.endReason ?? "", span, counts, goals: session.goals, reviews, lines };
}
