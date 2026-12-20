// Where a hermetic stack keeps a private chat's traces (scripts/ci-worker-restart.mjs
// private-offline-purge, scripts/e2e/private-chat.mjs). A private chat's
// files on the device live under one read-only-sessions/<session id>
// directory; Done removes it, and no other file of the stack may hold the
// chat's words.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { check } from "./hermetic-stack.mjs";

function* walk(root) {
  if (!existsSync(root)) return;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    let entries = [];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        yield { path, directory: true, name: entry.name, parent: directory };
        pending.push(path);
      } else if (entry.isFile()) {
        yield { path, directory: false, name: entry.name, parent: directory };
      }
    }
  }
}

/** The session's private directories (read-only-sessions/<id>) under the stack's state. */
export function privateSessionDirectories(stack, sessionId) {
  const found = [];
  for (const entry of walk(stack.state)) {
    if (
      entry.directory &&
      entry.name === sessionId &&
      entry.parent.endsWith("read-only-sessions")
    )
      found.push(entry.path);
  }
  return found;
}

/**
 * Files of the stack (state, home, workspace, logs and the Server's database
 * with its WAL) whose bytes contain `needle`. `skip` excludes paths below the
 * given directories (the private directory while the chat still exists).
 */
export function filesContaining(stack, needle, skip = []) {
  const bytes = Buffer.from(needle);
  const roots = [
    stack.state,
    stack.home,
    stack.workspace,
    stack.logs,
    join(stack.database, ".."),
  ];
  const hits = new Set();
  for (const root of roots) {
    for (const entry of walk(root)) {
      if (entry.directory) continue;
      if (skip.some((prefix) => entry.path.startsWith(prefix))) continue;
      try {
        if (statSync(entry.path).size > 256 * 1024 * 1024) continue;
        if (readFileSync(entry.path).includes(bytes)) hits.add(entry.path);
      } catch {
        // A file removed while walking holds nothing.
      }
    }
  }
  return [...hits];
}

/** The database's table.column cells (live rows) that contain `needle`. */
export function databaseCellsContaining(stack, needle) {
  const database = new DatabaseSync(stack.database, { readOnly: true });
  try {
    const found = [];
    const tables = database
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all();
    for (const { name } of tables) {
      const columns = database
        .prepare(`SELECT name FROM pragma_table_info(?)`)
        .all(name);
      for (const column of columns) {
        const quoted = (value) => `"${value.replaceAll('"', '""')}"`;
        try {
          const row = database
            .prepare(
              `SELECT COUNT(*) AS n FROM ${quoted(name)} WHERE CAST(${quoted(column.name)} AS TEXT) LIKE ?`,
            )
            .get(`%${needle}%`);
          if (row.n > 0) found.push(`${name}.${column.name} (${row.n})`);
        } catch {
          // Virtual or unreadable tables hold no chat text.
        }
      }
    }
    return found;
  } finally {
    database.close();
  }
}

export function checkNoTraces(stack, needle, skip = []) {
  const hits = filesContaining(stack, needle, skip);
  const cells = hits.some((path) => path.startsWith(stack.database))
    ? databaseCellsContaining(stack, needle)
    : [];
  check(
    hits.length === 0,
    `the private chat's words remain in: ${hits.join(", ")}${
      cells.length
        ? `; live rows: ${cells.join(", ")}`
        : "; no live row (freed pages)"
    }`,
  );
}
