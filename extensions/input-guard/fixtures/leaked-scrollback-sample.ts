/** Truncated from a real poisoned pi session (2026-07-09 extensions cwd). */
export const LEAKED_SCROLLBACK_SAMPLE = `g cache and workspace on one filesystem on dedicated-v3 runners — then hardlinks work and you get both speed and early lock release. Want me to look into what that would take on the runner side?

↳ 33,830 tokens · 16.9%



https://github.com/acme/app/actions/runs/147968082/job/634233837?pr=3983

test stil failing

so what is the isue, can you fix this please?
Context nearing limit, running automatic compaction...Automatic compaction finished; context was summarized to continue the session.


Thought for 1s
I need to identify the issue and fix it.The fix/hybrid-passthrough-defer-tail branch modifies multipart upload passthrough. I will check the diff and run tests to find the bug.

Investigating the branch changes and failing tests to identify and fix the issue.


Bash

cd /Users/alice/Desktop/upload-proxy && git diff
+1 line
(no output)

Read test_upload_part_copy_passthrough.py

i seem to have a session leak?

how could it continue on working on what my other agent was?`;

export const LEAK_REPORT = `THERE WAS A SESSION LEAK, I WAS WORKING ON SOMETIHNG THEN ALL OF A SUDDEN IT STARTED TALKING ABOUT AN ISSUE FROM ANOTEHR AGENT CAHT`;

/** PR-4157-style scrollback with embedded ghe_content (2026-07-15). */
export const PR_SCROLLBACK_SAMPLE = `↳ 1,878,607 tokens · 939.3%

Interrupted


https://github.com/acme/app/pull/4157
why ni linear task being generateD?

hello
Thinking…
✻
Working… 3s · esc to interrupt

what is going on?

<ghe_content url="https://github.com/acme/app/pull/4157">
author:	ci-bot
## PR Review: #4157 — preserve URL credentials in SSRF guard
(large diff omitted in fixture)
</ghe_content>`;
