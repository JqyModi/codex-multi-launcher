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
