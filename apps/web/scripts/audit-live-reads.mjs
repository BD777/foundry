// Server data the web keeps current is read through live/ (useLive; see
// docs/live-data-design.md), which owns every repeated read: its timers,
// visibility pause, single flight and stream fallback. This audit fails when
// a file under features/ or components/
// - starts a timer that reaches an api/ read: a setInterval whose callback
//   reads, or a setTimeout loop (a callback that schedules its own function
//   again, or a sleep inside a loop) whose round reads; or
// - imports an api/ read that a live resource owns (live/resources/).
// Clocks (a timer that only sets the time) and one-shot delays are fine.
// `allowed` names today's offenders until they move into live/; the audit
// fails when a listed file no longer offends, so the list only shrinks.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const allowed = new Set([
  "components/external-connection-setup/connector-setup-section.tsx",
  "components/external-connection-setup/external-connection-setup-dialog.tsx",
  "components/workspace/workspace-move-dialog.tsx",
  "components/workspace/workspace-service-tunnels.tsx",
  "components/workspace/workspace-services.tsx",
  "features/chat/archive/use-chat-archive.ts",
  // A reader of many sessions' subagent lists with its own read policy
  // (activity, panel, stream epoch, ETag, back-off); one hook cannot subscribe
  // to a variable number of live entries yet.
  "features/chat/context/use-chat-subagents.ts",
  "features/chat/context/use-session-work.ts",
  // A bounded retry of the first read after an error (firstReadRetryMs), not
  // a poll: the layout is then kept current by chat_layout_changed.
  "features/chat/list/use-chat-layout.ts",
  "features/chat/list/use-workspace-chat-reads.ts",
  "features/chat/session/use-session-links.ts",
  "features/external-accounts/cloudflare-connector.tsx",
  "features/external-accounts/connectors-feature.tsx",
  "features/external-accounts/device-held-connector.tsx",
  "features/external-accounts/sign-in.tsx",
  "features/external-accounts/use-connector-package.ts",
  "features/external-accounts/workspace-device-connectors.tsx",
  "features/issue-detail/use-issue-environment.ts",
  "features/pending/unread-workspace-chats.tsx",
  "features/pending/use-pending-items.ts",
  "features/personal-agent/use-assistant-conversation.ts",
  "features/skill-library/skill-library-feature.tsx",
  "features/workspaces/workspace-upkeep.tsx",
]);

/**
 * Calls a clock's round may make: state setters, timers, builtins. Any other
 * call the file cannot see into counts as a possible read.
 */
const clockCalls =
  /^(?:set[A-Z]\w*|clear(?:Timeout|Interval)|setTimeout|setInterval|resolve|settle|t|Date|Math|Number|String|Boolean|Promise|requestAnimationFrame)$/;

const parse = (path, source) =>
  ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);

function* descendants(node) {
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    yield current;
    current.forEachChild((child) => {
      stack.push(child);
    });
  }
}

const isFunctionLike = (node) =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node);

/** `name` of `name(...)`, `window.name(...)`, `globalThis.name(...)`. */
function calleeName(call) {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    ["window", "globalThis", "self"].includes(callee.expression.text)
  )
    return callee.name.text;
  return undefined;
}

/**
 * The names of api/ functions that read (GET): their body makes a GET or a
 * shared read, or calls another such function of api/.
 */
export function apiReads(files) {
  const bodies = new Map();
  for (const { source } of files) {
    const file = parse("api.ts", source);
    for (const node of descendants(file)) {
      const exported = node.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      );
      if (!exported) continue;
      if (ts.isFunctionDeclaration(node) && node.name && node.body)
        bodies.set(node.name.text, node.body.getText(file));
      if (ts.isVariableStatement(node))
        for (const declaration of node.declarationList.declarations)
          if (ts.isIdentifier(declaration.name) && declaration.initializer)
            bodies.set(
              declaration.name.text,
              declaration.initializer.getText(file),
            );
    }
  }
  const reads = new Set(
    [...bodies]
      .filter(
        ([, body]) =>
          /\brequest(?:<[^>]*>)?\(\s*"GET"|\bsharedGet(?:JSON)?\(/.test(body) ||
          (/\bapiFetch\(/.test(body) &&
            !/method:|"(?:POST|PUT|PATCH|DELETE)"/.test(body)),
      )
      .map(([name]) => name),
  );
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, body] of bodies)
      if (
        !reads.has(name) &&
        [...reads].some((read) => new RegExp(`\\b${read}\\(`).test(body))
      ) {
        reads.add(name);
        grew = true;
      }
  }
  return reads;
}

/** Local name → imported name, for imports from src/api.ts or src/api/. */
function apiImports(file, path) {
  const names = new Map();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith(".")) continue;
    const target = relative("", resolve(dirname(path), specifier));
    if (!/^api(?:\.ts)?$|^api\//.test(target)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        if (!element.isTypeOnly)
          names.set(
            element.name.text,
            (element.propertyName ?? element.name).text,
          );
  }
  return names;
}

/**
 * The name a function is declared under: `function f() {}`,
 * `const f = () => {}`, `const f = useCallback(() => {}, [])` or
 * `ref.current = () => {}`.
 */
function declaredName(fn, file) {
  if (ts.isFunctionDeclaration(fn)) return fn.name?.text;
  let holder = fn.parent;
  // useCallback(() => …) and similar wrappers.
  if (ts.isCallExpression(holder) && holder.arguments[0] === fn)
    holder = holder.parent;
  if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name))
    return holder.name.text;
  if (
    ts.isBinaryExpression(holder) &&
    holder.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    holder.left !== fn
  )
    return holder.left.getText(file);
  return undefined;
}

/** The root names of an effect's dependencies: `view?.devices` → view. */
function dependencyRoots(effect) {
  const list = effect.arguments[1];
  if (!list || !ts.isArrayLiteralExpression(list)) return [];
  return list.elements.flatMap((element) => {
    let root = element;
    while (
      ts.isPropertyAccessExpression(root) ||
      ts.isElementAccessExpression(root) ||
      ts.isCallExpression(root) ||
      ts.isNonNullExpression(root)
    )
      root = root.expression;
    return ts.isIdentifier(root) ? [root.text] : [];
  });
}

/** Timer and api-read failures of one file (`path` relative to src/). */
export function fileFailures(path, source, reads, owned) {
  const file = parse(path, source);
  const imports = apiImports(file, path);
  const failures = [];
  const lineOf = (node) =>
    file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

  for (const name of imports.values())
    if (owned.has(name))
      failures.push(
        `${path}: imports ${name}, which live resource "${owned.get(name)}" reads; use useLive`,
      );

  const localReads = new Set(
    [...imports].filter(([, name]) => reads.has(name)).map(([local]) => local),
  );
  if (localReads.size === 0) return failures;

  /** Local functions by the name they are called with. */
  const functions = new Map();
  for (const node of descendants(file)) {
    if (!isFunctionLike(node) || !node.body) continue;
    const name = declaredName(node, file);
    if (name) functions.set(name, [...(functions.get(name) ?? []), node]);
  }

  const imported = new Set();
  for (const statement of file.statements)
    if (ts.isImportDeclaration(statement))
      for (const node of descendants(statement))
        if (ts.isImportSpecifier(node) || ts.isImportClause(node))
          if (node.name) imported.add(node.name.text);

  /**
   * What a node reaches through local functions: the names it refers to,
   * the state setters it calls, whether it calls an api/ read, and whether
   * it calls a function this file cannot see into (a prop or a hook's
   * answer: it may read).
   */
  function reach(node, seen = new Set()) {
    const found = {
      reads: false,
      opaque: false,
      names: new Set(),
      setters: new Set(),
    };
    const enter = (name) => {
      if (!functions.has(name) || seen.has(name)) return;
      seen.add(name);
      found.names.add(name);
      for (const fn of functions.get(name)) {
        const inner = reach(fn.body, seen);
        found.reads ||= inner.reads;
        found.opaque ||= inner.opaque;
        inner.names.forEach((name) => found.names.add(name));
        inner.setters.forEach((name) => found.setters.add(name));
      }
    };
    for (const child of descendants(node)) {
      // `ref.current(…)` of a function this file assigns there.
      if (
        ts.isCallExpression(child) &&
        ts.isPropertyAccessExpression(child.expression)
      )
        enter(child.expression.getText(file));
      if (!ts.isIdentifier(child)) continue;
      if (
        ts.isPropertyAccessExpression(child.parent) &&
        child.parent.name === child
      )
        continue;
      const name = child.text;
      const called =
        ts.isCallExpression(child.parent) && child.parent.expression === child;
      if (localReads.has(name) && ts.isCallExpression(child.parent))
        found.reads = true;
      if (called && /^set[A-Z]/.test(name)) found.setters.add(name);
      if (
        called &&
        !functions.has(name) &&
        !imported.has(name) &&
        !clockCalls.test(name)
      )
        found.opaque = true;
      // A declaration's own name is not a reference.
      if (
        (ts.isFunctionDeclaration(child.parent) ||
          ts.isVariableDeclaration(child.parent)) &&
        child.parent.name === child
      )
        continue;
      enter(name);
    }
    return found;
  }

  /** The named functions a node sits in, innermost first. */
  function enclosingFunctions(node) {
    const named = [];
    for (let at = node.parent; at; at = at.parent) {
      if (!isFunctionLike(at)) continue;
      const name = declaredName(at, file);
      if (name) named.push({ name, fn: at });
    }
    return named;
  }

  /** The loop a sleep (a setTimeout inside a promise) waits in. */
  function enclosingLoop(node) {
    for (let at = node.parent; at; at = at.parent) {
      if (ts.isIterationStatement(at, false)) return at;
      if (
        isFunctionLike(at) &&
        !(
          ts.isNewExpression(at.parent) &&
          at.parent.expression.getText(file) === "Promise"
        )
      )
        return undefined;
    }
    return undefined;
  }

  /** The useEffect call whose effect a node sits in. */
  function enclosingEffect(node) {
    for (let at = node.parent; at; at = at.parent)
      if (
        isFunctionLike(at) &&
        ts.isCallExpression(at.parent) &&
        at.parent.arguments[0] === at &&
        /^use(?:Layout)?Effect$/.test(calleeName(at.parent) ?? "")
      )
        return at.parent;
    return undefined;
  }

  for (const node of descendants(file)) {
    if (!ts.isCallExpression(node) || node.arguments.length === 0) continue;
    const timer = calleeName(node);
    if (timer !== "setInterval" && timer !== "setTimeout") continue;
    const callback = node.arguments[0];
    const reached = reach(callback);
    if (timer === "setInterval") {
      if (reached.reads || reached.opaque)
        failures.push(
          `${path}:${lineOf(node)}: a setInterval repeats an api/ read; declare a live resource (live/resources) and useLive it`,
        );
      continue;
    }
    // setTimeout(f) and setTimeout(f, 0) defer, they do not wait.
    const delay = node.arguments[1];
    if (!delay || (ts.isNumericLiteral(delay) && Number(delay.text) === 0))
      continue;
    // A loop: the callback schedules its own function again, a sleep inside
    // a loop, or an effect that sets state it depends on, so runs again.
    const own = enclosingFunctions(node).find(
      ({ name }) =>
        reached.names.has(name) ||
        (ts.isIdentifier(callback) && callback.text === name),
    );
    const sleep = enclosingLoop(node);
    const effect = enclosingEffect(node);
    const rerun =
      effect &&
      dependencyRoots(effect).some((root) =>
        reached.setters.has(`set${root[0].toUpperCase()}${root.slice(1)}`),
      );
    const round = own ? reach(own.fn.body) : sleep ? reach(sleep) : undefined;
    // An effect's rerun counts only for a read it makes itself: a callback
    // that saves and clears what it depends on is not a poll.
    if (round?.reads || round?.opaque || (rerun && reached.reads))
      failures.push(
        `${path}:${lineOf(node)}: a setTimeout loop repeats an api/ read; declare a live resource (live/resources) and useLive it`,
      );
  }
  return failures;
}

/** Imported api/ names each live resource reads with. */
export function ownedReads(resourceFiles, reads) {
  const owned = new Map();
  for (const { path, source } of resourceFiles) {
    const file = parse(path, source);
    const resource = /([^/]+)\.ts$/.exec(path)?.[1] ?? path;
    for (const name of apiImports(file, path).values())
      if (reads.has(name)) owned.set(name, resource);
  }
  return owned;
}

/** Every failure, given the files of src/ (paths relative to src/). */
export function liveReadFailures(files) {
  // http.ts is the transport every function uses, not a read of its own.
  const reads = apiReads(
    files.filter(
      ({ path }) => path.startsWith("api/") && path !== "api/http.ts",
    ),
  );
  const owned = ownedReads(
    files.filter(({ path }) => path.startsWith("live/resources/")),
    reads,
  );
  const failures = [];
  const offenders = new Set();
  for (const { path, source } of files) {
    if (!/^(?:features|components)\//.test(path)) continue;
    const found = fileFailures(path, source, reads, owned);
    if (found.length === 0) continue;
    offenders.add(path);
    if (!allowed.has(path)) failures.push(...found);
  }
  for (const path of allowed)
    if (!offenders.has(path))
      failures.push(
        `${path}: listed in allowed but repeats no api/ read any more; remove the entry`,
      );
  return failures;
}

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory()
      ? walk(path)
      : /\.tsx?$/.test(path)
        ? [path]
        : [];
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const src = resolve("src");
  const failures = liveReadFailures(
    walk(src).map((file) => ({
      path: relative(src, file),
      source: readFileSync(file, "utf8"),
    })),
  );
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  } else
    console.log(
      `Live-reads audit passed (${allowed.size} files allowed until they move to live/).`,
    );
}
