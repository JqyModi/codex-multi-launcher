import { importRollouts, type SessionReference, type SessionSyncReport } from "./session-rollouts.js";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ensureDir, pathExists } from "./fs-utils.js";
import { getDefaultCodexHome, getRuntimePlatform } from "./paths.js";
import type { ConfigBackupInfo, ManagedProfile, RestoreConfigBackupResult, SessionHistorySyncInput, SessionHistorySyncResolvedSource, SessionHistorySyncScope } from "../shared/types.js";

const execFileAsync = promisify(execFile);

const INHERITED_CODEX_HOME_ENTRIES = [
  "AGENTS.md",
  "instructions.md",
  "config.json",
  "mcp.json",
  "skills",
  "plugins"
];

const SESSION_HISTORY_INDEX_FILES = [
  "session_index.jsonl",
  "history.jsonl"
];

const GLOBAL_STATE_FILE = ".codex-global-state.json";
const GLOBAL_STATE_DB = ".codex-global-state.sqlite";
const PROJECT_MAPPING = "app-server-project-id-by-legacy-project-id-by-host";
const PROJECT_KEYS = ["local-projects", "project-order", "thread-project-assignments", "thread-project-membership-host-ids", PROJECT_MAPPING];
const THREAD_STATE_DATABASE_PATHS = [
  "state_5.sqlite",
  path.join("sqlite", "state_5.sqlite")
];

const SOURCE_KIND_SQL = `
CASE
  WHEN source IN ('cli', 'vscode', 'exec', 'appServer', 'unknown') THEN source
  WHEN source LIKE '{"subagent":%' THEN 'subAgent'
  ELSE 'unknown'
END
`;

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    all(): Record<string, unknown>[];
    get(): Record<string, unknown> | undefined;
  };
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (databasePath: string, options?: { readOnly: boolean }) => NodeSqliteDatabase;
}

let nodeSqliteModulePromise: Promise<NodeSqliteModule | null> | null = null;

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function renderConfig(profile: ManagedProfile): string {
  const lines: string[] = [
    `model = ${tomlString(profile.provider.model)}`,
    `model_reasoning_effort = ${tomlString(profile.provider.reasoningEffort)}`,
    ""
  ];

  if (profile.provider.type === "third_party_responses") {
    lines.unshift(`model_provider = ${tomlString(profile.provider.id)}`);
    lines.push(
      `[model_providers.${profile.provider.id}]`,
      `name = ${tomlString(profile.provider.displayName)}`,
      `base_url = ${tomlString(profile.provider.baseUrl ?? "")}`,
      `env_key = ${tomlString(profile.provider.envKeyName)}`,
      `temp_env_key = ${tomlString(profile.provider.envKeyName)}`,
      `wire_api = "responses"`,
      `requires_openai_auth = false`,
      ""
    );
  }

  return `${lines.join("\n")}`;
}

function renderRootConfig(profile: ManagedProfile): string {
  const lines = [
    ...(profile.provider.type === "third_party_responses" ? [`model_provider = ${tomlString(profile.provider.id)}`] : []),
    `model = ${tomlString(profile.provider.model)}`,
    `model_reasoning_effort = ${tomlString(profile.provider.reasoningEffort)}`
  ];
  return lines.join("\n");
}

function renderProviderConfig(profile: ManagedProfile): string {
  if (profile.provider.type !== "third_party_responses") {
    return "";
  }

  return [
    `[model_providers.${profile.provider.id}]`,
    `name = ${tomlString(profile.provider.displayName)}`,
    `base_url = ${tomlString(profile.provider.baseUrl ?? "")}`,
    `env_key = ${tomlString(profile.provider.envKeyName)}`,
    `temp_env_key = ${tomlString(profile.provider.envKeyName)}`,
    `wire_api = "responses"`,
    `requires_openai_auth = false`
  ].join("\n");
}

export async function writeCodexAuth(profile: ManagedProfile, apiKey: string): Promise<string> {
  await ensureDir(profile.paths.codexHome);
  const authPath = path.join(profile.paths.codexHome, "auth.json");
  await fs.writeFile(
    authPath,
    `${JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: apiKey }, null, 2)}\n`,
    { mode: 0o600 }
  );
  return authPath;
}

export async function inheritDefaultCodexHomeResources(profile: ManagedProfile): Promise<void> {
  const defaultCodexHome = path.resolve(getDefaultCodexHome());
  const profileCodexHome = path.resolve(profile.paths.codexHome);

  if (defaultCodexHome === profileCodexHome || !(await pathExists(defaultCodexHome))) {
    return;
  }

  await ensureDir(profile.paths.codexHome);
  await Promise.all(INHERITED_CODEX_HOME_ENTRIES.map((entry) => copyIfExists(path.join(defaultCodexHome, entry), path.join(profileCodexHome, entry))));
}

export async function syncSessionHistory(profile: ManagedProfile, historySync: SessionHistorySyncInput, resolvedSources?: SessionHistorySyncResolvedSource[]): Promise<SessionSyncReport> {
  const defaultCodexHome = path.resolve(getDefaultCodexHome());
  const profileCodexHome = path.resolve(profile.paths.codexHome);
  const sources = resolvedSources?.length
    ? resolvedSources
    : [{ type: "default" as const, label: "Current Codex / ChatGPT", codexHome: defaultCodexHome }];

  const report: SessionSyncReport = {
    copied: 0, preserved: 0, skipped: { missing: 0, invalid: 0, outsideScope: 0 }, failures: []
  };

  await ensureDir(profile.paths.codexHome);
  for (const source of sources) {
    const sourceCodexHome = path.resolve(source.codexHome);
    if (sourceCodexHome === profileCodexHome || !(await pathExists(sourceCodexHome))) {
      continue;
    }
    await syncSessionHistoryIfRequested(sourceCodexHome, profileCodexHome, profile.provider.id, historySync, report);
  }
  return report;
}

export async function repairProfileGlobalState(profile: ManagedProfile): Promise<void> {
  const statePath = path.join(profile.paths.codexHome, GLOBAL_STATE_FILE);
  if (!(await pathExists(statePath))) {
    return;
  }

  const currentState = await readJsonObject(statePath);
  const repairedState = sanitizeCodexGlobalState(currentState);
  await fs.writeFile(statePath, `${JSON.stringify(repairedState)}\n`, { mode: 0o600 });
}

async function syncSessionHistoryIfRequested(sourceCodexHome: string, profileCodexHome: string, profileProviderId: string, historySync: SessionHistorySyncInput | undefined, report: SessionSyncReport): Promise<void> {
  const legacyProjectPath = process.env.CODEX_PROFILE_MANAGER_SESSION_SYNC_PROJECT?.trim();
  const shouldSync = historySync?.enabled || Boolean(legacyProjectPath);
  if (!shouldSync) {
    return;
  }

  const syncScope = historySync?.scope ?? "projects";
  const sourceStateDb = path.join(sourceCodexHome, "state_5.sqlite");
  const threadColumns = new Set<string>();
  if (await pathExists(sourceStateDb)) {
    for (const column of await querySqliteRows(sourceStateDb, "PRAGMA table_info(threads)")) {
      threadColumns.add(String(column.name));
    }
  }
  const sourceState = await readProjectState(sourceCodexHome);
  const projectPaths = await getProjectHistoryRoots(sourceCodexHome, sourceState, legacyProjectPath);
  const assignments = localAssignments(sourceState, projectPaths);
  const references: SessionReference[] = [];
  const selectors: HistorySyncSelectors = {
    scope: syncScope,
    projectPaths,
    assignedThreadIds: new Set(legacyProjectPath ? [] : assignments.keys()),
    sourceTaskRoots: getTaskHistoryRoots(sourceCodexHome)
  };
  if (threadColumns.size) {
    const fields = ["id", "cwd", "rollout_path", "project_id", "attached_thread_parent_id"].filter(k => threadColumns.has(k));
    const rows = await querySqliteRows(sourceStateDb, `SELECT ${fields.join(",")} FROM threads`);
    for (const row of rows) {
      if (typeof row.id !== "string" || typeof row.cwd !== "string" || typeof row.rollout_path !== "string") continue;
      if (!legacyProjectPath && row.project_id != null) selectors.assignedThreadIds.add(row.id);
      references.push({ id: row.id, cwd: row.cwd, rolloutPath: row.rollout_path });
    }
    // Attached chats can retain the previous directory of a renamed project.
    for (const row of rows) {
      if (typeof row.attached_thread_parent_id === "string" && selectors.assignedThreadIds.has(row.attached_thread_parent_id)) {
        selectors.assignedThreadIds.add(String(row.id));
      }
    }
  }
  const targetDb = path.join(profileCodexHome, "state_5.sqlite");
  const existing = new Map<string, string>();
  if (await pathExists(targetDb) && await sqliteTableExists(targetDb, "threads")) {
    for (const row of await querySqliteRows(targetDb, "SELECT id, rollout_path FROM threads")) {
      existing.set(String(row.id), String(row.rollout_path));
    }
  }
  const hosts = asStringRecord(sourceState["thread-project-membership-host-ids"]);
  const memberships = asObject(sourceState["thread-project-assignments"]);
  const imported = await importRollouts(sourceCodexHome, profileCodexHome, profileProviderId, references, existing,
    (sessionId, cwd) => (!hosts[sessionId] || hosts[sessionId] === "local") &&
      asObject(memberships[sessionId]).projectKind !== "remote" &&
      shouldSyncSessionMetadata({ sessionId, cwd }, selectors), report);
  const sourceSessionIds = new Set(imported.keys());
  if (!sourceSessionIds.size) return;
  const targetState = await readProjectState(profileCodexHome);
  const sourceMap = projectMapping(sourceState, sourceCodexHome);
  const assignedProjects = new Map<string, string>();
  const localTarget = localAssignments(targetState, projectPaths);
  const targetMap = projectMapping(targetState, profileCodexHome);
  for (const id of sourceSessionIds) {
    const project = localTarget.get(id) ?? assignments.get(id);
    if (project && syncScope !== "tasks") {
      const serverId = targetMap[project] ?? sourceMap[project] ?? project;
      assignedProjects.set(id, serverId);
    }
  }

  await Promise.all(SESSION_HISTORY_INDEX_FILES.map((entry) => copyFilteredSessionIndexFile(
    path.join(sourceCodexHome, entry),
    path.join(profileCodexHome, entry),
    sourceSessionIds
  )));
  if (threadColumns.size) {
    const schema = await querySqliteRows(sourceStateDb,
      "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid");
    const state = {
      sourceDb: sourceStateDb, schema, threadColumns, imported, assignedProjects,
      projectPaths: syncScope === "tasks" ? [] : projectPaths
    };
    await Promise.all(THREAD_STATE_DATABASE_PATHS.map((entry) => syncProjectThreadState(
      state, path.join(profileCodexHome, entry), profileProviderId
    )));
  }
  await syncPaginatedHistory(sourceCodexHome, profileCodexHome, sourceSessionIds);
  await syncProjectDesktopCatalogIfPossible(sourceCodexHome, profileCodexHome, sourceSessionIds);
  await syncProjectGlobalStateIfPossible(sourceCodexHome, profileCodexHome, projectPaths, syncScope, sourceSessionIds, sourceState, targetState);
}

interface HistorySyncSelectors {
  scope: SessionHistorySyncScope;
  projectPaths: string[];
  assignedThreadIds: Set<string>;
  sourceTaskRoots: string[];
}

async function getProjectHistoryRoots(defaultCodexHome: string, state: Record<string, unknown>, legacyProjectPath?: string): Promise<string[]> {
  if (legacyProjectPath) {
    return [path.resolve(legacyProjectPath)];
  }

  // project-order can mix legacy paths and opaque IDs. Never resolve an ID
  // against the launcher's working directory.
  const roots = [
    ...asStringArray(state["project-order"]),
    ...asStringArray(state["electron-saved-workspace-roots"]),
    ...Object.values(asObject(state["local-projects"])).flatMap(project => asStringArray(asObject(project).rootPaths))
  ];
  const db = path.join(defaultCodexHome, "state_5.sqlite");
  if (await pathExists(db) && await sqliteTableExists(db, "project_roots")) {
    const rows = await querySqliteRows(db, "SELECT DISTINCT path FROM project_roots");
    for (const row of rows) {
      if (typeof row.path === "string") {
        roots.push(row.path);
      }
    }
  }
  return Array.from(new Set(roots.filter(isProjectRoot).map(root => path.resolve(root))));
}

function isProjectRoot(root: string): boolean {
  return path.isAbsolute(root) && isSafeGlobalWorkspaceRoot(root);
}

function getTaskHistoryRoots(sourceCodexHome: string): string[] {
  return Array.from(new Set([
    path.join(path.dirname(getDefaultCodexHome()), "Documents", "Codex"),
    path.join(path.dirname(sourceCodexHome), "Documents", "Codex")
  ].map((entry) => path.resolve(entry))));
}

function isProjectSession(cwd: string, projectPath: string): boolean {
  const normalizedCwd = path.resolve(cwd);
  return normalizedCwd === projectPath || normalizedCwd.startsWith(projectPath.endsWith(path.sep) ? projectPath : projectPath + path.sep);
}

function isProjectHistorySession(cwd: string, projectPaths: string[]): boolean {
  return projectPaths.some((projectPath) => isProjectSession(cwd, projectPath));
}

function isTaskHistorySession(cwd: string, selectors: HistorySyncSelectors): boolean {
  const normalizedCwd = path.resolve(cwd);
  return selectors.sourceTaskRoots.some((sourceTaskRoot) => normalizedCwd === sourceTaskRoot
    || normalizedCwd.startsWith(`${sourceTaskRoot}${path.sep}`));
}

function shouldSyncSessionMetadata(metadata: { sessionId: string; cwd: string }, selectors: HistorySyncSelectors): boolean {
  const isProject = selectors.assignedThreadIds.has(metadata.sessionId) || isProjectHistorySession(metadata.cwd, selectors.projectPaths);
  const isTask = isTaskHistorySession(metadata.cwd, selectors);
  if (selectors.scope === "projects") {
    return isProject;
  }
  if (selectors.scope === "tasks") {
    return isTask && !isProject;
  }
  return isProject || isTask;
}

async function copyFilteredSessionIndexFile(sourcePath: string, destinationPath: string, inheritedSessionIds: Set<string>): Promise<void> {
  if (inheritedSessionIds.size === 0 || !(await pathExists(sourcePath))) {
    return;
  }

  const source = await fs.readFile(sourcePath, "utf8");
  const filteredLines = source
    .split("\n")
    .filter((line) => shouldKeepSessionIndexLine(line, inheritedSessionIds));

  if (filteredLines.length === 0) {
    return;
  }

  await ensureDir(path.dirname(destinationPath));
  const existingLines = await pathExists(destinationPath)
    ? (await fs.readFile(destinationPath, "utf8")).split("\n").filter(Boolean)
    : [];
  const mergedLines = Array.from(new Set([...existingLines, ...filteredLines]));
  await fs.writeFile(destinationPath, `${mergedLines.join("\n")}\n`, { mode: 0o600 });
}

function shouldKeepSessionIndexLine(line: string, inheritedSessionIds: Set<string>): boolean {
  if (!line.trim()) {
    return false;
  }

  try {
    const item = JSON.parse(line) as { id?: string; session_id?: string };
    const sessionId = item.session_id ?? item.id;
    return Boolean(sessionId && inheritedSessionIds.has(sessionId));
  } catch {
    return false;
  }
}

interface HistoryDatabase {
  sourceDb: string;
  schema: Record<string, unknown>[];
  threadColumns: Set<string>;
  imported: Map<string, string>;
  assignedProjects: Map<string, string>;
  projectPaths: string[];
}

async function syncProjectThreadState(
  { sourceDb, schema, threadColumns, projectPaths, imported, assignedProjects }: HistoryDatabase,
  destinationDb: string,
  profileProviderId: string
): Promise<void> {
  await ensureDir(path.dirname(destinationDb));
  // Read the live schema through SQLite. Copying the main file alone misses
  // committed WAL pages and also brings across unrelated account state.
  const fresh = !(await pathExists(destinationDb));
  if (fresh || !(await sqliteTableExists(destinationDb, "threads"))) {
    await runSqlite(destinationDb, schema.map(row => row.sql + ";").join("\n"));
  }

  const selectedSessionIdsSql = Array.from(imported, ([id, rollout]) => {
    const project = assignedProjects.get(id);
    return `(${sqlString(id)}, ${sqlString(rollout)}, ${project ? sqlString(project) : "NULL"})`;
  }).join(",");
  const sourceUrl = pathToFileURL(sourceDb);
  sourceUrl.search = "mode=ro";
  const tables = new Set(schema.map(row => row.name));
  const hasProjectId = threadColumns.has("project_id");
  const copyProjects = tables.has("projects") && tables.has("project_roots") && (projectPaths.length > 0 || hasProjectId);
  const rootList = projectPaths.map(sqlString).join(",") || "NULL";
  const backfill = fresh && tables.has("backfill_state")
    ? new Set((await querySqliteRows(sourceDb, "PRAGMA table_info(backfill_state)")).map(r => r.name))
    : new Set();
  const canCarryBackfill = ["id", "status", "last_success_at", "updated_at", "last_watermark"].every(key => backfill.has(key));
  const sql = `
PRAGMA busy_timeout = 10000;
ATTACH DATABASE ${sqlString(sourceUrl.href)} AS source;
BEGIN;
CREATE TEMP TABLE selected_history_ids (id TEXT PRIMARY KEY, rollout TEXT, project TEXT);
INSERT INTO selected_history_ids VALUES ${selectedSessionIdsSql};
CREATE TEMP TABLE new_history_ids AS SELECT id FROM selected_history_ids EXCEPT SELECT id FROM main.threads;
INSERT OR IGNORE INTO _sqlx_migrations SELECT * FROM source._sqlx_migrations;
${copyProjects ? `
INSERT OR IGNORE INTO projects SELECT * FROM source.projects
  WHERE id IN (SELECT project_id FROM source.project_roots WHERE path IN (${rootList}))
  OR id IN (SELECT project FROM selected_history_ids)
  ${hasProjectId ? "OR id IN (SELECT project_id FROM source.threads WHERE id IN (SELECT id FROM selected_history_ids))" : ""};
INSERT OR IGNORE INTO project_roots SELECT * FROM source.project_roots WHERE project_id IN (SELECT id FROM main.projects);` : ""}
${tables.has("thread_sections") && threadColumns.has("thread_section_id") ? `
INSERT OR IGNORE INTO thread_sections SELECT * FROM source.thread_sections
  WHERE id IN (SELECT thread_section_id FROM source.threads WHERE id IN (SELECT id FROM selected_history_ids));` : ""}
INSERT INTO threads SELECT * FROM source.threads WHERE id IN (SELECT id FROM new_history_ids);
UPDATE threads SET rollout_path = (SELECT rollout FROM selected_history_ids WHERE id = threads.id)
WHERE id IN (SELECT id FROM selected_history_ids)
  AND rollout_path <> (SELECT rollout FROM selected_history_ids WHERE id = threads.id);
UPDATE threads SET model_provider = ${sqlString(profileProviderId)}
WHERE id IN (SELECT id FROM selected_history_ids) AND model_provider <> ${sqlString(profileProviderId)};
${copyProjects && hasProjectId ? `
UPDATE threads SET project_id = (SELECT project FROM selected_history_ids WHERE id = threads.id)
WHERE (project_id IS NULL OR id IN (SELECT id FROM new_history_ids))
  AND id IN (SELECT id FROM selected_history_ids WHERE project IN (SELECT id FROM main.projects));` : ""}
${copyProjects && hasProjectId && projectPaths.length ? `
-- Old threads often have a cwd but no project_id. Prefer the deepest root
-- and leave ties unassigned rather than guessing between projects.
UPDATE threads SET project_id = (
  SELECT CASE WHEN count(DISTINCT project_id) = 1 THEN min(project_id) END
  FROM source.project_roots
  WHERE path IN (${rootList}) AND (threads.cwd = path OR instr(threads.cwd, path || ${sqlString(path.sep)}) = 1)
  GROUP BY path ORDER BY length(path) DESC LIMIT 1
) WHERE project_id IS NULL AND id IN (SELECT id FROM new_history_ids);` : ""}
INSERT OR IGNORE INTO thread_dynamic_tools
  SELECT * FROM source.thread_dynamic_tools
  WHERE thread_id IN (SELECT id FROM new_history_ids);
${tables.has("thread_attachments") ? `
INSERT OR IGNORE INTO thread_attachments SELECT * FROM source.thread_attachments
  WHERE thread_id IN (SELECT id FROM new_history_ids);` : ""}
${tables.has("session_model_ids") ? `
INSERT OR IGNORE INTO session_model_ids SELECT * FROM source.session_model_ids
  WHERE session_id IN (SELECT id FROM new_history_ids);` : ""}
INSERT OR IGNORE INTO thread_spawn_edges
  SELECT * FROM source.thread_spawn_edges
  WHERE (parent_thread_id IN (SELECT id FROM new_history_ids) OR child_thread_id IN (SELECT id FROM new_history_ids))
    AND parent_thread_id IN (SELECT id FROM main.threads) AND child_thread_id IN (SELECT id FROM main.threads);
${canCarryBackfill ? `
-- A fresh, fully indexed snapshot needs no second backfill. Replaying old
-- thread_settings_applied events would restore the source model provider.
-- Never inherit a cursor, an in-progress scan or a partial session index.
INSERT OR IGNORE INTO main.backfill_state (id, status, last_success_at, updated_at)
  SELECT id, status, last_success_at, updated_at FROM source.backfill_state
  WHERE status = 'complete' AND NOT EXISTS (
    SELECT id FROM selected_history_ids EXCEPT SELECT id FROM main.threads
  );` : ""}
DROP TABLE selected_history_ids;
COMMIT;
DETACH DATABASE source;
`;

  await runSqlite(destinationDb, sql);
}

async function runSqlite(databasePath: string, sql: string): Promise<void> {
  const sqlite = await loadNodeSqliteModule();
  if (sqlite) {
    const database = new sqlite.DatabaseSync(databasePath);
    try {
      database.exec(sql);
    } finally {
      database.close();
    }
    return;
  }

  await execFileAsync("sqlite3", [databasePath, sql], { maxBuffer: 1024 * 1024 * 10 });
}

async function sqliteTableExists(databasePath: string, tableName: string): Promise<boolean> {
  try {
    const row = await querySqliteOne(databasePath, `SELECT name FROM sqlite_master WHERE type='table' AND name=${sqlString(tableName)};`);
    return row?.name === tableName;
  } catch {
    return false;
  }
}

async function querySqliteRows(databasePath: string, sql: string): Promise<Record<string, unknown>[]> {
  const sqlite = await loadNodeSqliteModule();
  if (sqlite) {
    const database = new sqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      return database.prepare(sql).all();
    } finally {
      database.close();
    }
  }

  const { stdout } = await execFileAsync("sqlite3", ["-readonly", "-json", databasePath, sql], { maxBuffer: 1024 * 1024 * 10 });
  return stdout.trim() ? JSON.parse(stdout) as Record<string, unknown>[] : [];
}

async function querySqliteOne(databasePath: string, sql: string): Promise<Record<string, unknown> | undefined> {
  const rows = await querySqliteRows(databasePath, sql);
  return rows[0];
}

async function loadNodeSqliteModule(): Promise<NodeSqliteModule | null> {
  nodeSqliteModulePromise ??= import("node:sqlite")
    .then((module) => module as unknown as NodeSqliteModule)
    .catch(() => null);
  return nodeSqliteModulePromise;
}

function renderSelectedSessionIdsSql(sessionIds: Set<string>): string {
  if (sessionIds.size === 0) {
    return "";
  }

  return `INSERT OR IGNORE INTO selected_history_ids (id) VALUES ${Array.from(sessionIds).map((id) => `(${sqlString(id)})`).join(",")};`;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// A paginated thread needs its turns and items even when the rollout exists.
// Only carry rows for successfully imported local threads. Turn rowids are
// database-local, so facts must be joined through the stable logical key.
async function syncPaginatedHistory(source: string, target: string, ids: Set<string>): Promise<void> {
  for (const name of ["thread_history_1.sqlite", "turn_metadata_1.sqlite"]) {
    const sourceDb = path.join(source, name);
    if (!(await pathExists(sourceDb))) continue;
    const targetDb = path.join(target, name);
    const schema = await querySqliteRows(sourceDb,
      "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid");
    const tables = new Set(schema.map(row => row.name));
    const fresh = !(await pathExists(targetDb));
    const version = await querySqliteOne(sourceDb, "PRAGMA user_version");
    const url = pathToFileURL(sourceDb);
    url.search = "mode=ro";
    const historyTables = ["thread_turns", "thread_items", "thread_realtime_items", "thread_history_projection_state"];
    const statements = historyTables.filter(table => tables.has(table)).map(table =>
      `INSERT OR IGNORE INTO main.${table} SELECT * FROM source.${table} WHERE thread_id IN (SELECT id FROM selected_history_ids);`);
    if (tables.has("turns") && tables.has("facts")) {
      statements.push(`INSERT OR IGNORE INTO main.turns (rollout, turn_id, position, final_agent_ordinal)
        SELECT rollout, turn_id, position, final_agent_ordinal FROM source.turns
        WHERE rollout IN (SELECT id FROM selected_history_ids);
        INSERT OR IGNORE INTO main.facts (turn, ordinal, fact_index, item_id, payload)
        SELECT dest.id, f.ordinal, f.fact_index, f.item_id, f.payload FROM source.facts f
        JOIN source.turns original ON original.id=f.turn
        JOIN main.turns dest ON dest.rollout=original.rollout AND dest.turn_id=original.turn_id
        WHERE original.rollout IN (SELECT id FROM selected_history_ids);`);
    }
    if (!statements.length) continue;
    await runSqlite(targetDb, `
      PRAGMA busy_timeout = 10000;
      ATTACH DATABASE ${sqlString(url.href)} AS source;
      BEGIN;
      ${fresh ? schema.map(row => row.sql + ";").join("\n") : ""}
      ${fresh ? `PRAGMA main.user_version = ${Number(version?.user_version ?? 0)};` : ""}
      ${fresh && tables.has("_sqlx_migrations") ? "INSERT INTO main._sqlx_migrations SELECT * FROM source._sqlx_migrations;" : ""}
      CREATE TEMP TABLE selected_history_ids (id TEXT PRIMARY KEY);
      ${renderSelectedSessionIdsSql(ids)}
      ${statements.join("\n")}
      COMMIT;`);
  }
}

async function syncProjectDesktopCatalogIfPossible(source: string, destination: string, ids: Set<string>): Promise<void> {
  const stateDb = path.join(destination, "state_5.sqlite");
  if (!(await pathExists(stateDb))) return;
  const stateCols = new Set((await querySqliteRows(stateDb, "PRAGMA table_info(threads)")).map(r => r.name));
  const stateUrl = pathToFileURL(stateDb);
  stateUrl.search = "mode=ro";
  for (const name of ["codex.db", "codex-dev.db"]) {
    const sourceDb = path.join(source, "sqlite", name);
    const targetDb = path.join(destination, "sqlite", name);
    if (!(await pathExists(targetDb))) {
      if (!(await pathExists(sourceDb)) || !(await sqliteTableExists(sourceDb, "local_thread_catalog"))) continue;
      await ensureDir(path.dirname(targetDb));
      // Recreate the schema without inheriting other accounts, automations or remote hosts.
      const schema = await querySqliteRows(sourceDb, "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid");
      const version = await querySqliteOne(sourceDb, "PRAGMA user_version");
      const sourceUrl = pathToFileURL(sourceDb);
      sourceUrl.search = "mode=ro";
      await runSqlite(targetDb, `
        ATTACH DATABASE ${sqlString(sourceUrl.href)} AS original;
        BEGIN;
        ${schema.map(row => row.sql + ";").join("\n")}
        ${schema.some(r => r.name === "codex_schema_migrations") ? "INSERT INTO codex_schema_migrations SELECT * FROM original.codex_schema_migrations;" : ""}
        PRAGMA main.user_version = ${Number(version?.user_version ?? 0)};
        COMMIT;`);
    }
    const columns = new Set((await querySqliteRows(targetDb, "PRAGMA table_info(local_thread_catalog)")).map(r => r.name));
    if (!columns.size) continue;
    const hasProject = columns.has("project_id") && stateCols.has("project_id");
    const extras = ["project_id", "originator", "thread_source"].filter(key => columns.has(key) && stateCols.has(key));
    const recency = "COALESCE(NULLIF(recency_at_ms,0), updated_at_ms, updated_at * 1000) / 1000.0";
    const extraValues = [...extras];
    if (columns.has("source_recency_at")) {
      extras.push("source_recency_at");
      extraValues.push(recency);
    }
    await runSqlite(targetDb, `
      PRAGMA busy_timeout = 10000;
      ATTACH DATABASE ${sqlString(stateUrl.href)} AS state;
      BEGIN;
      CREATE TEMP TABLE selected_history_ids (id TEXT PRIMARY KEY);
      ${renderSelectedSessionIdsSql(ids)}
      INSERT OR IGNORE INTO local_thread_catalog_hosts (host_id,host_kind) VALUES ('local','local');
      INSERT OR IGNORE INTO local_thread_catalog_sync_state (host_id, watermark_updated_at, initial_build_complete, observation_sequence)
        VALUES ('local', NULL, 0, 1);
      INSERT INTO local_thread_catalog (
        host_id, thread_id, display_title, source_created_at, source_updated_at, cwd, source_kind,
        source_detail, model_provider, git_branch, observation_sequence, missing_candidate
        ${extras.map(key => ", " + key).join("")}
      ) SELECT 'local', id, title, COALESCE(created_at_ms,created_at * 1000) / 1000.0,
        ${recency}, cwd, ${SOURCE_KIND_SQL}, NULL, model_provider, git_branch,
        (SELECT observation_sequence FROM local_thread_catalog_sync_state WHERE host_id='local'), 0
        ${extraValues.map(value => ", " + value).join("")}
      FROM state.threads
      WHERE archived=0 AND preview<>'' AND id IN (SELECT id FROM selected_history_ids)
        AND source NOT LIKE '{"subagent":%'
        ${stateCols.has("attached_thread_parent_id") ? "AND attached_thread_parent_id IS NULL" : ""}
      ON CONFLICT(host_id,thread_id) DO UPDATE SET model_provider=excluded.model_provider
        ${hasProject ? ", project_id=COALESCE(local_thread_catalog.project_id, excluded.project_id)" : ""}
        WHERE local_thread_catalog.model_provider IS NOT excluded.model_provider
        ${hasProject ? "OR (local_thread_catalog.project_id IS NULL AND excluded.project_id IS NOT NULL)" : ""};
      INSERT INTO local_thread_catalog_metadata (id,catalog_revision) VALUES (1,1)
        ON CONFLICT(id) DO UPDATE SET catalog_revision=catalog_revision+1 WHERE changes()>0;
      COMMIT;`);
    // The release database is authoritative when both flavors are present.
    break;
  }
}

async function readProjectState(home: string): Promise<Record<string, unknown>> {
  const state = await readJsonObject(path.join(home, GLOBAL_STATE_FILE));
  const db = path.join(home, GLOBAL_STATE_DB);
  if (!(await pathExists(db)) || !(await sqliteTableExists(db, "settings"))) return state;
  const rows = await querySqliteRows(db,
    `SELECT key,value FROM settings WHERE scope='global' AND key IN (${PROJECT_KEYS.map(sqlString).join(",")})`);
  for (const { key, value } of rows) {
    if (typeof key === "string" && typeof value === "string") state[key] = JSON.parse(value);
  }
  return state;
}

function projectMapping(state: Record<string, unknown>, home: string): Record<string, string> {
  return asStringRecord(asObject(state[PROJECT_MAPPING])[`local:${home}`]);
}

function localAssignments(state: Record<string, unknown>, roots: string[]): Map<string, string> {
  const projects = asObject(state["local-projects"]);
  const hosts = asStringRecord(state["thread-project-membership-host-ids"]);
  const assignments = new Map<string, string>();
  for (const [id, raw] of Object.entries(asObject(state["thread-project-assignments"]))) {
    const { projectKind, projectId } = asObject(raw);
    if (projectKind !== "local" || (hosts[id] && hosts[id] !== "local")) continue;
    if (typeof projectId === "string" && asStringArray(asObject(projects[projectId]).rootPaths)
      .some(root => isProjectRoot(root) && roots.includes(path.resolve(root)))) assignments.set(id, projectId);
  }
  return assignments;
}

async function syncProjectGlobalStateIfPossible(
  source: string, destination: string, projectPaths: string[], scope: SessionHistorySyncScope, ids: Set<string>,
  sourceState: Record<string, unknown>, targetState: Record<string, unknown>
): Promise<void> {
  const merged = mergeProjectGlobalState(sourceState, targetState, projectPaths, scope, ids);
  const settings = path.join(destination, GLOBAL_STATE_DB);
  if (scope !== "tasks") {
    const mappings = asObject(merged[PROJECT_MAPPING]);
    const local = projectMapping(targetState, destination);
    const imported = asObject(merged["local-projects"]);
    for (const [id, serverId] of Object.entries(projectMapping(sourceState, source))) {
      if (Object.hasOwn(imported, id)) local[id] ??= serverId;
    }
    if (Object.keys(local).length) {
      mappings[`local:${destination}`] = local;
      merged[PROJECT_MAPPING] = mappings;
    }
    if (await pathExists(path.join(source, GLOBAL_STATE_DB)) || await pathExists(settings)) {
      const values = PROJECT_KEYS.filter(key => merged[key] !== undefined)
        .map(key => `('global',${sqlString(key)},${sqlString(JSON.stringify(merged[key]))})`);
      if (values.length) {
        const fresh = !(await pathExists(settings));
        await runSqlite(settings, `BEGIN;
          CREATE TABLE IF NOT EXISTS settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
            PRIMARY KEY(scope,key)) WITHOUT ROWID;
          ${fresh ? "PRAGMA user_version=1;" : ""}
          INSERT INTO settings(scope,key,value) VALUES ${values.join(",")}
            ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value;
          COMMIT;`);
      }
    }
  }
  await fs.writeFile(path.join(destination, GLOBAL_STATE_FILE), `${JSON.stringify(merged)}\n`, { mode: 0o600 });
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  if (!(await pathExists(filePath))) {
    return {};
  }

  try {
    const parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function mergeProjectGlobalState(sourceState: Record<string, unknown>, destinationState: Record<string, unknown>, projectPaths: string[], syncScope: SessionHistorySyncScope, inheritedSessionIds: Set<string>): Record<string, unknown> {
  const merged = sanitizeCodexGlobalState(destinationState);
  const shouldSyncProjectShells = syncScope !== "tasks";
  if (shouldSyncProjectShells) {
    mergeStringArrayProjects(merged, sourceState, "electron-saved-workspace-roots", projectPaths);
    mergeProjectMetadata(merged, sourceState, projectPaths, inheritedSessionIds);
    mergeStringArrayProjects(merged, sourceState, "active-workspace-roots", projectPaths);
  }

  const sourceHints = asStringRecord(sourceState["thread-workspace-root-hints"]);
  const destinationHints = asStringRecord(merged["thread-workspace-root-hints"]);
  for (const sessionId of inheritedSessionIds) {
    const hint = sourceHints[sessionId];
    if (hint && isSafeGlobalWorkspaceRoot(hint)) {
      destinationHints[sessionId] = hint;
    }
  }
  if (Object.keys(destinationHints).length > 0) {
    merged["thread-workspace-root-hints"] = destinationHints;
  }

  const destinationPersisted = asObject(merged["electron-persisted-atom-state"]);
  if (shouldSyncProjectShells) {
    const sourcePersisted = asObject(sourceState["electron-persisted-atom-state"]);
    for (const projectPath of projectPaths) {
      const projectExpandedKey = `sidebar-project-expanded-v1-codex:${projectPath}`;
      if (projectExpandedKey in sourcePersisted) {
        destinationPersisted[projectExpandedKey] = sourcePersisted[projectExpandedKey];
      }
    }
    if ("flat-project-sidebar-preferences-v1" in sourcePersisted) {
      destinationPersisted["flat-project-sidebar-preferences-v1"] = sourcePersisted["flat-project-sidebar-preferences-v1"];
    }
  }
  if (Object.keys(destinationPersisted).length > 0) {
    merged["electron-persisted-atom-state"] = destinationPersisted;
  }

  return merged;
}

function sanitizeCodexGlobalState(state: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...state };
  sanitizeStringArrayState(sanitized, "electron-saved-workspace-roots");
  sanitizeStringArrayState(sanitized, "project-order");
  sanitizeStringArrayState(sanitized, "active-workspace-roots");
  sanitizeStringRecordState(sanitized, "thread-projectless-output-directories");
  sanitizeLocalProjectsState(sanitized);

  const hints = Object.fromEntries(
    Object.entries(asStringRecord(state["thread-workspace-root-hints"]))
      .filter((entry) => isSafeGlobalWorkspaceRoot(entry[1]))
  );
  if (Object.keys(hints).length > 0) {
    sanitized["thread-workspace-root-hints"] = hints;
  } else {
    delete sanitized["thread-workspace-root-hints"];
  }

  const persisted = sanitizePersistedAtomState(asObject(state["electron-persisted-atom-state"]));
  if (Object.keys(persisted).length > 0) {
    sanitized["electron-persisted-atom-state"] = persisted;
  } else {
    delete sanitized["electron-persisted-atom-state"];
  }

  return sanitized;
}

function sanitizeStringArrayState(state: Record<string, unknown>, key: string): void {
  if (!(key in state)) {
    return;
  }

  const values = asStringArray(state[key]).filter(isSafeGlobalWorkspaceRoot);
  if (values.length > 0) {
    state[key] = values;
  } else {
    delete state[key];
  }
}

function sanitizeStringRecordState(state: Record<string, unknown>, key: string): void {
  if (!(key in state)) {
    return;
  }

  const values = Object.fromEntries(
    Object.entries(asStringRecord(state[key]))
      .filter((entry) => isSafeGlobalWorkspaceRoot(entry[1]))
  );
  if (Object.keys(values).length > 0) {
    state[key] = values;
  } else {
    delete state[key];
  }
}

function sanitizeLocalProjectsState(state: Record<string, unknown>): void {
  if (!("local-projects" in state)) {
    return;
  }

  const projects = asObject(state["local-projects"]);
  const sanitizedProjects: Record<string, unknown> = {};
  for (const [projectId, project] of Object.entries(projects)) {
    const projectObject = asObject(project);
    if (Object.keys(projectObject).length === 0) {
      continue;
    }

    if ("rootPaths" in projectObject) {
      const rootPaths = asStringArray(projectObject.rootPaths).filter(isSafeGlobalWorkspaceRoot);
      if (rootPaths.length === 0) {
        continue;
      }
      projectObject.rootPaths = rootPaths;
    }
    sanitizedProjects[projectId] = projectObject;
  }

  if (Object.keys(sanitizedProjects).length > 0) {
    state["local-projects"] = sanitizedProjects;
  } else {
    delete state["local-projects"];
  }
}

function sanitizePersistedAtomState(state: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...state };

  for (const key of Object.keys(sanitized)) {
    if (key.startsWith("sidebar-project-expanded-v1-codex:")) {
      const projectPath = key.slice("sidebar-project-expanded-v1-codex:".length);
      if (!isSafeGlobalWorkspaceRoot(projectPath)) {
        delete sanitized[key];
      }
    }
  }

  return sanitized;
}

function mergeProjectMetadata(destination: Record<string, unknown>, source: Record<string, unknown>, projectPaths: string[], sessionIds: Set<string>): void {
  const projects = asObject(destination["local-projects"]);
  const imported = new Set<string>();
  for (const [id, value] of Object.entries(asObject(source["local-projects"]))) {
    const project = asObject(value);
    const rootPaths = asStringArray(project.rootPaths).filter(root => isProjectRoot(root) && projectPaths.includes(path.resolve(root)));
    if (rootPaths.length > 0) {
      projects[id] ??= { ...project, rootPaths };
      imported.add(id);
    }
  }
  if (imported.size > 0) {
    destination["local-projects"] = projects;
    const assignments = asObject(destination["thread-project-assignments"]);
    const hosts = asStringRecord(destination["thread-project-membership-host-ids"]);
    const sourceAssignments = asObject(source["thread-project-assignments"]);
    for (const [id, projectId] of localAssignments(source, projectPaths)) {
      if (sessionIds.has(id) && imported.has(projectId) && !Object.hasOwn(assignments, id)) {
        assignments[id] = sourceAssignments[id];
        hosts[id] = "local";
      }
    }
    if (Object.keys(hosts).length) destination["thread-project-membership-host-ids"] = hosts;
    if (Object.keys(assignments).length > 0) {
      destination["thread-project-assignments"] = assignments;
    }
  }

  const order = asStringArray(source["project-order"]).filter(entry =>
    imported.has(entry) || (isProjectRoot(entry) && projectPaths.includes(path.resolve(entry)))
  );
  const entries = order.length ? order : imported.size ? [...imported] : projectPaths;
  destination["project-order"] = [...new Set([...asStringArray(destination["project-order"]), ...entries])];
}

function mergeStringArrayProjects(destination: Record<string, unknown>, source: Record<string, unknown>, key: string, projectPaths: string[]): void {
  const safeProjectPaths = projectPaths.filter(isSafeGlobalWorkspaceRoot);
  if (safeProjectPaths.length === 0) {
    return;
  }

  const values = asStringArray(destination[key]);
  const sourceValues = asStringArray(source[key])
    .filter(isProjectRoot)
    .filter((value) => isProjectHistorySession(value, safeProjectPaths));
  for (const value of sourceValues.length > 0 ? sourceValues : safeProjectPaths) {
    if (!values.includes(value)) {
      values.push(value);
    }
  }
  destination[key] = values;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...value as Record<string, unknown> } : {};
}

function asStringRecord(value: unknown): Record<string, string> {
  const object = asObject(value);
  return Object.fromEntries(Object.entries(object).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function isSafeGlobalWorkspaceRoot(value: string): boolean {
  if (getRuntimePlatform() !== "win32") {
    return true;
  }

  const normalized = value.replace(/\\/g, "/").toLowerCase();
  return !normalized.startsWith("c:/mac/")
    && !normalized.startsWith("//mac/")
    && !normalized.startsWith("//?/unc/mac/");
}

function renderManagedConfig(profile: ManagedProfile): string {
  const body = [
    "# --- Codex Profile Manager managed settings ---",
    "# These settings are managed so this profile can override inherited defaults.",
    renderRootConfig(profile),
    renderProviderConfig(profile),
    "# --- End Codex Profile Manager managed settings ---"
  ].filter(Boolean).join("\n");
  return `\n${body}\n`;
}

function stripManagedConfig(config: string): string {
  const normalizedConfig = normalizeManagedConfigBoundaries(config);
  return normalizedConfig
    .replace(
      /\n?# --- Codex Profile Manager managed settings ---[\s\S]*?# --- End Codex Profile Manager managed settings ---\n?/g,
      "\n"
    )
    .trimEnd();
}

function normalizeManagedConfigBoundaries(config: string): string {
  return config
    .replace(/([^\n])(# --- Codex Profile Manager managed settings ---)/g, "$1\n$2")
    .replace(/(# --- End Codex Profile Manager managed settings ---)([^\n])/g, "$1\n$2");
}

function removeInheritedRootOverrides(config: string): string {
  const rootKeys = new Set(["model", "model_provider", "model_reasoning_effort"]);
  const lines = config.split("\n");
  let inRoot = true;

  return lines
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        inRoot = false;
      }
      if (!inRoot || trimmed.startsWith("#")) {
        return true;
      }
      const key = trimmed.match(/^([A-Za-z0-9_-]+)\s*=/)?.[1];
      return !key || !rootKeys.has(key);
    })
    .join("\n")
    .trimEnd();
}

function removeProviderOverride(config: string, providerId: string): string {
  const escapedProviderId = providerId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return config
    .replace(
      new RegExp(`\\n?\\[model_providers\\.${escapedProviderId}\\]\\n[\\s\\S]*?(?=\\n\\s*\\[[^\\]]+\\]|$)`, "g"),
      "\n"
    )
    .trimEnd();
}

function rewriteInheritedProfilePaths(config: string, profile: ManagedProfile): string {
  const defaultCodexHome = getDefaultCodexHome();
  const escapedDefaultCodexHome = escapeRegExp(defaultCodexHome);
  return normalizeProfileSpecificConfig(config
    .replace(new RegExp(`${escapedDefaultCodexHome}(?=$|/)`, "g"), profile.paths.codexHome)
    .replace(new RegExp(`${escapeRegExp(profile.paths.codexHome)}(?:-profiles/[^/]+/codex-home)+(?=$|/)`, "g"), profile.paths.codexHome), profile);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeProfileSpecificConfig(config: string, profile: ManagedProfile): string {
  const computerUseClientPath = path.join(profile.paths.codexHome, "computer-use", "Codex Computer Use.app", "Contents", "SharedSupport", "SkyComputerUseClient.app", "Contents", "MacOS", "SkyComputerUseClient");
  const computerUseServicePath = path.join(profile.paths.codexHome, "plugins", "cache", "openai-bundled", "computer-use", "1.0.1000387", "Codex Computer Use.app");
  return config
    .replace(/^notify = \[[^\n]*"turn-ended"\][ \t]*$/m, `notify = [${tomlString(computerUseClientPath)}, "turn-ended"]`)
    .replace(/^NODE_REPL_TRUSTED_CODE_PATHS = .+$/m, `NODE_REPL_TRUSTED_CODE_PATHS = ${tomlString(profile.paths.codexHome)}`)
    .replace(/^CODEX_HOME = .+$/m, `CODEX_HOME = ${tomlString(profile.paths.codexHome)}`)
    .replace(/^SKY_CUA_SERVICE_PATH = .+$/m, `SKY_CUA_SERVICE_PATH = ${tomlString(computerUseServicePath)}`);
}

function mergeManagedConfig(config: string, profile: ManagedProfile): string {
  const cleanedConfig = rewriteInheritedProfilePaths(removeProviderOverride(removeInheritedRootOverrides(stripManagedConfig(config)), profile.provider.id), profile);
  const firstTableIndex = cleanedConfig.search(/^\s*\[[^\]]+\]/m);
  const managedConfig = renderManagedConfig(profile).trim();

  if (firstTableIndex === -1) {
    const rootConfig = cleanedConfig.trimEnd();
    return rootConfig ? `${rootConfig}\n\n${managedConfig}\n` : `${managedConfig}\n`;
  }

  const rootConfig = cleanedConfig.slice(0, firstTableIndex).trimEnd();
  const tableConfig = cleanedConfig.slice(firstTableIndex).trimStart();
  return [
    rootConfig,
    managedConfig,
    tableConfig.trimEnd()
  ].filter(Boolean).join("\n\n") + "\n";
}

export async function backupCodexConfig(profile: ManagedProfile, reason: string): Promise<string | null> {
  const configPath = path.join(profile.paths.codexHome, "config.toml");
  if (!(await pathExists(configPath))) {
    return null;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(profile.paths.codexHome, "profile-manager-backups", timestamp);
  await ensureDir(backupDir);
  const backupPath = path.join(backupDir, "config.toml");
  await fs.copyFile(configPath, backupPath);
  await fs.writeFile(
    path.join(backupDir, "manifest.json"),
    `${JSON.stringify({ reason, source: configPath, createdAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 }
  );
  return backupPath;
}

export async function listConfigBackups(profile: ManagedProfile): Promise<ConfigBackupInfo[]> {
  const backupRoot = path.join(profile.paths.codexHome, "profile-manager-backups");
  if (!(await pathExists(backupRoot))) {
    return [];
  }

  const entries = await fs.readdir(backupRoot, { withFileTypes: true });
  const backups = await Promise.all(entries
    .filter((entry) => entry.isDirectory())
    .map(async (entry) => {
      const backupDir = path.join(backupRoot, entry.name);
      const manifestPath = path.join(backupDir, "manifest.json");
      const backupPath = path.join(backupDir, "config.toml");
      try {
        const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { createdAt?: string; reason?: string };
        return {
          profileId: profile.id,
          backupPath,
          createdAt: manifest.createdAt ?? entry.name,
          reason: manifest.reason ?? "config backup"
        };
      } catch {
        return {
          profileId: profile.id,
          backupPath,
          createdAt: entry.name,
          reason: "config backup"
        };
      }
    }));

  return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function writeCodexConfig(profile: ManagedProfile, options: { inheritDefaultConfig?: boolean; preserveExistingConfig?: boolean } = {}): Promise<string> {
  await ensureDir(profile.paths.codexHome);
  await backupCodexConfig(profile, "before profile manager config write");
  const configPath = path.join(profile.paths.codexHome, "config.toml");
  const defaultConfigPath = path.join(getDefaultCodexHome(), "config.toml");

  if (options.preserveExistingConfig && await pathExists(configPath)) {
    const existingConfig = await fs.readFile(configPath, "utf8");
    const mergedConfig = mergeManagedConfig(existingConfig, profile);
    await fs.writeFile(configPath, mergedConfig, { mode: 0o600 });
    await copyReferencedConfigArtifacts(mergedConfig, getDefaultCodexHome(), profile.paths.codexHome);
    return configPath;
  }

  if (options.inheritDefaultConfig && await pathExists(defaultConfigPath)) {
    const inheritedConfig = await fs.readFile(defaultConfigPath, "utf8");
    const mergedConfig = mergeManagedConfig(inheritedConfig, profile);
    await fs.writeFile(configPath, mergedConfig, { mode: 0o600 });
    await copyReferencedConfigArtifacts(mergedConfig, getDefaultCodexHome(), profile.paths.codexHome);
    return configPath;
  }

  const renderedConfig = renderConfig(profile);
  await fs.writeFile(configPath, renderedConfig, { mode: 0o600 });
  await copyReferencedConfigArtifacts(renderedConfig, getDefaultCodexHome(), profile.paths.codexHome);
  return configPath;
}

async function copyReferencedConfigArtifacts(config: string, sourceCodexHome: string, profileCodexHome: string): Promise<void> {
  for (const artifactPath of referencedConfigArtifactPaths(config)) {
    const sourcePath = path.isAbsolute(artifactPath)
      ? artifactPath
      : path.join(sourceCodexHome, artifactPath);
    const destinationPath = path.isAbsolute(artifactPath)
      ? artifactPath
      : path.join(profileCodexHome, artifactPath);

    if (sourcePath === destinationPath || !(await pathExists(sourcePath))) {
      continue;
    }

    await ensureDir(path.dirname(destinationPath));
    await copyIfExists(sourcePath, destinationPath);
  }
}

function referencedConfigArtifactPaths(config: string): string[] {
  const artifacts: string[] = [];
  let inRoot = true;
  for (const line of config.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inRoot = false;
    }
    if (!inRoot || trimmed.startsWith("#")) {
      continue;
    }
    const match = trimmed.match(/^model_catalog_json\s*=\s*"([^"]+)"\s*$/);
    if (match?.[1]) {
      artifacts.push(match[1]);
    }
  }
  return artifacts;
}

async function copyIfExists(sourcePath: string, destinationPath: string): Promise<void> {
  if (!(await pathExists(sourcePath)) || await pathExists(destinationPath)) {
    return;
  }

  await fs.cp(sourcePath, destinationPath, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: shouldCopyInheritedPath
  });
}

async function shouldCopyInheritedPath(sourcePath: string): Promise<boolean> {
  if (shouldSkipInheritedPath(sourcePath)) {
    return false;
  }

  if (getRuntimePlatform() !== "win32") {
    return true;
  }

  try {
    const stat = await fs.lstat(sourcePath);
    return !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function shouldSkipInheritedPath(sourcePath: string): boolean {
  const basename = path.basename(sourcePath);
  if (basename === ".DS_Store" || basename === "node_modules") {
    return true;
  }

  if (getRuntimePlatform() !== "win32") {
    return false;
  }

  const normalized = sourcePath.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/.codex/.tmp/")
    || normalized.endsWith("/.codex/.tmp")
    || normalized.includes("/.codex/plugins/cache/")
    || normalized.endsWith("/.codex/plugins/cache");
}

export async function restoreConfigBackup(profile: ManagedProfile, backupPath: string): Promise<RestoreConfigBackupResult> {
  const backupRoot = path.resolve(profile.paths.codexHome, "profile-manager-backups");
  const resolvedBackupPath = path.resolve(backupPath);
  if (!resolvedBackupPath.startsWith(`${backupRoot}${path.sep}`)) {
    throw new Error("Backup path is outside this profile's backup directory.");
  }
  if (path.basename(resolvedBackupPath) !== "config.toml") {
    throw new Error("Backup path must point to a config.toml backup.");
  }
  if (!(await pathExists(resolvedBackupPath))) {
    throw new Error("Backup config file does not exist.");
  }

  const configPath = path.join(profile.paths.codexHome, "config.toml");
  await backupCodexConfig(profile, "before restoring config backup");
  await fs.copyFile(resolvedBackupPath, configPath);

  return {
    profileId: profile.id,
    configPath,
    restoredFrom: resolvedBackupPath
  };
}
