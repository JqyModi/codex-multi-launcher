import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { syncSessionHistory } from "../dist-electron/main/codex-config.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-history-"));
  process.env.CODEX_PROFILE_MANAGER_HOME_OVERRIDE = root;
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, ".codex");
  const sessions = path.join(home, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const tasks = path.join(root, "Documents", "Codex");
  async function rollout(id, cwd) {
    const file = path.join(sessions, id + ".jsonl");
    const event = { type: "session_meta", payload: { id, cwd, model_provider: "original" } };
    await fs.writeFile(file, JSON.stringify(event) + "\n");
    return file;
  }
  async function sync(scope) {
    const dest = path.join(root, scope);
    await syncSessionHistory({ paths: { codexHome: dest }, provider: { id: "target" } },
      { enabled: true, scope }, [{ type: "default", label: "Source", codexHome: home }]);
    return dest;
  }
  return { home, tasks, root, rollout, sync };
}

async function files(home) {
  return (await fs.readdir(path.join(home, "sessions"))).sort();
}

test("project-order IDs resolve through local-projects and stay IDs in the sidebar", async (t) => {
  const { home, tasks, root, rollout, sync } = await fixture(t);
  const id = "2d4f04a1-5995-4f1c-a786-c3ae67cebd62";
  const roots = [path.join(root, "A"), path.join(tasks, "nested project")];
  const project = { id, name: "Demo", rootPaths: roots };
  const state = {
    "project-order": [id, "unresolved-id"],
    "local-projects": { [id]: project },
    "thread-project-assignments": { one: { projectId: id, projectKind: "local" }, unrelated: { projectId: id } }
  };
  await fs.writeFile(path.join(home, ".codex-global-state.json"), JSON.stringify(state));
  await rollout("one", path.join(roots[0], "subdir"));
  await rollout("two", roots[1]);
  await rollout("task", path.join(tasks, "temp"));
  await rollout("unrelated", path.resolve("unresolved-id"));
  const dest = await sync("projects");
  assert.deepEqual(await files(dest), ["one.jsonl", "two.jsonl"]);
  const merged = JSON.parse(await fs.readFile(path.join(dest, ".codex-global-state.json"), "utf8"));
  assert.deepEqual(merged["project-order"], [id]);
  assert.deepEqual(merged["local-projects"][id], project);
  assert.deepEqual(merged["thread-project-assignments"], { one: state["thread-project-assignments"].one });
  assert.deepEqual(await files(await sync("tasks")), ["task.jsonl"]);
  assert.deepEqual(await files(await sync("all")), ["one.jsonl", "task.jsonl", "two.jsonl"]);
});

test("SQLite roots work without global JSON and include committed WAL updates", async (t) => {
  const { home, tasks, rollout, sync } = await fixture(t);
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  t.after(() => db.close());
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE _sqlx_migrations (version INTEGER PRIMARY KEY);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE project_roots (project_id TEXT REFERENCES projects(id), position INTEGER, path TEXT, PRIMARY KEY(project_id, position));
    CREATE TABLE thread_sections (id TEXT PRIMARY KEY);
    CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, model_provider TEXT,
      project_id TEXT REFERENCES projects(id), thread_section_id TEXT REFERENCES thread_sections(id));
    CREATE TABLE thread_dynamic_tools (thread_id TEXT);
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
    CREATE TABLE unrelated_settings (value TEXT);
    INSERT INTO unrelated_settings VALUES ('source only');
    INSERT INTO projects VALUES ('p', 'Demo'), ('nested', 'Nested'), ('shared', 'Shared');
    INSERT INTO thread_sections VALUES ('section');
  `);
  const project = path.join(tasks, "demo_%'s");
  const nested = path.join(project, "src");
  const shared = path.join(project, "shared");
  const addRoot = db.prepare("INSERT INTO project_roots VALUES (?, ?, ?)");
  addRoot.run("p", 0, project);
  addRoot.run("p", 1, shared);
  addRoot.run("nested", 0, nested);
  addRoot.run("shared", 0, shared);
  const addThread = db.prepare("INSERT INTO threads VALUES (?, ?, ?, 'original', ?, 'section')");
  for (const [id, cwd, projectId] of [
    ["parent", project, null], ["child", path.join(nested, "subdir"), null],
    ["assigned", path.join(tasks, "other"), "p"], ["ambiguous", shared, null],
    ["task", path.join(tasks, "demoXother's", "src"), null]
  ]) {
    addThread.run(id, cwd, await rollout(id, cwd), projectId);
  }
  addThread.run("missing", project, path.join(home, "sessions", "missing.jsonl"), null);
  const dest = await sync("projects");
  assert.deepEqual(await files(dest), ["ambiguous.jsonl", "assigned.jsonl", "child.jsonl", "parent.jsonl"]);
  for (const folder of [dest, path.join(dest, "sqlite")]) {
    const target = new DatabaseSync(path.join(folder, "state_5.sqlite"), { readOnly: true });
    try {
      const members = target.prepare("SELECT id, project_id FROM threads ORDER BY id").all();
      assert.deepEqual(members.map(row => [row.id, row.project_id]), [
        ["ambiguous", null], ["assigned", "p"], ["child", "nested"], ["parent", "p"]
      ]);
      assert.equal(target.prepare("SELECT path FROM project_roots WHERE project_id='p' AND position=0").get().path, project);
      assert.equal(target.prepare("SELECT count(*) AS n FROM unrelated_settings").get().n, 0);
      assert.equal(target.prepare("SELECT model_provider FROM threads WHERE id='parent'").get().model_provider, "target");
      assert.deepEqual(target.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      target.close();
    }
  }
  const tasksOnly = await sync("tasks");
  assert.deepEqual(await files(tasksOnly), ["task.jsonl"]);
  const taskDb = new DatabaseSync(path.join(tasksOnly, "state_5.sqlite"), { readOnly: true });
  try {
    assert.equal(taskDb.prepare("SELECT count(*) AS n FROM project_roots").get().n, 0);
  } finally {
    taskDb.close();
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM threads WHERE model_provider='original'").get().n, 6);
  assert.equal(db.prepare("SELECT project_id FROM threads WHERE id='parent'").get().project_id, null);
});

test("desktop SQLite assignments, compressed lineage, and paginated history survive repeated imports", async t => {
  const { zstdCompressSync } = await import("node:zlib");
  const { root, home, sync } = await fixture(t);
  const shared = path.join(root, "shared");
  const old = path.join(root, "previous");
  const settings = new DatabaseSync(path.join(home, ".codex-global-state.sqlite"));
  t.after(() => settings.close());
  settings.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key));`);
  const set = (key, value) => settings.prepare("INSERT INTO settings VALUES ('global',?,?)").run(key, JSON.stringify(value));
  set("local-projects", { a: { name: "A", rootPaths: [shared] }, b: { name: "B", rootPaths: [shared] } });
  set("project-order", ["b", "a"]);
  set("thread-project-assignments", {
    moved: { projectKind: "local", projectId: "a" }, same: { projectKind: "local", projectId: "b" },
    remote: { projectKind: "remote", projectId: "b" }
  });
  set("thread-project-membership-host-ids", { moved: "local", remote: "ssh" });
  const mappingKey = "app-server-project-id-by-legacy-project-id-by-host";
  set(mappingKey, { [`local:${home}`]: { a: "pa", b: "pb" } });
  set("unrelated", "do not copy");
  await fs.writeFile(path.join(home, ".codex-global-state.json"), JSON.stringify({ "local-projects": {}, "project-order": [] }));
  const state = new DatabaseSync(path.join(home, "state_5.sqlite"));
  t.after(() => state.close());
  state.exec(`CREATE TABLE _sqlx_migrations(version INTEGER PRIMARY KEY);
    CREATE TABLE backfill_state(id INTEGER PRIMARY KEY, status TEXT, last_watermark TEXT, last_success_at INTEGER, updated_at INTEGER);
    INSERT INTO backfill_state VALUES (1,'complete','source-only',1,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY);
    CREATE TABLE project_roots(project_id TEXT, position INTEGER, path TEXT, PRIMARY KEY(project_id,position));
    CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, model_provider TEXT, project_id TEXT,
      archived INTEGER, preview TEXT DEFAULT 'ok', title TEXT DEFAULT 'demo', source TEXT DEFAULT 'vscode',
      created_at INTEGER, updated_at INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER, recency_at_ms INTEGER, git_branch TEXT);
    CREATE TABLE thread_dynamic_tools(thread_id TEXT);
    CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);
    INSERT INTO projects VALUES ('pa'),('pb');`);
  for (const p of ["pa", "pb"]) state.prepare("INSERT INTO project_roots VALUES (?,0,?)").run(p, shared);
  const add = state.prepare("INSERT INTO threads(id,cwd,rollout_path,model_provider,project_id,archived) VALUES (?,?,?,'old',NULL,?)");
  for (const id of ["moved", "same", "remote", "child", "invalid"]) {
    const cwd = id === "moved" ? old : shared;
    const file = path.join(home, "sessions", id + ".jsonl");
    const payload = { id: id === "invalid" ? "different" : id, session_id: id === "child" ? "same" : id, cwd, model_provider: "old" };
    const data = JSON.stringify({ type: "session_meta", payload }) + "\n" + "x".repeat(100000);
    await fs.writeFile(file + ".zst", zstdCompressSync(data));
    if (id === "moved") await fs.writeFile(file.replace("moved", "earlier") + ".zst", zstdCompressSync(data));
    add.run(id, cwd, id === "same" ? file + ".zst" : file, id === "same" ? 1 : 0);
  }
  const history = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  t.after(() => history.close());
  history.exec(`CREATE TABLE thread_turns(thread_id TEXT PRIMARY KEY, turn_id TEXT);
    INSERT INTO thread_turns VALUES ('moved','one'),('same','two'),('remote','three'),('invalid','four');`);
  await fs.mkdir(path.join(home, "sqlite"));
  const catalog = new DatabaseSync(path.join(home, "sqlite", "codex.db"));
  t.after(() => catalog.close());
  catalog.exec(`CREATE TABLE local_thread_catalog(host_id TEXT,thread_id TEXT,display_title TEXT,source_created_at REAL,
    source_updated_at REAL,cwd TEXT,source_kind TEXT,source_detail TEXT,model_provider TEXT,git_branch TEXT,observation_sequence INTEGER,
    missing_candidate INTEGER,project_id TEXT,PRIMARY KEY(host_id,thread_id));
    CREATE TABLE local_thread_catalog_hosts(host_id TEXT PRIMARY KEY,host_kind TEXT);
    CREATE TABLE local_thread_catalog_metadata(id INTEGER PRIMARY KEY,catalog_revision INTEGER);
    CREATE TABLE local_thread_catalog_sync_state(host_id TEXT PRIMARY KEY,watermark_updated_at REAL,initial_build_complete INTEGER,observation_sequence INTEGER);
    CREATE TABLE automations(id TEXT); INSERT INTO automations VALUES('private');`);
  const metadata = new DatabaseSync(path.join(home, "turn_metadata_1.sqlite"));
  t.after(() => metadata.close());
  metadata.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY, rollout TEXT, turn_id TEXT, position INTEGER,
    final_agent_ordinal INTEGER, UNIQUE(rollout,turn_id));
    CREATE TABLE facts(turn INTEGER, ordinal INTEGER, fact_index INTEGER, item_id TEXT, payload BLOB,
      PRIMARY KEY(turn,ordinal,fact_index));
    INSERT INTO turns VALUES (7,'moved','one',1,2),(8,'remote','three',1,2);
    INSERT INTO facts VALUES (7,1,0,'included',NULL),(8,1,0,'excluded',NULL);`);
  const dest = await sync("projects");
  const destFile = path.join(dest, "sessions", "moved.jsonl");
  const body = await fs.readFile(destFile, "utf8");
  assert.equal(JSON.parse(body.split("\n")[0]).payload.model_provider, "target");
  assert.equal(body.split("\n")[1].length, 100000);
  await fs.appendFile(destFile, "\nlocal edit");
  const target = new DatabaseSync(path.join(dest, "sqlite", "codex.db"));
  t.after(() => target.close());
  target.exec("INSERT INTO local_thread_catalog(host_id,thread_id) VALUES('other','existing')");
  await sync("projects");
  assert.equal(await fs.readFile(destFile, "utf8"), body + "\nlocal edit");
  assert.deepEqual(await files(dest), ["child.jsonl", "earlier.jsonl", "moved.jsonl", "same.jsonl"]);
  assert.equal(target.prepare("SELECT count(*) AS n FROM automations").get().n, 0);
  assert.equal(target.prepare("SELECT count(*) AS n FROM local_thread_catalog WHERE host_id='other'").get().n, 1);
  assert.equal(target.prepare("SELECT project_id FROM local_thread_catalog WHERE thread_id='moved'").get().project_id, "pa");
  assert.equal(target.prepare("SELECT count(*) AS n FROM local_thread_catalog WHERE thread_id='same'").get().n, 0);
  const migrated = new DatabaseSync(path.join(dest, ".codex-global-state.sqlite"), { readOnly: true });
  t.after(() => migrated.close());
  const values = Object.fromEntries(migrated.prepare("SELECT key,value FROM settings").all().map(r => [r.key, JSON.parse(r.value)]));
  assert.deepEqual(values["project-order"], ["b", "a"]);
  assert.deepEqual(values[mappingKey], { [`local:${dest}`]: { a: "pa", b: "pb" } });
  assert.deepEqual(Object.keys(values["thread-project-assignments"]).sort(), ["moved", "same"]);
  assert.equal(values.unrelated, undefined);
  const destHistory = new DatabaseSync(path.join(dest, "thread_history_1.sqlite"), { readOnly: true });
  t.after(() => destHistory.close());
  assert.equal(destHistory.prepare("SELECT count(*) AS n FROM thread_turns").get().n, 2);
  const destState = new DatabaseSync(path.join(dest, "state_5.sqlite"), { readOnly: true });
  t.after(() => destState.close());
  const importedMeta = new DatabaseSync(path.join(dest, "turn_metadata_1.sqlite"), { readOnly: true });
  t.after(() => importedMeta.close());
  assert.deepEqual(importedMeta.prepare("SELECT item_id FROM facts JOIN turns ON turns.id=facts.turn").all().map(r => r.item_id), ["included"]);
  assert.equal(destState.prepare("SELECT status FROM backfill_state").get().status, "complete");
  assert.equal(destState.prepare("SELECT last_watermark FROM backfill_state").get().last_watermark, null);
  assert.equal(destState.prepare("SELECT project_id FROM threads WHERE id='same'").get().project_id, "pb");
  assert.equal(destState.prepare("SELECT rollout_path FROM threads WHERE id='same'").get().rollout_path, path.join(dest, "sessions", "same.jsonl"));
});
