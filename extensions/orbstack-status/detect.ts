/**
 * Matches the docker CLI's error when the daemon socket is entirely absent
 * (OrbStack/Docker Desktop VM not running) — distinct from "connection
 * refused", which means a daemon process is up but rejecting connections.
 */
const SOCK_DOWN_RE =
	/dial unix .*docker\.sock.*no such file or directory|Cannot connect to the Docker daemon at unix:\/\/.*\.sock/i;

export function isDockerSockDownError(text: string): boolean {
	return SOCK_DOWN_RE.test(text);
}

export const ORBSTACK_STATUS_NOTE =
	"[orbstack-status] This machine runs OrbStack, not Docker Desktop. OrbStack's VM " +
	'auto-stops on Mac sleep/lid-close and restarts on next use — a "no such file or ' +
	'directory" socket error right after a period of inactivity is very likely that, not a ' +
	"crash. Don't diagnose Docker Desktop; wait a few seconds and retry, or run `orb` to check.";
