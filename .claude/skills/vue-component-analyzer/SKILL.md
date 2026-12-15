---
name: vue-component-analyzer
description: Analyzes the structure of Vue components and suggests ranked optimizations for rendering performance and code reuse, such as work repeated on every render, duplicated modals, helpers and CSS, and oversized components. Use when asked to review, analyze, audit, or optimize Vue components, find duplicate frontend code, decide what to extract into a component or composable, or work out why a page renders slowly. Reports suggestions only and does not edit files.
---

# Vue Component Analyzer

Find the few changes to the Vue code that are worth making, and show the evidence for each. Don't edit any files during the analysis.

## 1. Collect the facts

From the project root:

```bash
node .claude/skills/vue-component-analyzer/scripts/analyze.mjs              # every component
node .claude/skills/vue-component-analyzer/scripts/analyze.mjs Orders Modal # only matching files
```

Names limit the component list and the findings. Duplication is always searched across all components, so ignore pairs that don't involve what the user asked about. Add `--json` for the full data. The script needs `client/node_modules`; if it's missing, ask before running `npm install`.

## 2. Check each candidate in the source

The script finds candidates, not conclusions. Open the cited lines before reporting anything.

| Finding | What to check |
|---|---|
| `render-call`, `inline-work` | What makes the component re-render, and how long is the list? A call repeated with the same arguments is the best case: replace it with one `computed`, or one that groups the data in a single pass. |
| `index-key` | Can the list be reordered, filtered, or changed while on screen? If not, it's a convention fix, not a bug. Confirm that the suggested key is unique in the data in `server/data/`. |
| `missing-key`, `v-if-with-v-for` | Usually real. Suggest the key or the `computed` filter to use. |
| `mutating-sort` | Real if the array is shared or used inside a `computed`. Copy it first: `[...list].sort()`. |
| `deep-watch` | Could it watch specific fields instead? |
| `not-imported` | Vue renders nothing for it, so a feature is broken. Report it first, even though it isn't an optimization. |
| `direct-axios` | It should go through `client/src/api.js`. |
| Similar functions | Compare them line by line. Differences in locale, fallback text, or date validation may be deliberate, or may be a bug in one copy. State the difference and which behavior the shared version should keep. |
| Similar templates, identical CSS | Do the files share a purpose, or only a common layout? Modals usually share a purpose. Two pages that both contain a table may not. |
| Components nothing imports | Check for dynamic use before calling one dead. It may be an unfinished feature, so ask rather than suggest deleting it. |
| Routes loaded up front | Lazy loading only improves the first load. Build the client and check the bundle size before recommending it. |

The script can't see everything. While reading, also look for:

- The same data requested more than once, or a request sent on every filter change when filtering locally would do
- Responses that can arrive out of order when filters change quickly
- State copied into a `ref` and kept in sync by a `watch`, where a `computed` would do
- A large component whose sections use separate state, which makes them natural to split
- Timers and listeners that aren't removed on unmount

## 3. Decide what is worth suggesting

- **Be honest about speed.** The data here is small (hundreds of rows), so most render costs can't be noticed. Say "no visible effect at this size" when that's true. Claim a speed-up only if you measured it.
- **Extract when copies should change together.** Three or more copies, or two long ones, usually justify it. Two short similar snippets usually don't.
- **Prefer what already exists:** `composables/`, `utils/`, and the global styles in `App.vue`. Check there before proposing something new.
- **Choose the simplest form.** Use a plain function in `utils/` for stateless logic, a composable for reactive state or lifecycle, a component with slots for shared markup, and global CSS when only the styles repeat.
- **Don't split by line count alone.** Long styles or a long but simple template aren't a problem in themselves.
- **Don't suggest** `v-memo`, `shallowRef`, or list virtualization without a measured problem.

## 4. Report

Start with a one- or two-sentence verdict, including "nothing here is worth changing" if that's the case. Then list at most seven suggestions, most valuable first:

```markdown
### 1. <the change, in a few words>
**Where:** `client/src/views/Orders.vue:14` and any other locations
**Why:** what happens today and what improves: speed, reuse, or correctness
**Change:** the approach, with a short code sketch if it isn't obvious
**Effort and risk:** small, medium, or large, and what could break
```

Put broken behavior before optimizations. Finish with one line listing candidates you checked and rejected, so they aren't raised again, and ask which suggestions to apply.

## 5. If the user wants changes applied

`CLAUDE.md` requires the **vue-expert** agent for creating or significantly changing `.vue` files. Give it the chosen suggestions with file locations and the behavior that must stay the same. Work on one suggestion at a time. After each one, build the client and check the affected pages in a browser with the Playwright tools, in both English and Japanese if any text or formatting changed.
