import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const EXT_DIR = dirname(fileURLToPath(import.meta.url));
export const LENSES_DIR = join(EXT_DIR, "lenses");
export const SYNTHESIS_SYSTEM_PATH = join(EXT_DIR, "synthesis-system.md");
export const SESSIONS_DIR = join(homedir(), ".pi", "agent", "sessions");
export const RUNS_DIR = join(homedir(), ".pi", "agent", "audit-runs");

export const FALLBACK_MODEL = "deepseek/deepseek-v4-flash";
export const LENS_TIMEOUT_MS = 600_000;
export const SYNTHESIS_TIMEOUT_MS = 600_000;
export const READ_ONLY_TOOLS = "audit_read,audit_grep";
