import type { PlanEnd } from "../brain/brain.js";
import type { ChaosRecord } from "../brain/chaos.js";
import type { RegretRecord } from "../brain/regret.js";
import type { KvStore } from "./kv.js";

/** Related parts retain their fields because the host truncates individual log lines. */
export function writeRecord(log: (line: string) => void, record: Readonly<Record<string, unknown>>): void {
  const encode = (value: unknown) => JSON.stringify(value, (_key, entry: unknown) => typeof entry === "number" ? Number.isFinite(entry) ? Math.round(entry * 1000) / 1000 : "unknown" : entry);
  const names = new Set(["event", "id", "character", "frame", "token", "turn", "depth", "levelId"]);
  const base = Object.fromEntries(Object.entries(record).filter(([name]) => names.has(name)));
  let index = 0;
  let part: Record<string, unknown> = { ...base, part: index };
  const fits = (value: unknown) => encode(value).length <= 1800;
  const flush = () => {
    if (Object.keys(part).length <= Object.keys(base).length + 1) return;
    log(encode(part));
    part = { ...base, part: ++index };
  };
  for (const [name, value] of Object.entries(record)) {
    if (names.has(name)) continue;
    if (fits({ ...part, [name]: value })) { part[name] = value; continue; }
    flush();
    if (fits({ ...part, [name]: value })) { part[name] = value; continue; }
    if (Array.isArray(value)) {
      for (const [rowIndex, row] of value.entries()) {
        const rows = [...(part[name] as unknown[] | undefined ?? []), row];
        if (!fits({ ...part, [name]: rows })) flush();
        if (fits({ ...part, [name]: [row] })) part[name] = [...(part[name] as unknown[] | undefined ?? []), row];
        else {
          const json = encode(row);
          for (let offset = 0; offset < json.length; offset += 500) {
            part = { ...base, part: index, field: name, row: rowIndex, offset, json: json.slice(offset, offset + 500) };
            flush();
          }
        }
      }
    } else {
      const json = encode(value);
      for (let offset = 0; offset < json.length; offset += 500) {
        part = { ...base, part: index, field: name, offset, json: json.slice(offset, offset + 500) };
        flush();
      }
    }
  }
  flush();
}

type DiagnosticRecord = Readonly<Record<string, unknown>>;

const diagnosticSessions = new WeakMap<(line: string) => void, { definitions: Map<string, string>; schemaWritten: boolean }>();

/** The signature describes a choice rather than the clock that evaluated it. */
function decisionSignature(record: DiagnosticRecord): string {
  const coarse = (value: unknown, step: number) => typeof value === "number" && Number.isFinite(value) ? Math.round(value / step) * step : value;
  const sorted = (rows: unknown[][]) => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const candidates = Array.isArray(record.candidates) ? sorted(record.candidates.map((row: unknown[]) => record.event === "offer-set"
    ? [row[0], coarse(row[1], 0.25), coarse(row[2], 5), coarse(row[3], 5), row[4]]
    : [row[0], coarse(row[1], 5), row[2]])) : [];
  const requirements = Array.isArray(record.requirements) ? sorted(record.requirements.map((row: Record<string, unknown>) => [row.name, row.accepted, row.satisfiable])) : record.unmet;
  return JSON.stringify({ character: record.character, depth: record.depth, levelId: record.levelId, destination: record.destination,
    decision: record.decision, allowed: record.allowed, actionable: record.actionable, routeChecked: record.routeChecked,
    reason: record.reason, candidates, requirements, blockers: Array.isArray(record.blockers) ? [...record.blockers].sort() : record.blockers,
    exclusions: Array.isArray(record.exclusions) ? sorted(record.exclusions.map((row: unknown[]) => [...row])) : record.exclusions });
}

export function createDiagnosticLog(log: (line: string) => void, now: () => number = Date.now) {
  const session = diagnosticSessions.get(log) ?? { definitions: new Map<string, string>(), schemaWritten: false };
  diagnosticSessions.set(log, session);
  const definitions = session.definitions;
  const intern = (field: string, value: unknown): string => {
    const text = JSON.stringify(value);
    let hash = 2166136261;
    for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
    let id = `${field === "text" ? "q" : "w"}${(hash >>> 0).toString(36)}`;
    while (definitions.has(id) && definitions.get(id) !== text) id += "x";
    if (!definitions.has(id)) {
      definitions.set(id, text);
      writeRecord(log, { event: field === "text" ? "diagnostic-source" : "diagnostic-context", id, [field]: value });
    }
    return id;
  };
  const write = (record: DiagnosticRecord): void => {
    if (!["descent-decision", "town-decision", "offer-set", "level-arrival"].includes(String(record.event))) { writeRecord(log, record); return; }
    if (!session.schemaWritten) {
      session.schemaWritten = true;
      writeRecord(log, { event: "diagnostic-schema", id: "diagnostics1", unmet: ["name", "value", "threshold", "satisfiable", "source"] });
    }
    const { requirements, sources, unmet, blockers, persona: _persona, quirks: _quirks, frame: _frame, token: _token, levelId: _levelId,
      levelMinutes: _minutes, levelTurns: _turns, restlessness: _restlessness, part: _part, ...rest } = record;
    const rows = Array.isArray(requirements) ? requirements as Record<string, unknown>[] : [];
    const gaps = Array.isArray(unmet) ? unmet as Record<string, unknown>[] : rows.filter((row) => !row.accepted);
    const pending: Record<string, unknown>[] = [...gaps, ...(Array.isArray(blockers) ? blockers.filter((name) => !gaps.some((row) => row.name === name)).map((name) => ({ name, value: 0, threshold: 1 })) : [])];
    const compact = pending.map((gap) => {
      const row = rows.find((row) => row.name === gap.name) ?? gap;
      const why = row.why ?? (Array.isArray(sources) && typeof row.source === "number" ? sources[row.source] : undefined);
      return [gap.name, gap.value, gap.effective ?? gap.threshold, row.satisfiable ?? null, typeof why === "string" ? intern("text", why) : null];
    });
    const compactRecord: Record<string, unknown> = { ...rest };
    if (compactRecord.weights !== undefined) compactRecord.weights = intern("weights", compactRecord.weights);
    if (Array.isArray(compactRecord.exclusions)) compactRecord.exclusions = compactRecord.exclusions.map((row: unknown[]) => [row[0], typeof row[1] === "string" ? intern("text", row[1]) : row[1]]);
    if (!compactRecord.repeats) { delete compactRecord.repeats; delete compactRecord.firstTurn; delete compactRecord.lastTurn; }
    writeRecord(log, { event: rest.event, id: rest.id, character: rest.character, turn: rest.turn, depth: rest.depth, unmet: compact, ...compactRecord });
  };
  let routine: { signature: string; at: number } | null = null;
  const counters = new Map(["descent-decision", "town-decision", "offer-set"].map((event) => [event, { emitted: 0, suppressed: 0 }]));
  const takeCounters = (): Record<string, { emitted: number; suppressed: number }> => {
    const result = Object.fromEntries([...counters].map(([event, count]) => [event, { ...count }]));
    for (const count of counters.values()) { count.emitted = 0; count.suppressed = 0; }
    return result;
  };
  const decisions = new Map<string, { signature: string; at: number; turn: number; repeats: number; firstTurn: unknown; lastTurn: unknown }>();
  const repeat = (event: string, turn: number, scale: number): boolean => {
    const previous = decisions.get(event);
    if (previous === undefined || turn < previous.turn || now() - previous.at >= 30000 * scale) return false;
    if (previous.repeats === 0) previous.firstTurn = turn;
    previous.repeats += 1;
    const count = counters.get(event);
    if (count !== undefined) count.suppressed += 1;
    previous.lastTurn = turn;
    previous.turn = turn;
    return true;
  };
  return {
    repeat,
    write,
    takeCounters,
    actionCommand(record: DiagnosticRecord, situation: string, exploreStep: boolean): boolean {
      const signature = JSON.stringify([record.character, record.depth, record.levelId, record.goal, record.command, situation]);
      if (exploreStep && routine?.signature === signature && now() - routine.at < 1000) return false;
      routine = exploreStep ? { signature, at: now() } : null;
      writeRecord(log, record);
      return true;
    },
    decision(record: DiagnosticRecord, scale: number, emit: (record: DiagnosticRecord) => void = write): void {
      const event = String(record.event);
      const signature = decisionSignature(record);
      const previous = decisions.get(event);
      const turn = Number(record.turn);
      const same = previous?.signature === signature && turn >= previous.turn;
      if (same && repeat(event, turn, scale)) return;
      emit({ ...record, repeats: same ? previous.repeats : 0,
        firstTurn: same && previous.repeats > 0 ? previous.firstTurn : record.turn,
        lastTurn: same && previous.repeats > 0 ? previous.lastTurn : record.turn,
        ...(!same && previous !== undefined && previous.repeats > 0 ? { previousRepeats: { count: previous.repeats, firstTurn: previous.firstTurn, lastTurn: previous.lastTurn } } : {}) });
      const count = counters.get(event);
      if (count !== undefined) count.emitted += 1;
      decisions.set(event, { signature, at: now(), turn, repeats: 0, firstTurn: record.turn, lastTurn: record.turn });
    },
  };
}

export interface LoggedDecision {
  readonly id: string;
  readonly runId: string;
  readonly seq: number;
  readonly at: number;
  readonly turn: number;
  readonly trigger: string;
  readonly backend: string;
  readonly question: string;
  readonly choice: string;
  readonly confidence: number | null;
  readonly probs: Readonly<Record<string, number>> | null;
  readonly state: Readonly<Record<string, unknown>>;
  /** A hash of the state as sent, absent when no model was asked. */
  readonly stateHash?: string;
  readonly requestTokens?: number;
  readonly action?: import("../brain/forecast.js").ActionBinding;
  readonly forecast?: import("../brain/forecast.js").TacticalAlternative;
  /** The answer's cache key: the model, the question pack version, the state hash and the goal policy version. Absent when no model was asked. */
  readonly answerKey?: string;
  readonly options: readonly string[];
  readonly plan: string;
  readonly latencyMs: number;
  /** The address that answered, when the backend has more than one. */
  readonly server?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedTokens: boolean;
  /** How the decision's plan ended, in one line; null until it ends, and for good if the player took the keyboard first. */
  readonly outcome: string | null;
  /** Why no model was asked, when Squire decided alone. */
  readonly reflex?: string;
  /** The survival goal Squire took after the model chose none of the offers. */
  readonly fallback?: string;
  /** The tactical pack in a fight: the escape gate's answer and band, options pruned before asking, an unsure answer's fallback, and a loop found before deciding. Kept on this machine only. */
  readonly tactical?: {
    readonly escape?: { readonly p: number | null; readonly low: number; readonly high: number; readonly band?: string };
    readonly pruned?: readonly string[];
    readonly lowConfidence?: string;
    readonly loop?: { readonly kind: string; readonly tactic: string | null; readonly fellBack: boolean };
  };
  /** The Law to Chaos draw behind the choice: the method, the temperature or the dice, the top option and the pick. Kept on this machine only. */
  readonly chaos?: ChaosRecord;
  /** The goal gate's price for the pick (extra risk over the safest option of its class, the confidence asked for, the answer's confidence and margin) and whether the safer option was taken. Kept on this machine only. */
  readonly regret?: RegretRecord;
  /** The same ending in full, kept on this machine for measuring later decisions. */
  readonly result?: PlanEnd;
  readonly persona?: { readonly best: string; readonly inCharacter: string; readonly blended: string; readonly strength: number; readonly removed: boolean };
}

export type DecisionInput = Omit<LoggedDecision, "id" | "runId" | "seq" | "outcome" | "result"> & { readonly outcome?: string | null };

const CHUNK = 200;
const LIMIT = 20_000;
const PREFIX = "squire/log/";

function prefix(runId: string): string { return `${PREFIX}${runId}/`; }
function chunkKey(runId: string, index: number): string { return `${prefix(runId)}${String(index).padStart(8, "0")}`; }

/** Chunk numbers follow sequence numbers so trimming does not renumber stored history. */
export function createDecisionLog(store: KvStore, runId: string) {
  let entries: LoggedDecision[] = [];
  let nextSeq = 0;
  const dirty = new Set<number>();
  const removed = new Set<number>();

  return {
    append(input: DecisionInput): string {
      const seq = nextSeq++;
      const id = `${runId}/${String(seq)}`;
      entries.push({ ...input, id, runId, seq, outcome: input.outcome ?? null });
      dirty.add(Math.floor(seq / CHUNK));
      while (entries.length > LIMIT) {
        const index = Math.floor(entries[0]!.seq / CHUNK);
        entries = entries.filter((entry) => Math.floor(entry.seq / CHUNK) !== index);
        removed.add(index);
        dirty.delete(index);
      }
      return id;
    },
    attachOutcome(id: string, outcome: string, result?: PlanEnd): void {
      const index = entries.findIndex((entry) => entry.id === id);
      if (index < 0) return;
      const old = entries[index]!;
      entries[index] = { ...old, outcome, ...(result === undefined ? {} : { result }) };
      dirty.add(Math.floor(old.seq / CHUNK));
    },
    records(): readonly LoggedDecision[] { return entries.slice(); },
    async flush(): Promise<void> {
      for (const index of [...removed].sort((a, b) => a - b)) {
        await store.delete(chunkKey(runId, index));
        removed.delete(index);
      }
      for (const index of [...dirty].sort((a, b) => a - b)) {
        const chunk = entries.filter((entry) => Math.floor(entry.seq / CHUNK) === index);
        if (chunk.length) await store.set(chunkKey(runId, index), chunk);
        dirty.delete(index);
      }
    },
    exportJsonl(): string { return entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length ? "\n" : ""); },
    async load(): Promise<void> {
      const keys = await store.keys(prefix(runId));
      const loaded: LoggedDecision[] = [];
      for (const key of keys.sort()) {
        const chunk = await store.get(key);
        if (Array.isArray(chunk)) loaded.push(...chunk as LoggedDecision[]);
      }
      entries = loaded.sort((a, b) => a.seq - b.seq).slice(-LIMIT);
      nextSeq = (entries.at(-1)?.seq ?? -1) + 1;
      dirty.clear();
      removed.clear();
      for (const key of keys) {
        const index = Number(key.slice(prefix(runId).length));
        if (Number.isInteger(index) && !entries.some((entry) => Math.floor(entry.seq / CHUNK) === index)) removed.add(index);
      }
    },
  };
}

export async function listRuns(store: KvStore): Promise<string[]> {
  const keys = await store.keys(PREFIX);
  return [...new Set(keys.map((key) => key.slice(PREFIX.length).split("/")[0]).filter((id): id is string => !!id))].sort();
}

export async function deleteRun(store: KvStore, runId: string): Promise<void> {
  for (const key of await store.keys(prefix(runId))) await store.delete(key);
}
