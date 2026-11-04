import { type Config, expandHome } from "../config.ts";
import { opaqueId } from "../domain/ids.ts";
import { sanitizeLabel } from "./redact.ts";

export type ProjectInfo = {
  project_id: string;
  /** User-approved label, or a generic one for unlisted projects. */
  label: string;
  listed: boolean;
  preview: boolean;
  excluded: boolean;
};

/** Remembers whether a project id came from a listed root or from an unlisted cwd, across restarts. */
export type ProjectMemory = { get(id: string): "listed" | "unlisted" | null; set(id: string, kind: "listed" | "unlisted"): void };

/** Maps a local cwd to an opaque project; absolute paths never leave this module. */
export class ProjectResolver {
  readonly #roots: Array<{ root: string; label: string; enabled: boolean; preview: boolean; id: string }>;
  readonly #salt: string;
  readonly #unlisted: Config["projects"]["unlisted"];
  readonly #byId = new Map<string, ProjectInfo>();
  readonly #memory: ProjectMemory;
  readonly #remembered = new Set<string>();

  constructor(cfg: Config, salt: string, memory: ProjectMemory) {
    this.#salt = salt;
    this.#memory = memory;
    this.#unlisted = cfg.projects.unlisted;
    this.#roots = cfg.projects.list
      .map((p) => {
        const root = expandHome(p.root).replace(/\/+$/, "");
        return { root, label: sanitizeLabel(p.label), enabled: p.enabled, preview: p.preview, id: opaqueId("prj", salt, root) };
      })
      .sort((a, b) => b.root.length - a.root.length);
    for (const r of this.#roots) {
      this.#byId.set(r.id, { project_id: r.id, label: r.label, listed: true, preview: r.enabled && r.preview, excluded: !r.enabled });
    }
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
          return this.#byId.get(r.id)!;
        }
      }
    }
    const id = opaqueId("prj", this.#salt, "unlisted", cwd ?? "");
    const info: ProjectInfo = { project_id: id, label: "Unlisted project", listed: false, preview: false, excluded: this.#unlisted === "exclude" };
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
    return { project_id: id, label: "Unlisted project", listed: false, preview: false, excluded: !unlisted || this.#unlisted === "exclude" };
  }

  /** Absolute roots whose waiting agents may send a preview to the bridge. Only sent to the local observer. */
  previewRoots(): string[] {
    return this.#roots.filter((r) => r.enabled && r.preview).map((r) => r.root);
  }

  listed(): ProjectInfo[] {
    return this.#roots.map((r) => this.#byId.get(r.id)!);
  }
}
