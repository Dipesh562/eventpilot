import { MAX_REPAIR_ROUNDS } from "../constants";
import type {
  Change,
  Draft,
  EventInput,
  FeasibilityResult,
  Issue,
  MastermindPlan,
} from "../schema";
import { determinePlanStatus, diffDrafts, runCodeChecks } from "../validators";
import { mergeCriticIssues, toStepError } from "./client";
import type {
  AgentCaller,
  OrchestrationResult,
  PushEventFn,
  StepError,
  TimelineEvent,
} from "./types";

async function runCriticStep(params: {
  input: EventInput;
  plan: MastermindPlan;
  draft: Draft;
  ruleIssues: Issue[];
  previousAiIssues: Issue[];
  callAgent: AgentCaller;
  pushEvent: PushEventFn;
  isRecheck: boolean;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  activeAiIssues: Issue[];
  newlyResolvedIds: string[];
  error?: StepError;
}> {
  const { input, plan, draft, ruleIssues, previousAiIssues, callAgent, pushEvent, isRecheck, signal } =
    params;

  pushEvent(
    "Devil's Advocate",
    "running",
    isRecheck
      ? `Re-auditing Draft v${draft.version} against prior findings...`
      : "Auditing safety, setup buffers, crowd flow, and missing essentials...",
  );

  try {
    const criticOut = await callAgent(
      { step: "critic", input, plan, draft, ruleIssues, previousIssues: previousAiIssues },
      signal,
    );
    const merged = mergeCriticIssues(previousAiIssues, criticOut);
    const hasCritical = merged.activeAiIssues.some((i) => i.severity === "critical");
    const doneMsg = isRecheck
      ? merged.activeAiIssues.length === 0
        ? "All AI judgement checks cleared."
        : `${merged.activeAiIssues.length} judgement issue(s) remain open.`
      : merged.activeAiIssues.length === 0
        ? "No judgement flaws found."
        : `Flagged ${merged.activeAiIssues.length} judgement issue(s).`;

    pushEvent("Devil's Advocate", hasCritical ? "warning" : "done", doneMsg);
    return { ok: true, ...merged };
  } catch (err: unknown) {
    const error = toStepError("critic", err);
    pushEvent(
      "Devil's Advocate",
      "error",
      isRecheck
        ? `Re-audit failed (${error.message}). Keeping Draft v${draft.version}.`
        : `AI review failed (${error.message}). Keeping deterministic rule results.`,
    );
    return { ok: false, activeAiIssues: previousAiIssues, newlyResolvedIds: [], error };
  }
}

async function executeRepairRound(params: {
  round: number;
  input: EventInput;
  plan: MastermindPlan;
  draft: Draft;
  issues: Issue[];
  callAgent: AgentCaller;
  pushEvent: PushEventFn;
  signal?: AbortSignal;
}): Promise<
  | { ok: true; nextDraft: Draft; roundChanges: Change[]; notes: string[] }
  | { ok: false; error: StepError }
> {
  const { round, input, plan, draft, issues, callAgent, pushEvent, signal } = params;
  const criticalCount = issues.filter((i) => i.severity === "critical").length;

  pushEvent(
    "Workhorse",
    "running",
    `Repair round ${round} of ${MAX_REPAIR_ROUNDS}: addressing ${criticalCount} critical issue(s)...`,
  );

  try {
    const repairOut = await callAgent({ step: "repair", input, plan, draft, issues }, signal);
    const nextDraft: Draft = {
      version: draft.version + 1,
      schedule: repairOut.schedule,
      budget: repairOut.budget,
      checklist: repairOut.checklist,
    };
    const roundChanges = diffDrafts(draft, nextDraft, round, issues);
    pushEvent(
      "Workhorse",
      "done",
      `Draft v${nextDraft.version} produced with ${roundChanges.length} logged change(s).`,
    );
    return { ok: true, nextDraft, roundChanges, notes: repairOut.notes };
  } catch (err: unknown) {
    const error = toStepError("repair", err);
    pushEvent(
      "Workhorse",
      "error",
      `Repair round ${round} failed (${error.message}). Keeping Draft v${draft.version}.`,
    );
    return { ok: false, error };
  }
}

interface LoopMutableState {
  draft: Draft;
  ruleResult: ReturnType<typeof runCodeChecks>;
  activeAiIssues: Issue[];
  criticSucceeded: boolean;
  lastError?: StepError;
  resolvedIssueIds: Set<string>;
  changes: Change[];
  notes: string[];
  repairRounds: number;
  combinedIssues: Issue[];
}

async function runSingleRepairCycle(
  state: LoopMutableState,
  ctx: { input: EventInput; plan: MastermindPlan; today: string; callAgent: AgentCaller; pushEvent: PushEventFn; signal?: AbortSignal },
): Promise<boolean> {
  const nextRound = state.repairRounds + 1;
  const repairOutcome = await executeRepairRound({
    round: nextRound,
    input: ctx.input,
    plan: ctx.plan,
    draft: state.draft,
    issues: state.combinedIssues,
    callAgent: ctx.callAgent,
    pushEvent: ctx.pushEvent,
    signal: ctx.signal,
  });

  if (!repairOutcome.ok) {
    state.lastError = repairOutcome.error;
    return false;
  }

  state.repairRounds = nextRound;
  state.draft = repairOutcome.nextDraft;
  state.changes.push(...repairOutcome.roundChanges);
  state.notes.push(...repairOutcome.notes);

  state.ruleResult = runCodeChecks(ctx.input, ctx.plan, state.draft, ctx.today);
  ctx.pushEvent(
    "Code Rules",
    state.ruleResult.hasCritical ? "warning" : "done",
    `Re-check: ${state.ruleResult.passedCount} of ${state.ruleResult.totalCount} deterministic checks passed.`,
  );

  const recheck = await runCriticStep({
    input: ctx.input,
    plan: ctx.plan,
    draft: state.draft,
    ruleIssues: state.ruleResult.issues,
    previousAiIssues: state.activeAiIssues,
    callAgent: ctx.callAgent,
    pushEvent: ctx.pushEvent,
    isRecheck: true,
    signal: ctx.signal,
  });

  state.criticSucceeded = recheck.ok;
  if (!recheck.ok) {
    state.lastError = recheck.error;
    state.combinedIssues = [...state.ruleResult.issues, ...state.activeAiIssues];
    return false;
  }

  state.lastError = undefined;
  for (const id of recheck.newlyResolvedIds) state.resolvedIssueIds.add(id);
  state.activeAiIssues = recheck.activeAiIssues;
  state.combinedIssues = [...state.ruleResult.issues, ...state.activeAiIssues];
  return true;
}

/** Runs code rules, Devil's Advocate review, and up to MAX_REPAIR_ROUNDS targeted fixes. */
export async function runAuditAndRepairLoop(params: {
  input: EventInput;
  plan: MastermindPlan;
  initialDraft: Draft;
  today: string;
  feasibility: FeasibilityResult;
  callAgent: AgentCaller;
  pushEvent: PushEventFn;
  timeline: TimelineEvent[];
  initialChanges?: Change[];
  initialNotes?: string[];
  signal?: AbortSignal;
}): Promise<OrchestrationResult> {
  const { input, plan, today, feasibility, callAgent, pushEvent, timeline, signal } = params;
  const initialRules = runCodeChecks(input, plan, params.initialDraft, today);
  pushEvent(
    "Code Rules",
    initialRules.hasCritical ? "warning" : "done",
    `${initialRules.passedCount} of ${initialRules.totalCount} deterministic checks passed.`,
  );

  const initialCritic = await runCriticStep({
    input,
    plan,
    draft: params.initialDraft,
    ruleIssues: initialRules.issues,
    previousAiIssues: [],
    callAgent,
    pushEvent,
    isRecheck: false,
    signal,
  });

  const state: LoopMutableState = {
    draft: params.initialDraft,
    ruleResult: initialRules,
    activeAiIssues: initialCritic.activeAiIssues,
    criticSucceeded: initialCritic.ok,
    lastError: initialCritic.error,
    resolvedIssueIds: new Set<string>(),
    changes: [...(params.initialChanges ?? [])],
    notes: [...(params.initialNotes ?? [])],
    repairRounds: 0,
    combinedIssues: [...initialRules.issues, ...initialCritic.activeAiIssues],
  };

  while (
    state.combinedIssues.some((issue) => issue.severity === "critical") &&
    state.repairRounds < MAX_REPAIR_ROUNDS
  ) {
    const keepGoing = await runSingleRepairCycle(state, { input, plan, today, callAgent, pushEvent, signal });
    if (!keepGoing) break;
  }

  const status = determinePlanStatus({
    feasible: true,
    remainingIssues: state.combinedIssues,
    criticSucceeded: state.criticSucceeded,
  });

  pushEvent(
    "System",
    status === "Checks passed" ? "done" : "warning",
    `Finished: ${status} (${state.ruleResult.passedCount} of ${state.ruleResult.totalCount} code checks passed).`,
  );

  return {
    input,
    today,
    status,
    feasibility,
    plan,
    draft: state.draft,
    checks: state.ruleResult.checks,
    passedCount: state.ruleResult.passedCount,
    totalCount: state.ruleResult.totalCount,
    issues: state.combinedIssues,
    resolvedIssueIds: Array.from(state.resolvedIssueIds),
    changes: state.changes,
    repairRounds: state.repairRounds,
    notes: state.notes,
    criticSucceeded: state.criticSucceeded,
    timeline,
    error: state.lastError,
  };
}

