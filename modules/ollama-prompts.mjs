// Zen Tab Wand — Ollama prompt builders.
//
// Pure string-building functions for the five prompts we send to Ollama:
//   - classifyExisting  → "fit each tab into one of the existing categories"
//   - cluster           → "these tabs don't fit existing categories, invent new ones"
//   - unified           → single-call combination of the above two
//   - fresh             → Arc-Tidy: ignore existing categories, re-cluster everything
//   - merge             → "consolidate these over-specialized categories"
//
// No side effects, no I/O, no `await`. Pulled out of ollama.mjs to keep the
// orchestrator file focused on flow rather than prose.

const MAX_DOMAINS_PER_CATEGORY = 6;
const TITLE_LIMIT = 120;

// "- Shopping: amazon.com, costco.com" lines for each rule with examples.
const renderCategoryList = (rules) =>
  rules
    .filter((r) => r?.name)
    .map((r) => {
      const examples = (r.domains || []).slice(0, MAX_DOMAINS_PER_CATEGORY).join(", ");
      return examples ? `- ${r.name}: ${examples}` : `- ${r.name}`;
    })
    .join("\n");

// "0. amazon.com — "Amazon.com — Spend less. Smile more."" with an optional
// indented "Summary:" line when a page snippet is provided.
const renderTabLine = (t, i, snippet) => {
  const title = (t.title || "").slice(0, TITLE_LIMIT).replace(/\s+/g, " ").trim();
  const host = t.hostname || "(no hostname)";
  const summaryLine = snippet ? `\n   Page context: "${snippet}"` : "";
  return `${i}. ${host} — "${title}"${summaryLine}`;
};

const renderTabList = (tabs, snippets) =>
  tabs.map((t, i) => renderTabLine(t, i, snippets?.[i])).join("\n");

// ─── Classify (Phase 3: fit into existing) ───────────────────────────────────

export const buildClassifyPrompt = (rules, unmatched, snippets) =>
  `Categorize each browser tab into one of the existing categories below.

For every tab, first infer the real page context: what the page is about, what kind of page it is, and what the user is likely doing with it. Use the Page context line when present; hostname and title alone are weaker signals. Then pick the existing category whose example domains and purpose are closest.

Categories:
${renderCategoryList(rules)}

Tabs:
${renderTabList(unmatched, snippets)}

Output ONLY a JSON object mapping each tab number (as a string key) to the chosen category name. Use "none" ONLY for tabs that are genuinely unrelated to every category — most tabs should match a category.`;

// ─── Cluster (older fallback: invent new groups for unmatched) ───────────────

export const buildClusterPrompt = (leftover, snippets) =>
  `These browser tabs don't fit any existing category. Group them into one or more NEW categories.

Guidelines:
- For each tab, infer its context and user intent from Page context first, then hostname/title.
- Use short, clear category names in Title Case (1-3 words)
- Group tabs together when they share a clear topic, type of site, or purpose
- A single tab can be its own category if it's clearly its own topic
- Assign EVERY tab exactly once. Never omit a tab or leave it ungrouped.
- If context is unavailable, use its title and hostname. Use "Other Tabs" only when no meaningful category can be inferred.
- Keep "skipped" empty.

Tabs:
${renderTabList(leftover, snippets)}

Output ONLY a JSON object with this exact shape:
{
  "groups": [
    {"name": "Gaming", "tabs": [0, 3]},
    {"name": "Recipes", "tabs": [1]},
    {"name": "Other Tabs", "tabs": [2, 4]}
  ],
  "skipped": []
}`;

// ─── Unified (Phase 4b: single-call classify + invent) ───────────────────────
//
// Prompt design notes for small local models:
//   - Avoid imperative phrases the model might literally echo back (it has
//     returned "New Category: Gaming", "Recipes", "Skipped" verbatim before).
//   - Prefer descriptive phrasing over directive labels.
//   - State the "prefer broad clusters" constraint as a concrete observation
//     (3 gaming tabs → 1 category) rather than abstract instruction.
//   - Never include the literal word "category" in surrounding example text.

export const buildUnifiedPrompt = (rules, unmatched, snippets) =>
  `Sort the tabs below into a small number of buckets. Look at all of them together before deciding.

For every tab, infer the real page context first: what the page is about, what kind of page it is, and what the user is likely doing with it. Use Page context as the strongest signal when present. Hostname and title are only fallback signals.

For each tab, pick a single label that is one of:
- One of the existing labels listed (matched exactly)
- A short new label of your choosing (1-3 words, plain Title Case)
- "Other Tabs" only if no meaningful label can be inferred

Guidance:
- Do not classify from hostname alone when Page context shows a clearer topic, task, or page type.
- Use an existing label only when the tab is the SAME KIND of thing as that label's example domains — same service, same provider, or a near-equivalent substitute. The example domains define what the label means. If no existing label closely fits, create a new label.
- Several tabs about the same topic should share the SAME label. For example, three different gaming sites (news, marketplace, ranking) all belong under ONE shared label.
- Prefer broad labels, but add as many as needed to meaningfully classify EVERY tab. Single-tab groups are allowed.
- Assign EVERY tab exactly once. Never omit a tab, use "none", or use "skipped". Missing page context is not a reason to skip it.
- Do not echo the tab's title or hostname as the label.
- Do not include any of these words in the label: "new", "category", "label", "topic", "skipped".

Existing labels (with example domains):
${renderCategoryList(rules)}

Tabs:
${renderTabList(unmatched, snippets)}

Output ONLY a JSON object mapping tab number (string key) to the chosen label.`;

// ─── Fresh (Phase 4c: Arc-Tidy — ignore existing, re-cluster all) ────────────

export const buildFreshPrompt = (tabs, snippets) =>
  `Look at all these browser tabs and cluster them into a small number of new categories that you invent. Ignore any current grouping — start fresh.

Tabs:
${renderTabList(tabs, snippets)}

Each tab line may include Page context with bracketed signals:
- [type: ...] — the page type (article, video, product, profile, website, book, music.song, etc.). This is the strongest signal for intent: 'article' tabs are reading, 'video' tabs are watching, 'product' tabs are shopping.
- [site: ...] — the site's brand name (e.g. "BBC News", "Vimeo").
- [topic: ...] — the page's main heading.

Guidelines:
- Use the signals above to infer what the user is DOING with each tab, not just what website they're on. Prefer category names that reflect that intent — "Reading", "Watching", "Research", "Shopping", "Work tools" — over narrow topic labels like "BBC", "Vimeo Videos".
- Do not classify from hostname alone when Page context shows a clearer topic, task, or page type.
- When multiple tabs share a [type:] or describe the same underlying activity, they belong in the same category even if their hostnames differ.
- Pick short, broad category names (1-3 words, Title Case).
- Aim for a small total number of categories — broad buckets beat narrow ones. Most workspaces have 3-6 categories total.
- Single-tab categories are allowed when a tab has a distinct topic.
- Assign EVERY tab exactly once. Never omit a tab or use "skipped"/"none". If context is unavailable, use the title and hostname; use "Other Tabs" only when no meaningful category can be inferred.
- Do not echo a tab's title or hostname as a category name.

Output ONLY a JSON object mapping every tab number (string key) to its chosen category name.`;

// ─── Merge (Phase 4b polish: consolidate over-specialized categories) ────────
//
// The schema is a flat key-value map (original → target) rather than nested
// arrays of objects. Small LLMs reliably emit this shape; nested arrays of
// {name, from:[]} consistently produced bad JSON in testing.

export const buildMergePrompt = (newGroups) => {
  const categoryLines = newGroups.map((g) => {
    const tabSummaries = g.tabs.map((t) => {
      const host = t.hostname || "(no host)";
      const title = (t.title || "").slice(0, 60).replace(/\s+/g, " ").trim();
      return title ? `${host}: ${title}` : host;
    }).join("; ");
    return `- "${g.name}" — ${tabSummaries}`;
  }).join("\n");
  return `These browser tabs are split across too many narrow categories. For each category below, decide what BROADER category it should merge into.

Categories to review (with their tabs):
${categoryLines}

Rules:
- Tabs from the SAME provider belong together. For example, multiple google.com subdomains (calendar/drive/meet/docs/gmail/...) should all map to ONE category like "Google" or "Google Services". Same for any shared provider.
- Categories sharing a BROAD topic should map to the same target. Gaming-news, indie-games, streaming-services — all map to "Gaming". Multiple shopping-flavors — all map to "Shopping".
- Aim for 3-5 distinct target categories total. Fewer broader buckets > more narrow ones.
- A category that's genuinely standalone can map to itself.

Output ONLY a JSON object mapping each original category name (left side) to its target category name (right side). Use the EXACT original names from the list above as keys.

{
  "Calendar": "Google Services",
  "Cloud Storage": "Google Services",
  "Video Conferencing": "Google Services",
  "Games": "Gaming",
  "Gaming News": "Gaming",
  "Streaming Services": "Gaming",
  "Shopping": "Shopping",
  "Office Supplies": "Shopping"
}`;
};

export const buildTitleTermPrompt = (rules, candidates, mode = "simple") => {
  const candidateLines = candidates.map((c, i) => {
    const titles = (c.titles || []).slice(0, 3).map((t) => `"${String(t).replace(/\s+/g, " ").slice(0, TITLE_LIMIT)}"`).join("; ");
    const snippets = mode === "complex" && c.snippets?.length
      ? `\n   Page context: ${c.snippets.slice(0, 2).map((s) => `"${String(s).replace(/\s+/g, " ").slice(0, 180)}"`).join("; ")}`
      : "";
    return `${i}. ${c.term} — seen in titles: ${titles}${snippets}`;
  }).join("\n");

  return `Assign each candidate title chip below to a browser rule category.

Important:
- Categorize the chip by what it means in the page titles and context.
- Do not categorize solely by the hostname or provider where the title appeared.
- Prefer distinctive nouns, names, acronyms, products, projects, fandoms, topics, or technologies over generic page/action words.
- Use an existing label when it fits. Otherwise invent a short Title Case label.
- Use "none" when the keyword is too generic or you cannot infer a useful topic.

Existing labels:
${renderCategoryList(rules)}

Candidate chips:
${candidateLines}

Output ONLY a JSON object mapping each exact chip text to its chosen label or "none".
Example:
{
  "Commander": "Card Games",
  "calendar": "Productivity"
}`;
};
