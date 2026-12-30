/**
 * Matched replays: the same frozen world played by different personas, answers
 * and seeds, through the real brain, planner and evidence recorder.
 *
 * No request leaves the process. A recorded answer is written as the JSON body a
 * System One server would send and goes through the same reply parser, so an
 * answer the live path would refuse is refused here too.
 */

import type { AgentActions, AgentCommand, AgentView } from "../host-adapter.js";
import { JEV, type AskResult, type Backend } from "../brain/backend.js";
import { createBrain, type Brain, type Planner, type Token } from "../brain/brain.js";
import type { GoalDigest } from "../brain/goals.js";
import { parseReply, type SystemOneRequest } from "../brain/systemone.js";
import { createTally } from "../brain/tally.js";
import { memoryStore, type KvStore } from "../memory/kv.js";
import { createEvidence, type DecisionEvidence, type Evidence, type Session } from "./evidence.js";

/** The parts of a described world a replay needs. */
export interface ReplayWorld {
  readonly view: AgentView;
  readonly act: AgentActions;
}

/** Odds a recorded answer gave per option. Options it did not name share what is left. */
export type RecordedAnswer = Readonly<Record<string, number>>;

/** The reply body a server would send for this request, with the recorded odds on its Choice questions. */
export function recordedReply(request: SystemOneRequest, recorded: RecordedAnswer, model = "recorded"): string {
  const answers: Record<string, unknown> = {};
  for (const [name, question] of Object.entries(request.questions)) {
    if (question.type === "noul") { answers[name] = { type: "noul", noul: recorded[name] ?? 0.5 }; continue; }
    if (question.type === "score") { answers[name] = { type: "score", score: recorded[name] ?? 0, confidence: 0.5, probabilities: {} }; continue; }
    const options = Object.keys(question.criteria);
    const named = options.filter((option) => recorded[option] !== undefined);
    const rest = options.filter((option) => recorded[option] === undefined);
    const left = Math.max(0, 1 - named.reduce((sum, option) => sum + recorded[option]!, 0));
    const weights = options.map((option) => [option, recorded[option] ?? left / Math.max(1, rest.length)] as const);
    const total = weights.reduce((sum, [, weight]) => sum + weight, 0) || 1;
    const probabilities = Object.fromEntries(weights.map(([option, weight]) => [option, weight / total]));
    const choice = weights.reduce((best, row) => row[1] > best[1] ? row : best)[0];
    answers[name] = { type: "choice", choice, confidence: probabilities[choice], probabilities };
  }
  return JSON.stringify({ model, answers, usage: { input_tokens: 100, output_tokens: 5 } });
}

export interface Transport {
  send(request: SystemOneRequest): Promise<AskResult>;
  readonly requests: readonly SystemOneRequest[];
}

/** A transport that answers from a recording, or fails the way an unreachable server does. */
export function recordedTransport(answer: RecordedAnswer | string | null | ((request: SystemOneRequest, n: number) => RecordedAnswer | string | null), model = "recorded"): Transport {
  const requests: SystemOneRequest[] = [];
  return {
    requests,
    async send(request) {
      requests.push(request);
      const recorded = typeof answer === "function" ? answer(request, requests.length) : answer;
      if (recorded === null) return { ok: false, latencyMs: 0, failure: { kind: "unreachable", message: "No server answered.", retryable: true } };
      const body = JSON.stringify(request);
      const parsed = parseReply(request, body, typeof recorded === "string" ? recorded : recordedReply(request, recorded, model));
      return parsed.ok ? { ok: true, answers: parsed.answers, usage: parsed.usage, model: parsed.model, latencyMs: 0, server: "recording" }
        : { ok: false, latencyMs: 0, failure: { kind: "bad-reply", message: parsed.problem, retryable: true } };
    },
  };
}

export interface ReplayOptions {
  readonly planner: Planner<GoalDigest>;
  /** Null plays by Squire's own rules and has no transport at all. */
  readonly transport: Transport | null;
  readonly backend?: Backend;
  readonly store?: KvStore;
  readonly now?: () => number;
  /** The input token the game reports. Without it, each command moves the revision on. */
  readonly token?: () => Token | null;
  readonly character?: string;
  readonly onSession?: (session: Session) => void;
}

export interface Rig {
  readonly brain: Brain;
  readonly evidence: Evidence;
  readonly log: string[];
  readonly decisions: DecisionEvidence[];
  /** One controller call, waiting for an answer in flight. Null when nothing was sent. */
  step(world: ReplayWorld): Promise<AgentCommand | null>;
}

/** The brain, the recorder and a transport, joined the way the runtime joins them. */
export function replayRig(options: ReplayOptions): Rig {
  const now = options.now ?? (() => 0);
  const log: string[] = [];
  const decisions: DecisionEvidence[] = [];
  let seen: AgentView | null = null;
  let revision = 0;
  const evidence = createEvidence(() => options.character ?? "replay", { store: options.store ?? memoryStore(), now, onOutcome: (row) => { decisions.push(row); }, ...(options.onSession === undefined ? {} : { onSession: options.onSession }) });
  const brain = createBrain<GoalDigest>({
    backend: options.backend ?? JEV, planner: options.planner, rulesOnly: options.transport === null, tally: createTally({ perSessionUsd: 0, perDayUsd: 0 }),
    send: (request) => options.transport === null ? Promise.reject(new Error("a rules replay sent a request")) : options.transport.send(request),
    token: options.token ?? (() => ({ epoch: 0, revision })), now, log: (line) => log.push(line), status: () => {},
    onDecision: (record) => evidence.decided(record, seen), onPlanEnd: (end) => evidence.planEnded(end), onCommand: (command, view) => evidence.command(command, view),
    gauge: (view) => ({ turn: view.turn(), hp: view.player().hp, depth: view.player().depth }),
  });
  return {
    brain, evidence, log, decisions,
    async step(world) {
      for (let attempt = 0; attempt < 4; attempt++) {
        seen = world.view;
        evidence.observe(world.view);
        const command = brain.controller(world.view, world.act);
        if (command !== null) { revision += 1; return command; }
        await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      }
      return null;
    },
  };
}

export interface ForkResult {
  readonly decision: DecisionEvidence;
  readonly command: AgentCommand | null;
  readonly asked: number;
  readonly log: readonly string[];
}

/** Play one decision of a frozen fork and return what was decided and what was sent. */
export async function playFork(world: ReplayWorld, options: ReplayOptions): Promise<ForkResult> {
  const rig = replayRig(options);
  const command = await rig.step(world);
  const session = rig.evidence.end("quit", "the fork was played");
  const decision = session?.recent.at(-1);
  if (decision === undefined) throw new Error("the fork made no decision");
  return { decision, command, asked: options.transport?.requests.length ?? 0, log: rig.log };
}
