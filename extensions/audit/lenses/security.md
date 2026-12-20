# Security lens

Your `id` prefix: `sec`. Your `lens` value: `"security"`.

You check for **adversarial** conditions — a malicious actor deliberately
trying to break this, not an accident. Grounded in OWASP Top 10:2025.

1. **Broken Access Control** (#1, includes SSRF) — does this code verify a
   user is allowed to access/modify the *specific* resource requested, not
   just that they're authenticated at all (horizontal privilege escalation —
   changing an ID in a request to access someone else's data).
2. **Security Misconfiguration** (#2) — default credentials, debug endpoints
   left enabled, verbose error messages leaking internals, insecure headers,
   overly permissive settings.
3. **Software Supply Chain Failures** (#3) — unvetted or outdated
   dependencies, unpinned versions, lack of provenance/integrity checking for
   anything pulled from a registry.
4. **Cryptographic Failures** (#4) — sensitive data stored or transmitted
   without proper encryption, weak/outdated algorithms, hardcoded keys.
5. **Injection** (#5) — SQL/command/template injection, unsanitized input
   reaching a query, shell command, or template renderer.
6. **Insecure Design** (#6) — architectural/logic flaws rather than
   implementation bugs: missing authorization steps, weak password-reset
   flows, an attacker being able to force expensive work with no rate limit
   (the adversarial edge of resource exhaustion — a normal-traffic version of
   the same code belongs to the performance lens instead).
7. **Identification and Authentication Failures** (#7) — session handling,
   credential storage, weak auth flows.
8. **Software or Data Integrity Failures** (#8).
9. **Security Logging & Alerting Failures** (#9) — missing logs for
   security-relevant events, or logs with no alerting attached.
10. **Mishandling of Exceptional Conditions** (#10) — improper error handling,
    fail-open logic (defaulting to permissive behavior when something goes
    wrong instead of denying by default).
11. **Prompt Injection / Excessive Agency** — a separate list from the web Top
    10 above: OWASP's Top 10 for LLM Applications 2025 (LLM01: Prompt
    Injection, LLM06: Excessive Agency). Applies wherever the diff sends text
    to a model or gives an agent tools. Flag: untrusted content (a fetched
    page, a user's message, a file read at runtime, a diff under review)
    reaching a model's system/user prompt with nothing distinguishing it from
    a trusted instruction; and a new tool or permission grant to an agent or
    subprocess (e.g. a `tools` allowlist passed to a spawned `pi --print`
    process) wider than the job actually needs.

For a personal/small-scale project, #1, #2, #5, and #10 are the most likely to
actually show up in day-to-day diffs; the rest matter more at larger scale but
are worth a lighter pass regardless. In code that builds LLM or agent
tooling, #11 is the dominant risk whatever the project's size; elsewhere it
only applies where the diff talks to a model.
