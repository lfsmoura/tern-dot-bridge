// Type-checks the Tern plugin with the pinned luau-analyze and runs its Luau tests (`npm run test:luau`).
//
// luau-analyze 0.743 has no flag for luau-lsp definition files, so the `declare extern type` / `declare tern`
// syntax of tern-plugin/tern.d.luau cannot be loaded natively. This script converts it to an ordinary Luau
// prelude (extern types become table types, `declare tern` a typed local) and prepends it to a temporary copy
// of each plugin file, mapping diagnostic line numbers back to the real files.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const toolDir = join(root, ".tools", "luau");
const luau = join(toolDir, "luau");
const analyze = join(toolDir, "luau-analyze");
const plugin = join(root, "tern-plugin");
const DOWNLOAD = "https://github.com/luau-lang/luau/releases/download/0.743/luau-macos.zip";

if (!existsSync(luau) || !existsSync(analyze)) {
  console.error(`luau-check: missing ${relative(root, toolDir)}/{luau,luau-analyze}.`);
  console.error(`Download Luau 0.743 from ${DOWNLOAD} and unzip it into ${relative(root, toolDir)}/.`);
  process.exit(1);
}

/** One member of a `declare extern type` body as a table-type field. */
function convertMember(src: string, self: string): string {
  const t = src.trim();
  const fn = /^function\s+([A-Za-z_]\w*)\s*\(/.exec(t);
  if (!fn) return `\t${t.endsWith(",") ? t : `${t},`}`;
  const open = fn[0].length - 1;
  let depth = 0;
  let close = -1;
  for (let i = open; i < t.length; i++) {
    if (t[i] === "(") depth++;
    else if (t[i] === ")" && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close < 0) throw new Error(`unbalanced method in tern.d.luau: ${t.slice(0, 80)}`);
  const params = t.slice(open + 1, close).replace(/^\s*self\s*(,|$)/, `self: ${self}$1`);
  const rest = t.slice(close + 1).trim();
  const ret = rest.startsWith(":") ? rest.slice(1).trim() : "()";
  return `\t${fn[1]}: (${params}) -> ${ret},`;
}

/** tern.d.luau (luau-lsp definitions) → plain Luau type declarations plus `local tern`. */
function prelude(defs: string): string {
  const out: string[] = [];
  let ext: string | null = null;
  let member: string[] = [];
  let inTern = false;
  let inGeneric = false;
  const flush = (): void => {
    if (ext && member.length > 0) out.push(convertMember(member.join("\n"), ext));
    member = [];
  };
  for (const line of defs.split("\n")) {
    const t = line.trim();
    if (ext) {
      const open = member.join("\n");
      const balanced = (open.match(/[({[]/g) ?? []).length === (open.match(/[)}\]]/g) ?? []).length;
      if (balanced && t === "end") {
        flush();
        out.push("}");
        ext = null;
      } else if (balanced && (t === "" || t.startsWith("--"))) {
        flush();
      } else {
        if (balanced && (/^function\s/.test(t) || /^[A-Za-z_]\w*\s*:/.test(t))) flush();
        member.push(line);
      }
      continue;
    }
    const m = /^declare extern type (\w+)(?: extends (\w+))? with( end)?$/.exec(t);
    if (m) {
      const name = m[1] ?? "";
      if (m[3]) out.push(`type ${name} = { __extern_${name}: never }`);
      else {
        out.push(`type ${name} = ${m[2] ? `${m[2]} & ` : ""}{`);
        ext = name;
      }
      continue;
    }
    if (/^declare tern\s*:\s*\{$/.test(t)) {
      out.push("local tern: {");
      inTern = true;
      continue;
    }
    if (inTern && line === "}") {
      out.push("} = (nil :: any)", "local _tern_used = tern");
      inTern = false;
      continue;
    }
    if (t.startsWith("declare ")) throw new Error(`unsupported declaration in tern.d.luau: ${t}`);
    // Plain type aliases reject the mutual recursion WindowCx -> Awaitable<X> -> WindowCx that luau-lsp
    // definitions allow; generic aliases see the callback's `cx` as `any` instead.
    if (/^export type \w+<.*\{$/.test(t)) inGeneric = true;
    else if (inGeneric && line === "}") inGeneric = false;
    const plain = line.replace(/^export type /, "type ");
    out.push(inGeneric ? plain.replace(/\bWindowCx\b/g, "any") : plain);
  }
  if (ext || inTern) throw new Error("tern.d.luau ended inside a declaration");
  return out.join("\n");
}

function pluginFiles(dir: string): string[] {
  const lib = join(dir, "lib");
  return ["window.luau", ...(existsSync(lib) ? readdirSync(lib).filter((f) => f.endsWith(".luau")).sort().map((f) => join("lib", f)) : [])];
}

function runAnalyze(dir: string): boolean {
  const name = relative(root, dir);
  const pre = prelude(readFileSync(join(plugin, "tern.d.luau"), "utf8"));
  const preLines = pre.split("\n").length;
  const tmp = mkdtempSync(join(tmpdir(), "tern-dot-luau-"));
  try {
    const files = pluginFiles(dir);
    for (const f of files) {
      const src = readFileSync(join(dir, f), "utf8").split("\n");
      if (src[0]?.trim() !== "--!strict") {
        console.error(`luau-check: ${name}/${f} must start with --!strict`);
        return false;
      }
      // Line 1 stays `--!strict`; original line N (N >= 2) lands on N + preLines.
      const dest = join(tmp, f);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, ["--!strict", pre, ...src.slice(1)].join("\n"));
    }
    console.log(
      `luau-analyze (strict) on ${name}: ${files.length} files; tern.d.luau loaded as a converted prelude ` +
        "(luau-analyze 0.743 has no definition-file flag)",
    );
    const r = spawnSync(analyze, ["--formatter=plain", ...files], { cwd: tmp, encoding: "utf8" });
    const text = `${r.stdout}${r.stderr}`.trim();
    let problems = 0;
    const seen = new Set<string>();
    for (const line of text.split("\n").filter(Boolean)) {
      const d = /^(.+?):(\d+):(\d+)(-\d+)?: (.*)$/.exec(line);
      if (!d) {
        console.log(line);
        continue;
      }
      // Required modules are reported again under their absolute temp path.
      const file = (d[1] ?? "").replace(/^.*\/tern-dot-luau-[^/]+\//, "").replace(/^\.\//, "");
      const n = Number(d[2]) - preLines;
      const where = n >= 2 ? `${name}/${file}:${n}:${d[3]}` : `tern.d.luau prelude (${file}:${d[2]})`;
      const msg = `${where}: ${d[5]}`;
      if (seen.has(msg)) continue;
      seen.add(msg);
      console.log(msg);
      problems++;
    }
    if (r.status !== 0 || problems > 0) {
      console.error(`luau-analyze: ${problems} problem(s), exit ${r.status}`);
      return false;
    }
    console.log("luau-analyze: ok");
    return true;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function runTests(dir: string): boolean {
  const tdir = join(dir, "tests");
  if (!existsSync(tdir)) return true;
  const tests = readdirSync(tdir).filter((f) => f.endsWith("_test.luau")).sort();
  let ok = true;
  for (const t of tests) {
    const r = spawnSync(luau, [join("tests", t)], { cwd: dir, encoding: "utf8" });
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    if (r.status !== 0) {
      console.error(`luau test ${t}: exit ${r.status}`);
      ok = false;
    }
  }
  return ok;
}

let ok = true;
for (const dir of [plugin, join(root, "tern-status")]) {
  const analyzed = runAnalyze(dir);
  const tested = runTests(dir);
  ok &&= analyzed && tested;
}
if (!ok) process.exit(1);
console.log("luau-check: ok");
