/**
 * What Squire keeps about one stretch at the keyboard: each decision, the
 * options it had, the commands that went to the game for it, whether the game
 * took them, and what the character saw happen next.
 *
 * The record stays in the player's own storage. It has no path to telemetry or
 * to a model. It is bounded: recent and notable decisions are kept whole and the
 * rest live on as counts, so a session of any length can be reviewed.
 */

import type { RunReport } from "@rpgm-tools/neo-angband-core";
import type { AgentCommand, AgentView, MonsterView, PlayerView } from "../host-adapter.js";
import type { DecisionRecord, PlanEnd } from "../brain/brain.js";
import type { GoalDigest } from "../brain/goals.js";
import type { KvStore } from "../memory/kv.js";
import type { Selection } from "./select.js";

export const EVIDENCE_VERSION = 1;

/** Decisions kept whole, newest last. */
const RECENT = 40;
/** Decisions kept whole because something went wrong or the level changed. */
const NOTABLE = 16;
/** Commands kept from the start and from the end of one decision. */
const COMMANDS_HEAD = 3;
const COMMANDS_TAIL = 5;
/** The least real time between two writes of an open session, and so the most of it a crash can lose. */
export const CHECKPOINT_MS = 2_000;
/** Finished postmortems kept per browser profile. */
export const KEPT_REPORTS = 12;
/** Silence after which the next observation belongs to a new session. */
export const SESSION_IDLE_MS = 10 * 60_000;

export type AnswerSource = "model" | "rules" | "reflex" | "recovery";

export interface CandidateEvidence {
  readonly id: string;
  readonly goal: string;
  readonly risk?: number;
  /** Hit points the scenario forecast costs, when the option has one. A forecast is not an outcome. */
  readonly forecastLoss?: number;
  readonly costs?: readonly { readonly kind: string; readonly amount: number; readonly note: string }[];
}

export interface CommandEvidence {
  readonly code: string;
  readonly turn: number;
  /** What was sent when the input step replaced the chosen command, such as leaving a store first. */
  readonly submitted?: string;
  /** Whether the game took the command. Absent when the host does not say. */
  readonly accepted?: boolean;
  readonly observed?: Observed;
}

/** The change between two looks at the game. */
export interface Observed {
  readonly turns: number;
  readonly hp: number;
  readonly depth: number;
  readonly gold: number;
  readonly exp: number;
  readonly moved: boolean;
  /** Set when the later look could not tell the hit points, so `hp` runs only to the last ones seen. */
  readonly hpUnseen?: true;
}

export interface OutcomeEvidence extends Observed {
  readonly stop: PlanEnd["stop"];
  readonly reason: string | null;
  readonly commands: number;
  readonly refused: number;
  /** The kind of creature the loss can be pinned on, or null when more than one could have done it or none was seen. */
  readonly cause: string | null;
  readonly died: boolean;
}

export interface DecisionEvidence {
  readonly n: number;
  readonly at: number;
  readonly turn: number;
  readonly depth: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly frame?: string;
  /** Kinds of awake creature in sight. */
  readonly creatures: readonly string[];
  readonly source: AnswerSource;
  /** The model that answered, or null when no model did. */
  readonly model: string | null;
  /** Why no model was asked, when none was. */
  readonly reflex?: string;
  readonly candidates: readonly CandidateEvidence[];
  readonly exclusions: readonly string[];
  /** The model's own answer, before anything else acted on it. */
  readonly answer: { readonly choice: string; readonly confidence: number; readonly probabilities: Readonly<Record<string, number>> } | null;
  readonly pick: string | null;
  readonly selection?: Selection;
  readonly intention: string;
  readonly commands: readonly CommandEvidence[];
  readonly commandCount: number;
  readonly outcome: OutcomeEvidence | null;
}

export type SessionEnd = "handed back" | "quit" | "timeout" | "interrupted" | "death" | "victory";

export interface GoalTally {
  readonly decisions: number;
  readonly commands: number;
  readonly refused: number;
  readonly turns: number;
  readonly hpLost: number;
}

export interface Session {
  readonly v: typeof EVIDENCE_VERSION;
  readonly id: string;
  readonly character: string;
  readonly startedAt: number;
  readonly startedTurn: number;
  readonly startedDepth: number;
  readonly endedAt: number | null;
  readonly end: SessionEnd | null;
  readonly endReason: string | null;
  readonly deepest: number;
  readonly last: { readonly at: number; readonly turn: number; readonly depth: number; readonly hp: number; readonly maxHp: number };
  readonly counts: {
    readonly decisions: number;
    readonly bySource: Readonly<Record<AnswerSource, number>>;
    readonly commands: number;
    readonly accepted: number;
    readonly rejected: number;
    readonly noEffect: number;
  };
  readonly goals: Readonly<Record<string, GoalTally>>;
  readonly recent: readonly DecisionEvidence[];
  readonly notable: readonly DecisionEvidence[];
}

const OPEN_PREFIX = "squire/session/";
/* Each session has its own key, so one whose report could not be stored is never written over by the next. */
const OPEN_KEY = (id: string): string => `${OPEN_PREFIX}${id}`;
const REPORT_PREFIX = "squire/postmortem/";

/** The parts of the game a session's last look needs. An AgentView is one. */
export interface FinalView {
  turn(): number;
  player(): PlayerView;
  monsters(): readonly MonsterView[];
  readonly hpUnseen?: boolean;
}

/**
 * The moment a run ended: the game's own reading of it, or else the last look with what the run report adds.
 * A report has no hit points, so those stay as they were last seen and are marked as unseen.
 */
export function runEnding(report: Pick<RunReport, "outcome" | "turn" | "depth" | "gold">, seen: FinalView | null, before: FinalView | null): FinalView | null {
  if (seen !== null && seen.turn() === report.turn && seen.player().depth === report.depth) return seen;
  if (before === null) return null;
  const player = before.player();
  const dead = report.outcome === "death";
  const current = before.turn() === report.turn && player.depth === report.depth && player.dead === dead;
  const after = { ...player, depth: report.depth, gold: report.gold, dead, winner: player.winner || report.outcome === "winner" };
  return { turn: () => report.turn, player: () => after, monsters: () => before.monsters(), hpUnseen: !current };
}

interface Look {
  readonly turn: number;
  readonly depth: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly hpUnseen: boolean;
  readonly gold: number;
  readonly exp: number;
  readonly at: string;
  readonly dead: boolean;
  readonly won: boolean;
  readonly near: readonly string[];
  readonly awake: readonly string[];
}

function look(view: FinalView): Look {
  const p = view.player();
  const awake = view.monsters().filter((m) => m.visible && !m.asleep);
  const reach = (x: number, y: number): number => Math.max(Math.abs(x - p.grid.x), Math.abs(y - p.grid.y));
  return {
    turn: view.turn(), depth: p.depth, hp: p.hp, maxHp: p.maxHp, hpUnseen: view.hpUnseen === true, gold: p.gold, exp: p.exp, at: `${String(p.grid.x)},${String(p.grid.y)}`, dead: p.dead, won: p.winner,
    near: awake.filter((m) => reach(m.grid.x, m.grid.y) <= 1).map((m) => m.race), awake: [...new Set(awake.map((m) => m.race))],
  };
}

function between(a: Look, b: Look): Observed {
  return { turns: b.turn - a.turn, hp: b.hp - a.hp, depth: b.depth - a.depth, gold: b.gold - a.gold, exp: b.exp - a.exp, moved: a.at !== b.at || a.depth !== b.depth, ...(b.hpUnseen ? { hpUnseen: true as const } : {}) };
}

function noEffect(seen: Observed): boolean {
  return seen.hpUnseen !== true && seen.turns === 0 && seen.hp === 0 && seen.depth === 0 && seen.gold === 0 && seen.exp === 0 && !seen.moved;
}

/** One creature beside the character, or one alone in sight, can be named. Anything else stays unknown. */
function pinned(sight: Look): string | null {
  const kinds = [...new Set(sight.near)];
  if (kinds.length === 1) return kinds[0]!;
  return kinds.length === 0 && sight.awake.length === 1 ? sight.awake[0]! : null;
}

function answered(record: DecisionRecord<GoalDigest>): DecisionEvidence["answer"] {
  const goal = record.answers["goal"];
  return record.reflex !== undefined || record.model === null && record.usage.inputTokens === 0 || goal?.type !== "choice" ? null
    : { choice: goal.choice, confidence: goal.confidence, probabilities: goal.probabilities };
}

function exclusionsOf(context: GoalDigest | null): string[] {
  if (context === null) return [];
  if (context.decision !== undefined) return context.decision.excluded.map((row) => `${row.goal}: ${row.why}`);
  let audit: string | undefined;
  try { audit = context.audit; } catch { audit = undefined; }
  return (audit ?? "").split(/HP \d+: |\. Forecast /)[1]?.split("; ").filter((row) => row.includes("=excluded") || row.includes("=dominated")).slice(0, 24) ?? [];
}

type Draft = { -readonly [K in keyof DecisionEvidence]: DecisionEvidence[K] } & { commands: CommandEvidence[]; start: Look; worst: { hp: number; cause: string | null } };

function closed({ start: _start, worst: _worst, ...draft }: Draft, outcome: OutcomeEvidence | null): DecisionEvidence {
  const { commands } = draft;
  return { ...draft, outcome, commands: commands.length > COMMANDS_HEAD + COMMANDS_TAIL ? [...commands.slice(0, COMMANDS_HEAD), ...commands.slice(-COMMANDS_TAIL)] : [...commands] };
}

export interface EvidenceDeps {
  readonly store: KvStore;
  readonly now: () => number;
  /** A finished session, however it finished. Rejecting says it was not kept, and the stored copy stays for the next start. */
  onSession?(session: Session): void | Promise<void>;
  /** A decision whose outcome is known. */
  onOutcome?(decision: DecisionEvidence): void;
}

export interface Evidence {
  /** Look at the game at a controller call, before any command, or as the keyboard changes hands. */
  observe(view: FinalView): void;
  decided(record: DecisionRecord<GoalDigest>, view: AgentView | null): void;
  command(command: AgentCommand, view: AgentView): void;
  /** What the game said to the command that was actually sent. */
  result(code: string, accepted: boolean, turn: number): void;
  planEnded(end: PlanEnd): void;
  end(why: SessionEnd, reason: string, view?: FinalView | null): Session | null;
  session(): Session | null;
  /**
   * Close the sessions a crash, a closed page or a failed report left behind, and
   * return the character's newest. Another character's session is taken only when
   * it had finished or gone quiet, since it may be playing in another window.
   */
  recover(character: string): Promise<Session | null>;
  flush(): Promise<void>;
}

export function createEvidence(character: () => string, deps: EvidenceDeps): Evidence {
  let open: { -readonly [K in keyof Session]: Session[K] } | null = null;
  let recent: DecisionEvidence[] = [];
  let notable: DecisionEvidence[] = [];
  let current: Draft | null = null;
  let last: Look | null = null;
  let waiting: { readonly index: number; readonly from: Look } | null = null;
  let lastId = "";
  let writtenAt: number | null = null;
  let queued = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /* Every write of every session goes through one chain, so a late write can't undo an ending or land on the next session. */
  let writes: Promise<void> = Promise.resolve();

  function begin(seen: Look): void {
    const at = deps.now();
    const stamp = `${character()}/${at.toString(36)}`;
    /* Two sessions in one millisecond would share a report. The suffix is not a base 36 digit, so the time still reads back. */
    lastId = lastId === stamp || lastId.startsWith(`${stamp}-`) ? `${stamp}-${String(Number(lastId.slice(stamp.length + 1)) + 1)}` : stamp;
    writtenAt = null;
    recent = [];
    notable = [];
    current = null;
    waiting = null;
    open = {
      v: EVIDENCE_VERSION, id: lastId, character: character(), startedAt: at, startedTurn: seen.turn, startedDepth: seen.depth,
      endedAt: null, end: null, endReason: null, deepest: seen.depth, last: { at, turn: seen.turn, depth: seen.depth, hp: seen.hp, maxHp: seen.maxHp },
      counts: { decisions: 0, bySource: { model: 0, rules: 0, reflex: 0, recovery: 0 }, commands: 0, accepted: 0, rejected: 0, noEffect: 0 },
      goals: {}, recent, notable,
    };
  }

  function snapshot(): Session | null {
    return open === null ? null : { ...open, recent: [...recent], notable: [...notable] };
  }

  function later(work: () => Promise<void>): void {
    writes = writes.then(work).catch(() => {});
  }

  function stopTimer(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  /** Write the open session as it stands when the write starts, with the decision still being carried out. One waiting write covers every change before it. */
  function write(): void {
    stopTimer();
    if (queued) return;
    queued = true;
    later(async () => {
      queued = false;
      const value = snapshot();
      if (value === null) return;
      writtenAt = deps.now();
      await deps.store.set(OPEN_KEY(value.id), current === null ? value : { ...value, recent: [...value.recent, closed(current, null)] });
    });
  }

  /** There is something new to keep. The first write is immediate and the rest are spaced. */
  function changed(): void {
    if (open === null || timer !== null) return;
    const wait = writtenAt === null ? 0 : Math.min(CHECKPOINT_MS, writtenAt + CHECKPOINT_MS - deps.now());
    if (wait <= 0) { write(); return; }
    timer = setTimeout(write, wait);
    /* Node would wait for this before exiting. A page has no such handle. */
    (timer as { unref?: () => void }).unref?.();
  }

  function count(patch: Partial<Session["counts"]>): void {
    if (open !== null) open.counts = { ...open.counts, ...patch };
  }

  /** The look after a command says what the command did, as far as the character can tell. */
  function settle(seen: Look): void {
    if (current === null) return;
    if (seen.hp < current.worst.hp) current.worst = { hp: seen.hp, cause: pinned(seen) ?? (last === null ? null : pinned(last)) };
    if (waiting === null) return;
    const { index, from } = waiting;
    waiting = null;
    const command = current.commands[index];
    if (command === undefined) return;
    const observed = between(from, seen);
    current.commands[index] = { ...command, observed };
    if (open !== null && noEffect(observed)) count({ noEffect: open.counts.noEffect + 1 });
  }

  function finish(end: PlanEnd, seen: Look | null): void {
    if (current === null || open === null) return;
    const { start, worst } = current;
    const after = seen ?? last ?? start;
    const observed = between(start, after);
    const outcome: OutcomeEvidence = { ...observed, stop: end.stop, reason: end.reason, commands: end.commands, refused: end.refused, cause: worst.hp < start.hp ? worst.cause : null, died: after.dead };
    const done = closed(current, outcome);
    current = null;
    waiting = null;
    recent.push(done);
    if (recent.length > RECENT) recent.shift();
    if (outcome.died || observed.depth !== 0 || worst.hp - start.hp <= -0.25 * Math.max(1, start.maxHp) || outcome.refused > 0) {
      notable.push(done);
      /* The costliest decisions stay when the list is full, since they are what a review is for. */
      if (notable.length > NOTABLE) notable.splice(notable.reduce((least, row, index) => (row.outcome?.hp ?? 0) > (notable[least]!.outcome?.hp ?? 0) ? index : least, 0), 1);
    }
    const name = done.pick ?? "recover";
    const tally = open.goals[name] ?? { decisions: 0, commands: 0, refused: 0, turns: 0, hpLost: 0 };
    open.goals = { ...open.goals, [name]: { decisions: tally.decisions + 1, commands: tally.commands + end.commands, refused: tally.refused + end.refused, turns: tally.turns + Math.max(0, observed.turns), hpLost: tally.hpLost + Math.max(0, start.hp - worst.hp) } };
    deps.onOutcome?.(done);
    changed();
  }

  const self: Evidence = {
    observe(view) {
      const seen = look(view);
      if (open !== null && deps.now() - open.last.at > SESSION_IDLE_MS) self.end("timeout", "Nothing happened for ten minutes.");
      if (open !== null && open.character !== character()) self.end("interrupted", "Another character took over.");
      settle(seen);
      last = seen;
      if (open !== null) {
        open.last = { at: deps.now(), turn: seen.turn, depth: seen.depth, hp: seen.hp, maxHp: seen.maxHp };
        open.deepest = Math.max(open.deepest, seen.depth);
      }
    },
    decided(record, view) {
      const seen = view === null ? last : look(view);
      if (seen === null) return;
      if (open === null) begin(seen);
      if (current !== null) finish({ stop: "interrupted", reason: "another decision replaced it", commands: current.commandCount, refused: 0, hpBefore: null, hpAfter: null }, seen);
      const context = record.context as GoalDigest | null;
      const selection = context?.decision?.selection;
      const answer = answered(record);
      const source: AnswerSource = record.model !== null || answer !== null ? "model" : context?.decision !== undefined ? context.decision.kind : /^recovery|deadline expired/i.test(record.reflex ?? "") ? "recovery" : "reflex";
      const goal = record.answers["goal"];
      const counts = open!.counts;
      current = {
        n: counts.decisions + 1, at: deps.now(), turn: seen.turn, depth: seen.depth, hp: seen.hp, maxHp: seen.maxHp, creatures: seen.awake,
        ...(context?.decision === undefined ? {} : { frame: context.decision.frame }),
        source, model: record.model, ...(record.reflex === undefined ? {} : { reflex: record.reflex }),
        candidates: context?.decision?.candidates ?? (context?.offers ?? []).map((offer) => ({ id: offer.goal, goal: offer.goal, risk: offer.risk, ...(offer.forecast === undefined ? {} : { forecastLoss: offer.forecast.scenarioLoss }) })),
        exclusions: exclusionsOf(context), answer,
        pick: selection === undefined ? context?.fallback ?? context?.trace?.pick ?? (goal?.type === "choice" ? goal.choice : null) : context!.decision!.goal,
        ...(selection === undefined ? {} : { selection }),
        intention: record.outcome, commands: [], commandCount: 0, outcome: null, start: seen, worst: { hp: seen.hp, cause: null },
      };
      count({ decisions: counts.decisions + 1, bySource: { ...counts.bySource, [source]: counts.bySource[source] + 1 } });
      changed();
    },
    command(command, view) {
      const seen = look(view);
      last = seen;
      if (open === null || current === null) return;
      count({ commands: open.counts.commands + 1 });
      if (current.commands.length >= 64) current.commands.splice(COMMANDS_HEAD, 1);
      current.commands.push({ code: command.code, turn: seen.turn });
      current.commandCount += 1;
      waiting = { index: current.commands.length - 1, from: seen };
      changed();
    },
    result(code, accepted, _turn) {
      if (open === null) return;
      count(accepted ? { accepted: open.counts.accepted + 1 } : { rejected: open.counts.rejected + 1 });
      if (current === null || waiting === null) return;
      const command = current.commands[waiting.index];
      if (command === undefined) return;
      current.commands[waiting.index] = { ...command, accepted, ...(code === command.code ? {} : { submitted: code }) };
      changed();
    },
    planEnded(end) { finish(end, last); },
    end(why, reason, view) {
      if (open === null) return null;
      if (view !== undefined && view !== null) self.observe(view);
      if (open === null) return null;
      if (current !== null) finish({ stop: "interrupted", reason, commands: current.commandCount, refused: 0, hpBefore: null, hpAfter: null }, last);
      open.endedAt = deps.now();
      open.end = why;
      open.endReason = reason;
      const done = snapshot()!;
      open = null;
      stopTimer();
      /* The stored copy learns how the session ended before the report is tried, and goes only once the report is kept. */
      later(() => deps.store.set(OPEN_KEY(done.id), done));
      later(async () => {
        await deps.onSession?.(done);
        await deps.store.delete(OPEN_KEY(done.id));
      });
      return done;
    },
    session: snapshot,
    async recover(id) {
      let newest: Session | null = null;
      later(async () => {
        const left: { readonly key: string; readonly session: Session }[] = [];
        for (const key of await deps.store.keys(OPEN_PREFIX)) {
          const session = await deps.store.get(key) as Session | null | undefined;
          if (session?.v !== EVIDENCE_VERSION) continue;
          /* A session this page has already opened is not a leftover. */
          if (open !== null && open.id === session.id) continue;
          if (session.character === id || session.end !== null || deps.now() - session.last.at > SESSION_IDLE_MS) left.push({ key, session });
        }
        left.sort((a, b) => b.session.startedAt - a.session.startedAt);
        for (const [index, { key, session }] of left.entries()) {
          const done: Session = session.end !== null ? session : { ...session, endedAt: session.last.at, end: "interrupted", endReason: "The game closed before Squire gave the keyboard back." };
          try {
            await deps.onSession?.(done);
            if (newest === null && done.character === id) newest = done;
          } catch {
            /* Reports past the limit would be dropped anyway, so copies waiting to become reports stop at the same number. */
            if (index < KEPT_REPORTS) continue;
          }
          await deps.store.delete(key);
        }
      });
      await writes;
      return newest;
    },
    async flush() { if (open !== null) write(); await writes; },
  };
  return self;
}

/** Keep a finished report, and drop the oldest past the limit. It rejects only when the report itself was not stored. */
export async function keepReport(store: KvStore, id: string, report: unknown): Promise<void> {
  await store.set(`${REPORT_PREFIX}${id}`, report);
  try {
    const keys = await store.keys(REPORT_PREFIX);
    const when = (key: string): number => Number.parseInt(key.slice(key.lastIndexOf("/") + 1), 36) || 0;
    for (const key of keys.sort((a, b) => when(b) - when(a)).slice(KEPT_REPORTS)) await store.delete(key);
  } catch { /* The next report prunes again. */ }
}

export async function reports(store: KvStore): Promise<unknown[]> {
  const keys = await store.keys(REPORT_PREFIX);
  return Promise.all(keys.map((key) => store.get(key)));
}
