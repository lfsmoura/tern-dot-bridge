import { basename } from "node:path";
import { type Config, expandHome } from "../config.ts";
import { opaqueId } from "../domain/ids.ts";
import { sanitizeLabel } from "./redact.ts";

export type ProjectInfo = {
  project_id: string;
  /** User-approved label, a directory basename when detail is on, or "Unlisted project". */
  label: string;
  listed: boolean;
  /** Session detail: question text, turn excerpts, directory name, repo name and branch. */
  preview: boolean;
  excluded: boolean;
  /** Basename captured for an unlisted cwd. Listed projects keep this on the session instead. */
  directory_name: string | null;
};

/** Final path segment, sanitized. Never a directory path. */
export function directoryName(cwd: string | null): string | null {
  if (!cwd) return null;
  const base = basename(cwd.replace(/\/+$/, ""));
  if (!base || base === "/" || base === "." || base === ".." || base.includes("/")) return null;
  const label = sanitizeLabel(base, 80);
  return label || null;
};

/** Remembers whether a project id came from a listed root or from an unlisted cwd, across restarts. */
export type ProjectMemory = { get(id: string): "listed" | "unlisted" | null; set(id: string, kind: "listed" | "unlisted"): void };

type ListedRoot = { root: string; label: string; enabled: boolean; preview: boolean | undefined; id: string };

/** Maps a local cwd to an opaque project; absolute paths never leave this module. */
export class ProjectResolver {
  readonly #roots: ListedRoot[];
  readonly #salt: string;
  readonly #unlisted: Config["projects"]["unlisted"];
  readonly #reports: Config["projects"]["reports"];
  readonly #byId = new Map<string, ProjectInfo>();
  readonly #memory: ProjectMemory;
  readonly #remembered = new Set<string>();

  constructor(cfg: Config, salt: string, memory: ProjectMemory) {
    this.#salt = salt;
    this.#memory = memory;
    this.#unlisted = cfg.projects.unlisted;
    this.#reports = cfg.projects.reports;
    this.#roots = cfg.projects.list
      .map((p) => {
        const root = expandHome(p.root).replace(/\/+$/, "");
        return { root, label: sanitizeLabel(p.label), enabled: p.enabled, preview: p.preview, id: opaqueId("prj", salt, root) };
      })
      .sort((a, b) => b.root.length - a.root.length);
    for (const r of this.#roots) {
      this.#byId.set(r.id, this.#listed(r, null));
    }
  }

  /** Question text, turn excerpts and project identity for this root's preview flag. */
  #detail(preview: boolean | undefined, listed: boolean): boolean {
    if (this.#reports === "off" || preview === false) return false;
    if (this.#reports === "opt_in") return listed && preview === true;
    return true;
  }

  #listed(r: ListedRoot, cwd: string | null): ProjectInfo {
    const preview = r.enabled && this.#detail(r.preview, true);
    return {
      project_id: r.id,
      label: r.label,
      listed: true,
      preview,
      excluded: !r.enabled,
      directory_name: preview ? directoryName(cwd) : null,
    };
  }

  #remember(id: string, kind: "listed" | "unlisted") {
    if (this.#remembered.has(id)) return;
    if (this.#memory.get(id) !== kind) this.#memory.set(id, kind);
    this.#remembered.add(id);
  }

  resolve(cwd: string | null): ProjectInfo {
    if (cwd) {
      for (const r of this.#roots) {
        if (cwd === r.root || cwd.startsWith(`${r.root}/`)) {
          this.#remember(r.id, "listed");
          const info = this.#listed(r, cwd);
          this.#byId.set(r.id, info);
          return info;
        }
      }
    }
    const id = opaqueId("prj", this.#salt, "unlisted", cwd ?? "");
    const preview = this.#unlisted !== "exclude" && this.#detail(undefined, false);
    const directory_name = preview ? directoryName(cwd) : null;
    const info: ProjectInfo = {
      project_id: id,
      label: directory_name ?? "Unlisted project",
      listed: false,
      preview,
      excluded: this.#unlisted === "exclude",
      directory_name,
    };
    this.#byId.set(id, info);
    this.#remember(id, "unlisted");
    return info;
  }

  /**
   * Current policy for a stored project id. A project removed from the config, or an id
   * never seen, is excluded: removing a root must stop its exports like `enabled: false`.
   */
  byId(id: string): ProjectInfo {
    const known = this.#byId.get(id);
    if (known) return known;
    const unlisted = this.#memory.get(id) === "unlisted";
    const preview = unlisted && this.#unlisted !== "exclude" && this.#detail(undefined, false);
    return { project_id: id, label: "Unlisted project", listed: false, preview, excluded: !unlisted || this.#unlisted === "exclude", directory_name: null };
  }

  /** Absolute roots whose agents may send question text. Only sent to the local observer. */
  previewRoots(): string[] {
    if (this.#reports === "off") return [];
    return this.#roots.filter((r) => r.enabled && r.preview === true).map((r) => r.root);
  }

  /**
   * Listed roots that must not send question text or turn excerpts when reports is "all".
   * Disabled roots and explicit `preview: false`. Omitted preview is not a denial.
   */
  denyRoots(): string[] {
    if (this.#reports !== "all") return [];
    return this.#roots.filter((r) => !r.enabled || r.preview === false).map((r) => r.root);
  }

  listed(): ProjectInfo[] {
    return this.#roots.map((r) => this.#byId.get(r.id)!);
  }
}
