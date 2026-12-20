# pi-extensions

Extensions for the [pi coding agent](https://github.com/earendil-works/pi), extracted from a team setup and kept to the ones that work anywhere. No account, backend or proxy needed.

## Install

```bash
git clone https://github.com/Mokto/pi-extensions.git ~/pi-extensions
cd ~/pi-extensions
./install.sh                      # link everything into ~/.pi/agent/extensions
./install.sh --only audit,scout   # or pick some
./install.sh --except wrapped     # or skip some
```

Then run `/reload` in pi. The installer installs pi if it is missing and sets up what the chosen extensions need: Playwright and its headless browser for `ui-screenshot`, and `@aliou/pi-processes` for `bash-background` (needs `npm` on PATH). Update with `git pull`: the links point into your clone. `./install.sh --uninstall` removes them. The script never overwrites a directory or a link it didn't make (`--force` replaces a link).

MIT licensed. Needs Node 22+ (pi itself is installed for you when missing). Extensions that call `gh` need the GitHub CLI.

## What's inside

| Extension | What it does |
|-----------|--------------|
| `audit` | `/audit`: six independent reviewers (correctness, robustness, complexity, security, consistency, performance) check a branch diff, then one pass merges them into a severity-ranked report. `--fix` loops verified fixes. See [its README](extensions/audit/README.md) |
| `scout` | `scout` and `worker` tools: hand read-only research, or a well-scoped edit, to a fresh pi subprocess on a cheaper model, so raw output stays out of your context |
| `handoff` | `/handoff [focus]`: a forked subagent writes a prompt for a fresh agent, checking facts first, and copies it to the clipboard |
| `todo` | `/todo`: builds a to-do list from the conversation through an `update_plan` tool and keeps it across compaction |
| `auto-title` | Names an unnamed session from the first message using a cheap model |
| `bash-guard` | Before bash runs: prunes wide `find`s, blocks cross-branch `git push` (`HEAD:other`), rewrites bare `uv run python -m py_compile` to `uv run python`, and rejects a bare `cat` in favor of the read tool |
| `bash-background` | Moves a bash command still running after 30 s into the background and wakes the agent when it exits. Needs `pi install npm:@aliou/pi-processes` |
| `input-guard` | Blocks accidental scrollback paste into user input |
| `ui-screenshot` | `ui_screenshot` tool: screenshots a URL or a local dev server, runs Playwright scripts, records `.webm` videos. Uses Playwright's own headless browser, never yours |
| `html-preview` | `html_preview`: a clickable local link for a self-contained HTML report, served on loopback only |
| `wrapped` | `/wrapped`: Spotify-style yearly slides of your pi and Claude Code sessions, models, tools and cost, read only from local files |
| `review-instructions` | `/review-instructions`: inventory and review of AGENTS.md, CLAUDE.md and skill files |
| `sync-main` | `/sync-main`: fetch and merge `origin/main` |
| `op-cache` | Caches read-only 1Password CLI calls for 30 minutes and shares one Touch ID approval across pi sessions (macOS) |
| `offline-wait` | Holds the next model request while you're offline instead of burning pi's retries |
| `auth-status` | Turns provider auth errors into the matching `/login` hint |
| `local-time` | Tells the agent your timezone so it reports local times |
| `openai-persistence` | Adds a completion rule for OpenAI action requests |
| `orbstack-status` | Recognises OrbStack's "socket missing" error after sleep |
| `trim-prompt` | Keeps pi's docs catalog out of Anthropic requests |

`extensions/shared` holds code several extensions import; it has no entrypoint.

## Tests

```bash
node --test --experimental-strip-types extensions/audit/*.test.ts extensions/scout/*.test.ts extensions/shared/*.test.ts
```

Other extensions list their own test command at the top of their test files.

## Where changes happen

This repo is generated from a private monorepo and each sync is one commit. Issues are welcome. A pull request is read, re-applied upstream by hand, and shows up here in the next sync.
