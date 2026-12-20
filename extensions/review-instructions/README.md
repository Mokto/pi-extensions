# review-instructions

`/review-instructions [directory]` inventories current instruction files, runs
repeatable checks, and hands the evidence to the agent for a review against the
shared writing guide. No path means the current Git repository root, or the
current folder outside Git. A supplied directory is used as-is; paths with spaces
can be quoted. Missing paths and files rather than directories are rejected.

The normal extension sync installs the command for everyone. No new dependency
or installer change is needed. Unlike `/audit`, this reviews existing guidance,
not just the branch's code changes.

## Scope and evidence

- Git discovery includes edited tracked files and new, non-ignored files on disk.
  It does not fetch or silently substitute `origin/main`. Outside Git, discovery
  walks the directory, excluding common dependency/generated folders.
- It inventories agent files, skills and their Markdown references, supported
  rule/prompt folders, extension sources, and local Markdown links. Other
  Markdown filenames are listed for the agent to classify, not automatically
  treated as instructions. Extension source discovery covers `.pi/extensions/`,
  `pi/agent/extensions/`, and `.claude/hooks/`; other layouts need manual review.
- Symbolic links, links leaving the scope, session history, and arbitrary
  home-directory references are not followed. The installed global AGENTS.md
  contributes only its managed team block, when present. Personal notes and
  the user's personal instruction section are not scanned automatically.
- Each run gets an independent, private OS temporary folder containing source
  snapshots and `inventory.json`. The agent saves progress, decisions and its
  final report as `findings.md` there. The report links to that file. Temporary
  evidence is local, but text read by the agent uses the session's normal model
  provider and sharing settings. OS cleanup can remove temporary reports; copy
  a report elsewhere if it must be kept long-term.
- Pass an earlier report into the conversation to preserve its decisions. The
  command does not search old sessions or publish reports into the project.

## Checks and limitations

Checks flag local paths/headings, skill metadata and triggers, long files,
missing contents lists, emphasis, stale wording and repeated prose. Every hit is
a candidate for verification, not an automatic defect. The inventory names
unsupported Markdown/YAML syntax and other gaps. The agent checks conflicts,
conditional loading, implementation claims, overlap with tooling and whether
rules need to exist. It reports unread or unavailable material explicitly.

Review uses the current session and requests read-only behavior; it is not a
sandbox and does not disable the session's existing hooks or tool permissions.
The checker itself never runs project commands or writes into the selected
directory. Git history, removed-code-name backtests, references outside the
scope, and version-specific comparisons are not automatic checks.

## Local preview

Before installation, start Pi in the project to review with the extension loaded
explicitly, then run `/review-instructions`:

```bash
pi -e /path/to/extensions/pi/agent/extensions/review-instructions/index.ts
```

## Standalone checks and tests

The script needs only Node's built-ins. It does not include the global team
baseline when run standalone:

```bash
node --experimental-strip-types pi/agent/extensions/review-instructions/checks.ts /path/to/folder
node --experimental-strip-types --test pi/agent/extensions/review-instructions/*.test.ts
```

`checks.ts` prints the inventory location and counts, not a review verdict.
