# audit

Six cold, independent lens subprocesses (correctness, robustness, complexity,
security, consistency, performance) run in parallel against the diff, then one
synthesis subprocess reconciles them into a severity-grouped report. The diff
is taken against the open pull request's base branch when that is closer than
the default branch (a stacked PR). Reviewer tools can access the checkout
and the specific input files for their run. They resolve symbolic links
before allowing access. Reviewers load relevant project rules through those
tools instead of automatically loading context files or skills.

Before launching reviewers, Audit shows the path, file count, base, and
whether it loaded the local or installed copy. Recheck reports show how many
files were revisited. **Run details** in the tool result keeps the exact
extension path, comparison start, and rechecked files.
Use `/audit [--base <ref>] [--fresh] [--fix] [--opus] [path]` to review
changes. Paths are relative to the repository root. Use `--base <ref>` to
select the comparison base explicitly, for example when the branch doesn't
have an open PR yet. An empty diff or Git
error stops the review. To review tracked files instead, use
`/audit --snapshot <path>` (read-only; works with `--opus`). A plain
whole-checkout re-run against the same starting commit reviews only files
changed since the last complete report. If a file dropped out of the diff,
it re-reviews the whole remaining diff. A path-scoped audit always reviews
the full diff under that path.
Use `--fresh` when you want a full review and want to reopen earlier declined
findings.

The tracked patch uses the widest context that fits a 100KB target: whole
functions, then 15 lines, then 3 (`getDiff`). Audit can fall back to 3
lines to fit more files and lists any files that still don't fit. It gives
reviewers one page file per read and one findings file per lens. Reports with missing
diff coverage or unchecked findings are marked incomplete, don't become a
baseline for re-runs and don't authorize automatic fixes. This includes
changes Git lists without a readable patch, such as a file marked binary
or local edits inside a submodule. Audit can review a clean submodule pointer
change; review the submodule itself to inspect its local edits.
If the checker
fails, the headline says the audit is incomplete without giving a verdict.
Lockfiles, minified CSS, source maps, and nested Git checkouts are listed
separately from reviewed files. Minified JavaScript is reviewed like any
other code; if it doesn't fit, the audit is incomplete.
Reviewers can read and search tracked and non-ignored untracked files.
They can also read the exact inputs Audit supplies. The tools exclude Git
metadata and nested checkouts; they are not an operating-system sandbox.
The report
also says when the checker judged findings without opening their source
file (`coverage.ts`). Findings lead with the consequence and a link to the
code, then state what to fix and what the checker couldn't verify. Links
show a short filename, with parent folders added only to distinguish
matching names. **Review notes** appears only for other actions the reader
needs to take. Findings
carried forward from earlier rounds are counted separately from dismissals;
the audit tool result keeps the reasons for both.

`--fix` fixes verified findings and re-audits, up to three rounds. It can
make a small, tested correction to visible output when an existing rule,
test, or observable state determines what it should say. Other visible
changes and product behavior changes need approval. The agent researches
held-back findings and reports one status across all rounds.
That summary leads with the next action. When decisions remain, the
**Needs your decision** table comes first and lists each finding's severity,
a link to the code, and the recommendation or question. The summary
then separates re-audited fixes, fixes checked only by tests, and gaps in
coverage. Test and lint results share one **Checks** line. Audit can
recommend a visible change without
applying it. Use `--fix` only on branches you trust: it runs the repo's lint
and tests, which the branch's author can change.

## Cost

- Lenses run with low thinking on Sonnet when the session model is an
  Anthropic one; other providers keep their own model. On an Anthropic session
  with a Claude subscription login, the correctness lens (medium thinking) and
  the synthesis step run on Opus; otherwise synthesis runs on Sonnet on an
  Anthropic session and on the session's own model elsewhere.
  `AUDIT_LENS_MODEL=parent` keeps the session model for every lens, any other
  value is used as the model id.
- `--opus` runs the lenses (medium thinking) and the synthesis (high thinking) on
  Opus, whatever the session model, and reviews every file even when an earlier
  audit passed them. It refuses to start unless Anthropic is logged in with OAuth
  (`/login`), so it draws on the Claude subscription, never an API key.

## Layout

Self-contained — no imports from any sibling extension:

- `index.ts` — tool + slash-command registration
- `pipeline.ts` — diff gathering, parallel lenses, synthesis, report formatting
- `lens.ts`, `subprocess.ts`, `coverage.ts`, `git-diff.ts`, `schema.ts`, `constants.ts`, `report.ts`
- `lenses/` — per-lens checklists + `_shared.md`
- `synthesis-system.md` — synthesis subprocess system prompt

## Dispatched as a tool call

`/audit` arms a `defaultActive: false` `audit` tool, tells the model to
call it, waits for the turn to finish, then disarms the tool. The tool's
`execute()` runs the pipeline and returns the report. Lens/synthesis subprocess
tool calls relay live into Zed via `_subagent_tool_call` (same mechanism as
scout).

## What's cut vs. a full orchestrated audit

- No live briefing turn
- No resumable-run bookkeeping
- No diminishing-returns counter
- No retry on incomplete coverage. A finding synthesis doesn't rule on is shown as unchecked
- No Biome output gathering
- Synthesis may use another model than the session's (`synthesisRun`)
- Severity-first report (not verdict-first), opening with a one-line "blockers / should fix / optional" count
- Presenting agent is told to relay the report verbatim, not re-verify

## Tests

```bash
node --experimental-strip-types --test pi/agent/extensions/audit/*.test.ts
```

With `pi` on `PATH`, set `AUDIT_PI_SMOKE=1` to also run the reviewer-tool
check in Pi with no model request.
