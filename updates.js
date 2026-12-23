import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

const VERSION = /^\d+\.\d+\.\d+$/;
/** Plain relative names only, so nothing lands outside the version's folder. */
const NAME = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[\w.\- ()/]+$/;

/** @param {string} a @param {string} b */
export function newer(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** The versions kept on this computer. `dir` belongs to the app alone. @param {string} dir */
export function createStore(dir) {
  const notes = join(dir, "state.json");
  const root = join(dir, "versions");
  /** @type {{ starting: string | null, bad: string[] }} */
  let state = { starting: null, bad: [] };
  try {
    const saved = JSON.parse(readFileSync(notes, "utf8"));
    state = { starting: typeof saved.starting === "string" ? saved.starting : null, bad: Array.isArray(saved.bad) ? saved.bad : [] };
  } catch {}
  const save = () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(notes, JSON.stringify(state));
  };
  const fail = (/** @type {string} */ v) => {
    state = { starting: null, bad: [...new Set([...state.bad, v])] };
    save();
  };
  // Still marked as starting: it never got going last time.
  if (state.starting) fail(state.starting);

  const all = () => (existsSync(root) ? readdirSync(root).filter((v) => VERSION.test(v)).sort((a, b) => (newer(a, b) ? -1 : 1)) : []);
  return {
    path: (/** @type {string} */ v) => join(root, v),
    /** Usable versions, newest first. */
    versions: () => all().filter((v) => !state.bad.includes(v)),
    failed: (/** @type {string} */ v) => state.bad.includes(v),
    fail,
    /** You quit before it finished starting. That says nothing about the version. */
    cancel() {
      if (state.starting === null) return;
      state.starting = null;
      save();
    },
    starting(/** @type {string} */ v) {
      state.starting = v;
      save();
    },
    started(/** @type {string} */ v) {
      state = { starting: null, bad: state.bad.filter((b) => b !== v) };
      save();
      const keep = [v, ...all().filter((x) => newer(v, x) && !state.bad.includes(x)).slice(0, 1)];
      for (const old of all()) if (newer(v, old) && !keep.includes(old)) rmSync(join(root, old), { recursive: true, force: true });
    },
    install(/** @type {string} */ v, /** @type {Buffer} */ data, /** @type {string} */ sha256) {
      if (!VERSION.test(v)) throw new Error(`bad version ${v}`);
      if (createHash("sha256").update(data).digest("hex") !== sha256) throw new Error("the download is damaged");
      const files = Object.entries(JSON.parse(gunzipSync(data).toString("utf8")));
      for (const [name] of files) if (!NAME.test(name) || name.startsWith("/")) throw new Error(`bad file name ${name}`);
      // Built beside its final place, then moved, so a half-written version is never used.
      const part = join(dir, "part");
      rmSync(part, { recursive: true, force: true });
      for (const [name, body] of files) {
        mkdirSync(dirname(join(part, name)), { recursive: true });
        writeFileSync(join(part, name), Buffer.from(/** @type {string} */ (body), "base64"));
      }
      mkdirSync(root, { recursive: true });
      rmSync(join(root, v), { recursive: true, force: true });
      renameSync(part, join(root, v));
    },
  };
}

/**
 * Looks for a newer version and downloads it. It is used the next time the app opens.
 * @param {{ store: ReturnType<typeof createStore>, have: string, shell: number, base: string, fetch: typeof fetch, signal?: AbortSignal }} o
 * @returns {Promise<{ status: "current" | "installed" | "download", version: string }>}
 */
export async function update({ store, have, shell, base, fetch, signal }) {
  const get = async (/** @type {string} */ name) => {
    const r = await fetch(`${base}/${name}`, { signal, cache: "no-store" });
    if (!r.ok) throw new Error(`the update site answered ${r.status}`);
    return r;
  };
  const latest = /** @type {any} */ (await (await get("latest.json")).json());
  if (typeof latest?.version !== "string" || !VERSION.test(latest.version) || typeof latest.sha256 !== "string" || typeof latest.shell !== "number") throw new Error("the update notice can't be read");
  if (!newer(latest.version, have) || store.failed(latest.version)) return { status: "current", version: have };
  if (latest.shell > shell) return { status: "download", version: latest.version };
  store.install(latest.version, Buffer.from(await (await get("app.json.gz")).arrayBuffer()), latest.sha256);
  return { status: "installed", version: latest.version };
}
