/**
 * The team's SSH agent is 1Password's built-in agent: it intercepts `ssh`/`git`
 * calls and manages signing itself. When `git push` or a signed commit hits a
 * publickey failure, the model's instinct is `ssh-agent -s` + `ssh-add <key>`,
 * which fights the 1Password agent instead of fixing the real problem (app
 * locked or agent disabled).
 *
 * Listing keys (`ssh-add -l`, `-L`) changes nothing and is how the k8s node SSH
 * runbook reads the public key, so it stays allowed.
 */
const SSH_ADD_RE = /\bssh-add\b/;
const ALLOWED_LIST_CALL_RE = /\bssh-add\s+-[lL](?=\s*(?:$|[|;&)<>\n]|\d[<>]))/g;

export function blocksSshAdd(command: string): boolean {
	return SSH_ADD_RE.test(command.replace(ALLOWED_LIST_CALL_RE, ""));
}
