/**
 * Turning reviewed, consented run records into proposals for everyone's Squire.
 *
 * This reads batches somebody already has on disk. It sends nothing, fetches
 * nothing and changes no setting. A character's own memories never pass through
 * here, and nothing here reaches a character: the output is a list for a person
 * to review, and an accepted change ships as an ordinary new version.
 */

import type { ConsentLevel } from "./consent.js";
import type { Batch } from "./batch.js";

export interface ReviewedBatch {
  readonly batch: Batch;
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

function refusal(entry: ReviewedBatch, modVersion: string): string | null {
  const { batch } = entry;
  if (entry.consent === "off" || !entry.granted) return "the player had not agreed to send it";
  if (entry.consent === "summary" || batch.decisions === undefined) return "it has no decisions";
  if (entry.reviewedBy === null) return "nobody has reviewed it";
  if (batch.mod_version !== modVersion) return "it came from another version";
  return null;
}

export function proposeImprovements(entries: readonly ReviewedBatch[], modVersion: string): Findings {
  const refused = new Map<string, number>();
  const runs = new Map<string, { install: string; died: boolean; decisions: { turn: number; choice: string }[] }>();
  const seen = new Set<string>();
  let used = 0;
  for (const entry of entries) {
    const why = refusal(entry, modVersion) ?? (seen.has(`${entry.batch.run_id}:${String(entry.batch.seq)}`) ? "it is a copy" : null);
    if (why !== null) { refused.set(why, (refused.get(why) ?? 0) + 1); continue; }
    const { batch } = entry;
    seen.add(`${batch.run_id}:${String(batch.seq)}`);
    used += 1;
    const id = `${batch.install_id}:${batch.run_id}`;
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
    })).sort((a, b) => b.fatalShare - a.fatalShare);
  return { used, refused: [...refused].map(([why, count]) => ({ why, count })), proposals };
}
