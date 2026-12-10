// Complete the AI plan before it is previewed or applied. Only tabs in the
// input snapshot are accepted; omissions and explicit skips get a fallback.
import { isGroupableTab } from "./tabs.mjs";

export const completeGroupingPlan = (plan, tabs, { fresh = false } = {}) => {
  const eligible = tabs.filter(t => !t._tab || isGroupableTab(t._tab));
  const allowed = new Set(eligible);
  const seen = new Set();
  const take = tab => {
    if (!allowed.has(tab) || seen.has(tab)) return false;
    seen.add(tab);
    return true;
  };
  const assignedToExisting = (plan.assignedToExisting || [])
    .filter(a => a.groupName && take(a.tabInfo));
  const newGroups = (plan.newGroups || [])
    .filter(g => g.name)
    .map(g => ({ ...g, tabs: (g.tabs || []).filter(take) }))
    .filter(g => g.tabs.length);
  const fallback = [];
  for (const tab of eligible) {
    if (!take(tab)) continue;
    if (!fresh && tab.currentGroup) {
      assignedToExisting.push({ tabInfo: tab, groupName: tab.currentGroup, similarity: 1 });
    } else {
      fallback.push(tab);
    }
  }
  if (fallback.length) {
    const existingFallback = newGroups.find(g => g.name.toLowerCase() === "other tabs");
    if (existingFallback) existingFallback.tabs.push(...fallback);
    else newGroups.push({ name: "Other Tabs", tabs: fallback });
  }
  return { ...plan, assignedToExisting, newGroups, skipped: [], fallbackCount: fallback.length };
};
