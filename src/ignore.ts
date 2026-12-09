import type { PluginSettings } from "./types";

export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/|\/$/g, "");
}

const excludedNames = new Set([".trash", ".git", ".DS_Store", "Thumbs.db", "desktop.ini"]);

interface IgnoreRule {
  pattern: RegExp;
  negated: boolean;
}

function parseRules(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    const directoryOnly = line.endsWith("/");
    if (directoryOnly) line = line.slice(0, -1);
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (!line) continue;

    const glob = line.replace(/\\[\s\S]|\*{2,}\/?|\*|\?|[.+^${}()|[\]\\]/g, (token, offset: number) => {
      if (token.startsWith("\\") && token.length > 1) {
        return token.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
      if (token === "*") return "[^/]*";
      if (token === "?") return "[^/]";
      if (token.startsWith("**")) {
        if (!token.endsWith("/")) return "[\\s\\S]*";
        return offset === 0 || line[offset - 1] === "/" ? "(?:[^/]+/)*" : "[\\s\\S]*/";
      }
      return `\\${token}`;
    });
    const start = anchored ? "^" : "(?:^|/)";
    rules.push({ negated, pattern: new RegExp(start + glob + (directoryOnly ? "/" : "(?:/|$)")) });
  }
  return rules;
}

export class PathFilter {
  private readonly configDir: string;
  private readonly excludedPaths: Set<string>;
  private readonly historyDir: string;
  private readonly syncObsidianConfig: boolean;
  private readonly rules: IgnoreRule[];

  constructor(settings: Pick<PluginSettings, "historyDir" | "syncObsidianConfig">, syncIgnoreText = "", configDir = "") {
    this.configDir = normalizePath(configDir);
    this.excludedPaths = new Set(this.configDir ? [
      `${this.configDir}/plugins/cas-snapshot-sync/sync-state.json`,
      `${this.configDir}/plugins/snapshot-sync/sync-state.json`,
      `${this.configDir}/workspace.json`,
      `${this.configDir}/workspace-mobile.json`,
    ] : []);
    this.historyDir = normalizePath(settings.historyDir);
    this.syncObsidianConfig = settings.syncObsidianConfig;
    this.rules = parseRules(syncIgnoreText);
  }

  shouldSkipPath(relPath: string): boolean {
    if (this.shouldIgnore(relPath)) return true;
    const path = normalizePath(relPath);
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (this.shouldIgnore(path.slice(0, slash + 1))) return true;
    }
    return false;
  }

  shouldIgnore(relPath: string): boolean {
    const path = normalizePath(relPath);
    const segments = path.split("/");
    if (this.excludedPaths.has(path) || segments.some(segment => excludedNames.has(segment) || segment.endsWith(".tmp"))) {
      return true;
    }
    if (this.historyDir && (path === this.historyDir || path.startsWith(`${this.historyDir}/`))) return true;
    if (!this.syncObsidianConfig) {
      if (this.configDir && (path === this.configDir || path.startsWith(`${this.configDir}/`))) return true;
      if (path !== ".syncignore" && segments.some(segment => segment.startsWith("."))) return true;
    }

    const target = /[/\\]$/.test(relPath) ? `${path}/` : path;
    let ignored = false;
    for (const rule of this.rules) {
      if (rule.pattern.test(target)) ignored = !rule.negated;
    }
    return ignored;
  }
}
