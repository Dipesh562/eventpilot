import { formatINR } from "../format";
import type { BudgetLine, Change, Draft, Issue, PlanStatus } from "../schema";
import { getBudgetLineTotal } from "./budget";

function findMatchingIssueId(
  itemId: string,
  preferredAreas: string[],
  issues: ReadonlyArray<Issue>,
): string {
  const needle = itemId.toLowerCase();
  const byIdMention = issues.find(
    (issue) =>
      issue.evidence.toLowerCase().includes(needle) || issue.fix.toLowerCase().includes(needle),
  );
  if (byIdMention) return byIdMention.id;

  const byArea = issues.find((issue) =>
    preferredAreas.some((area) => issue.area.toLowerCase().includes(area)),
  );
  if (byArea) return byArea.id;

  const critical = issues.find((issue) => issue.severity === "critical");
  return critical?.id ?? issues[0]?.id ?? "REPAIR";
}

function formatBudgetLineSummary(line: BudgetLine): string {
  return `${line.category}: ${line.item} (${line.quantity} × ${formatINR(line.unitCost)} = ${formatINR(getBudgetLineTotal(line))})`;
}

interface CollectionDiffConfig<T> {
  prevItems: ReadonlyArray<T>;
  nextItems: ReadonlyArray<T>;
  getKey: (item: T) => string;
  isChanged: (prevItem: T, nextItem: T) => boolean;
  addedWhat: (item: T, key: string) => string;
  updatedWhat: (item: T, key: string) => string;
  removedWhat: (item: T, key: string) => string;
  missingLabel: string;
  formatItem: (item: T) => string;
  preferredAreas: string[];
}

function diffCollection<T>(
  config: CollectionDiffConfig<T>,
  round: number,
  issues: ReadonlyArray<Issue>,
  nextId: () => string,
): Change[] {
  const prevMap = new Map(config.prevItems.map((item) => [config.getKey(item), item]));
  const nextMap = new Map(config.nextItems.map((item) => [config.getKey(item), item]));
  const changes: Change[] = [];

  for (const [key, nextItem] of nextMap) {
    const oldItem = prevMap.get(key);
    const issueId = findMatchingIssueId(key, config.preferredAreas, issues);
    if (!oldItem) {
      changes.push({
        id: nextId(),
        round,
        issueId,
        what: config.addedWhat(nextItem, key),
        before: config.missingLabel,
        after: config.formatItem(nextItem),
      });
    } else if (config.isChanged(oldItem, nextItem)) {
      changes.push({
        id: nextId(),
        round,
        issueId,
        what: config.updatedWhat(nextItem, key),
        before: config.formatItem(oldItem),
        after: config.formatItem(nextItem),
      });
    }
  }

  for (const [key, oldItem] of prevMap) {
    if (!nextMap.has(key)) {
      changes.push({
        id: nextId(),
        round,
        issueId: findMatchingIssueId(key, config.preferredAreas, issues),
        what: config.removedWhat(oldItem, key),
        before: config.formatItem(oldItem),
        after: "Removed",
      });
    }
  }

  return changes;
}

function scheduleDiffConfig(prev: Draft, next: Draft): CollectionDiffConfig<Draft["schedule"][number]> {
  return {
    prevItems: prev.schedule,
    nextItems: next.schedule,
    getKey: (s) => s.id,
    isChanged: (a, b) =>
      a.start !== b.start ||
      a.end !== b.end ||
      a.activity !== b.activity ||
      a.location !== b.location ||
      a.ownerRole !== b.ownerRole,
    addedWhat: (s, id) => `Added schedule ${id} (${s.activity})`,
    updatedWhat: (s, id) => `Schedule ${id} (${s.activity})`,
    removedWhat: (s, id) => `Removed schedule ${id} (${s.activity})`,
    missingLabel: "Not scheduled",
    formatItem: (s) => `${s.start}–${s.end} · ${s.location} (${s.ownerRole})`,
    preferredAreas: ["schedule", "safety", "crowd"],
  };
}

function budgetDiffConfig(prev: Draft, next: Draft): CollectionDiffConfig<Draft["budget"][number]> {
  return {
    prevItems: prev.budget,
    nextItems: next.budget,
    getKey: (b) => b.id,
    isChanged: (a, b) =>
      a.category !== b.category ||
      a.item !== b.item ||
      a.quantity !== b.quantity ||
      a.unitCost !== b.unitCost,
    addedWhat: (b, id) => `Added budget ${id} (${b.item})`,
    updatedWhat: (b, id) => `Budget ${id} (${b.item})`,
    removedWhat: (b, id) => `Removed budget ${id} (${b.item})`,
    missingLabel: "Not included",
    formatItem: formatBudgetLineSummary,
    preferredAreas: ["budget", "safety", "logistics"],
  };
}

function checklistDiffConfig(prev: Draft, next: Draft): CollectionDiffConfig<Draft["checklist"][number]> {
  return {
    prevItems: prev.checklist,
    nextItems: next.checklist,
    getKey: (c) => c.taskId,
    isChanged: (a, b) =>
      a.action !== b.action ||
      a.ownerRole !== b.ownerRole ||
      a.daysBeforeEvent !== b.daysBeforeEvent,
    addedWhat: (_c, taskId) => `Added checklist ${taskId}`,
    updatedWhat: (_c, taskId) => `Checklist ${taskId}`,
    removedWhat: (_c, taskId) => `Removed checklist ${taskId}`,
    missingLabel: "Missing",
    formatItem: (c) => `${c.action} (${c.ownerRole}, ${c.daysBeforeEvent}d before)`,
    preferredAreas: ["checklist", "tasks"],
  };
}

/** Computes exact deterministic schedule, budget, and checklist diffs between two draft versions. */
export function diffDrafts(
  prev: Draft,
  next: Draft,
  round = 1,
  issues: ReadonlyArray<Issue> = [],
): Change[] {
  let seq = 1;
  const nextId = (): string => `C${round}-${seq++}`;

  return [
    ...diffCollection(scheduleDiffConfig(prev, next), round, issues, nextId),
    ...diffCollection(budgetDiffConfig(prev, next), round, issues, nextId),
    ...diffCollection(checklistDiffConfig(prev, next), round, issues, nextId),
  ];
}

/** Computes the honest top-level verification status from feasibility and remaining issues. */
export function determinePlanStatus(params: {
  feasible: boolean;
  remainingIssues: ReadonlyArray<Issue>;
  criticSucceeded: boolean;
}): PlanStatus {
  if (!params.feasible) return "Not feasible as entered";
  const hasCritical = params.remainingIssues.some((issue) => issue.severity === "critical");
  if (hasCritical) return "Needs your decision";
  if (!params.criticSucceeded) return "Partially checked";
  return "Checks passed";
}
