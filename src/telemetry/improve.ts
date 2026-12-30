/**
 * Turning reviewed, consented run records into proposals for everyone's Squire.
 *
 * This reads batches somebody already has on disk. It sends nothing, fetches
 * nothing and changes no setting. A character's own memories never pass through
 * here, and nothing here reaches a character: the output is a list for a person
 * to review, and an accepted change ships as an ordinary new version.
 */

import type { Goal } from "../brain/goals.js";
import { goalLabel } from "../knight.js";
import type { ConsentLevel } from "./consent.js";
import type { Batch, TelemetryDecision } from "./batch.js";

/** The parts of a batch a proposal is made from. A whole batch fits. Of what it adds, only whether a part is there is looked at. */
export type ReviewedRun = Pick<Batch, "level" | "install_id" | "run_id" | "seq" | "sent_at" | "mod_version"> & Partial<Pick<Batch, "extra" | "backstory" | "backstory_consent">> & {
  readonly summary: { readonly outcome: Pick<Batch["summary"]["outcome"], "ended" | "won" | "cause_of_death"> };
  readonly decisions?: readonly Pick<TelemetryDecision, "t" | "question" | "choice">[];
};

export interface ReviewedBatch {
  readonly batch: ReviewedRun;
  /** What the player had agreed to when the batch was made. */
  readonly consent: ConsentLevel;
  /** Whether the player had granted the network permission the batch went out under. */
  readonly granted: boolean;
  /** Who checked the batch, or null when nobody has. */
  readonly reviewedBy: string | null;
}

export interface Proposal {
  readonly v: 1;
  readonly modVersion: string;
  readonly choice: string;
  readonly installs: number;
  readonly runs: number;
  readonly times: number;
  /** Runs that ended in a death within a few decisions of this choice, against the share for every choice. */
  readonly fatalShare: number;
  readonly fatalShareOverall: number;
  readonly summary: string;
  readonly needsReview: true;
}

export interface Findings {
  readonly used: number;
  readonly refused: readonly { readonly why: string; readonly count: number }[];
  readonly proposals: readonly Proposal[];
}

/** Fewer players than this could be told apart, and could be one player's habit. */
export const MIN_INSTALLS = 5;
const MIN_TIMES = 20;
/** The last decisions before a death, which are the ones that could have led to it. */
const WINDOW = 5;
/** How much more often than usual a choice must come before a death to be worth a look. */
const MARGIN = 0.1;

const RANK: Readonly<Record<ConsentLevel, number>> = { off: 0, summary: 1, decisions: 2, full: 3 };

/** Two installs can share a run ID, because it is kept in a save and a save can be copied. */
const runOf = (batch: ReviewedRun): string => JSON.stringify([batch.install_id, batch.run_id]);

const byText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

type Parts = { readonly [Name in "level" | "decisions" | "extra" | "backstory" | "backstory_consent"]?: unknown };

/** The first part of a batch that buildBatches never exports at the batch's level, or null when every part belongs. */
export function misplacedPart(batch: Parts): { readonly part: string; readonly problem: string } | null {
  if (batch.decisions !== undefined && batch.level !== "decisions" && batch.level !== "full") return { part: "decisions", problem: "is there at a level that exports none" };
  const extra = (["extra", "backstory", "backstory_consent"] as const).find((part) => batch[part] !== undefined);
  if (extra !== undefined && batch.level !== "full") return { part: extra, problem: "is there at a level that exports none" };
  if (batch.backstory !== undefined && batch.backstory_consent !== true) return { part: "backstory", problem: "is there without its own consent" };
  return null;
}

/** A model may also answer that no option fits, and the log keeps that answer as the choice. */
const isGoal = (choice: string): boolean => choice === "none_of_these" || typeof goalLabel(choice as Goal) === "string";

/* The entries come from a file, so each check asks for the value that allows use. A missing or strange value then refuses. */
function refusal(entry: ReviewedBatch, modVersion: string): string | null {
  const { batch } = entry;
  if (!(RANK[entry.consent] >= RANK.summary) || entry.granted !== true) return "the player had not agreed to send it";
  if (misplacedPart(batch) !== null) return "it holds a part that its level or consent does not allow";
  if (!(RANK[entry.consent] >= RANK[batch.level])) return "it holds more than the player agreed to send";
  if (batch.decisions === undefined) return "it has no decisions";
  if (typeof entry.reviewedBy !== "string" || entry.reviewedBy.trim() === "") return "nobody has reviewed it";
  if (batch.mod_version !== modVersion) return "it came from another version";
  if (batch.decisions.some((row) => row.question === "goal" && !isGoal(row.choice))) return "it names a goal Squire does not have";
  return null;
}

export function proposeImprovements(entries: readonly ReviewedBatch[], modVersion: string): Findings {
  const refused = new Map<string, number>();
  const runs = new Map<string, { install: string; died: boolean; decisions: { turn: number; choice: string }[] }>();
  const refuse = (why: string): void => { refused.set(why, (refused.get(why) ?? 0) + 1); };
  const usable = entries.flatMap((entry) => {
    const why = refusal(entry, modVersion);
    if (why === null) return [entry.batch];
    refuse(why);
    return [];
  });
  /* Every export holds its run from the start, so a later one replaces an earlier one and the two are never added together. */
  const latest = new Map<string, number>();
  for (const batch of usable) latest.set(runOf(batch), Math.max(latest.get(runOf(batch)) ?? -Infinity, Date.parse(batch.sent_at)));
  /* The files can come in any order. Copies that disagree are settled by their text, so the answer does not depend on it. */
  const ordered = usable.map((batch) => ({ batch, text: JSON.stringify([batch.decisions, batch.summary.outcome]) })).sort((a, b) => a.batch.seq - b.batch.seq || byText(a.text, b.text));
  const seen = new Set<string>();
  let used = 0;
  for (const { batch } of ordered) {
    const id = runOf(batch);
    if (Date.parse(batch.sent_at) < latest.get(id)!) { refuse("a later export of the same run replaces it"); continue; }
    if (seen.has(`${id}:${String(batch.seq)}`)) { refuse("it is a copy"); continue; }
    seen.add(`${id}:${String(batch.seq)}`);
    used += 1;
    const run = runs.get(id) ?? { install: batch.install_id, died: false, decisions: [] };
    run.died ||= batch.summary.outcome.ended && !batch.summary.outcome.won && batch.summary.outcome.cause_of_death !== null;
    run.decisions.push(...(batch.decisions ?? []).filter((row) => row.question === "goal").map((row) => ({ turn: row.t, choice: row.choice })));
    runs.set(id, run);
  }
  const totals = new Map<string, { times: number; fatal: number; installs: Set<string>; runs: number }>();
  let times = 0;
  let fatal = 0;
  for (const run of runs.values()) {
    const ordered = [...run.decisions].sort((a, b) => a.turn - b.turn);
    const from = run.died ? ordered.length - WINDOW : Infinity;
    const counted = new Set<string>();
    ordered.forEach(({ choice }, index) => {
      const row = totals.get(choice) ?? { times: 0, fatal: 0, installs: new Set<string>(), runs: 0 };
      row.times += 1;
      row.installs.add(run.install);
      if (!counted.has(choice)) { counted.add(choice); row.runs += 1; }
      if (index >= from) { row.fatal += 1; fatal += 1; }
      times += 1;
      totals.set(choice, row);
    });
  }
  const overall = times === 0 ? 0 : fatal / times;
  const proposals = [...totals].filter(([, row]) => row.installs.size >= MIN_INSTALLS && row.times >= MIN_TIMES && row.fatal / row.times >= overall + MARGIN)
    .map(([choice, row]): Proposal => ({
      v: 1, modVersion, choice, installs: row.installs.size, runs: row.runs, times: row.times, fatalShare: row.fatal / row.times, fatalShareOverall: overall, needsReview: true,
      summary: `${choice} was one of the last ${String(WINDOW)} decisions before a death ${String(Math.round(row.fatal / row.times * 100))}% of the time, against ${String(Math.round(overall * 100))}% for every choice, over ${String(row.installs.size)} players. That is a link and does not show a cause. Replay it on fixed situations before changing its price.`,
    })).sort((a, b) => b.fatalShare - a.fatalShare || byText(a.choice, b.choice));
  return { used, refused: [...refused].map(([why, count]) => ({ why, count })).sort((a, b) => byText(a.why, b.why)), proposals };
}
