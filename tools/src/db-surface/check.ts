import path from "node:path";
import ts from "typescript";

// Decision note N71: no raw SQL or connection primitive may be reachable from an app through the public
// entry of @saas/db. Lint cannot see this: it reads the syntax of one file, and the leak is in what a
// function RETURNS. This check loads the entry with the TypeScript compiler, lists every export
// (`export *` included) and flags one when:
//   - its name looks like a way to run SQL or reach a connection (`sql`, `rawQuery`, `getPool`, ...);
//   - it IS a symbol declared in `pg`, `@types/pg` or `drizzle-orm` (`export { sql }`, `export { Pool }`);
//   - its type, or the return type of any call or construct signature, or a property type (a few levels
//     deep, through unions and type arguments such as Promise<T>), is declared in one of those packages;
//   - its type has a member that runs SQL text or hands out the connection: `query`, `execute`,
//     `executeSql`, `connect`, `getDb`, `$client`, `release`. This is how a PgBoss is found: it is
//     declared in pg-boss, but `getDb().executeSql()` runs raw SQL.
//
// What it does NOT see: a parameter type (an app that must pass in a Drizzle transaction is not a leak of
// one), a function that returns something harmless today and a connection tomorrow (the types are checked
// as they are), a leak through a `any`-typed export, and anything past the depth limit. The frozen
// allowlist of export names (`compareWithAllowlist`, data foundation sub-step 5) is the second layer for those.

/** Packages whose declarations must not appear in what the public entry returns or exports. */
const BANNED_DECLARATIONS = /[\\/]node_modules[\\/](?:pg|@types[\\/]pg|drizzle-orm)[\\/]/;
/** Member names that run SQL text or expose the connection. */
const BANNED_MEMBERS = new Set([
  "query",
  "execute",
  "executeSql",
  "connect",
  "getDb",
  "$client",
  "release",
]);
const BANNED_NAME =
  /^(?:sql|raw|pool|client|connection|connect|execute|query)|(?:Sql|Raw|Pool|Client|Connection|Execute|Query)$/;
const MAX_DEPTH = 4;
const MAX_TYPES = 3000;

export interface SurfaceViolation {
  /** The name the entry exports it under. */
  exportName: string;
  /** Why: the rule that fired and what it found. */
  detail: string;
}

export interface SurfaceOptions {
  /**
   * Absolute paths of the entry modules. They share one compiler program, which is the expensive part
   * (the whole of drizzle-orm's and pg's types is read): a test with many negative controls must not
   * build one program each, or it starves the database tests that run beside it.
   */
  entries: string[];
  /** Absolute path of the tsconfig whose compiler options (module resolution, strictness) apply. */
  tsconfig: string;
  /** Extra modules that exist only in memory, by absolute path. Used for the negative controls. */
  virtualFiles?: Record<string, string>;
}

function compilerOptions(tsconfig: string): ts.CompilerOptions {
  const read = ts.readConfigFile(tsconfig, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(tsconfig));
  // A composite project would complain that the entry is not in its file list; nothing is emitted.
  return {
    ...parsed.options,
    composite: false,
    declaration: false,
    noEmit: true,
    incremental: false,
  };
}

function createProgram({ entries, tsconfig, virtualFiles = {} }: SurfaceOptions): ts.Program {
  const options = compilerOptions(tsconfig);
  const host = ts.createCompilerHost(options, true);
  const virtual = new Map(
    Object.entries(virtualFiles).map(([file, text]) => [path.normalize(file), text]),
  );
  const real = {
    fileExists: host.fileExists.bind(host),
    readFile: host.readFile.bind(host),
    getSourceFile: host.getSourceFile.bind(host),
  };
  // Module resolution probes a folder only if it exists, so the folders of in-memory files must exist too.
  const virtualDirectories = new Set([...virtual.keys()].map((file) => path.dirname(file)));
  const realDirectoryExists = host.directoryExists?.bind(host);
  host.directoryExists = (directory) =>
    virtualDirectories.has(path.normalize(directory)) ||
    (realDirectoryExists?.(directory) ?? false);
  host.fileExists = (file) => virtual.has(path.normalize(file)) || real.fileExists(file);
  host.readFile = (file) => virtual.get(path.normalize(file)) ?? real.readFile(file);
  host.getSourceFile = (file, languageVersion, onError, shouldCreate) => {
    const text = virtual.get(path.normalize(file));
    return text === undefined
      ? real.getSourceFile(file, languageVersion, onError, shouldCreate)
      : ts.createSourceFile(file, text, languageVersion, true);
  };
  return ts.createProgram({ rootNames: entries, options, host });
}

function bannedDeclaration(symbol: ts.Symbol | undefined): string | undefined {
  for (const declaration of symbol?.declarations ?? []) {
    const file = declaration.getSourceFile().fileName;
    const match = BANNED_DECLARATIONS.exec(file);
    if (match) return match[0].replace(/[\\/]node_modules[\\/]|[\\/]$/g, "");
  }
  return undefined;
}

/** Walks one type and returns why it leaks, or undefined. */
function leakIn(checker: ts.TypeChecker, root: ts.Type): string | undefined {
  const seen = new Set<ts.Type>();

  function walk(type: ts.Type, depth: number, via: string): string | undefined {
    if (seen.has(type) || seen.size > MAX_TYPES || depth > MAX_DEPTH) return undefined;
    seen.add(type);

    const declaredIn = bannedDeclaration(type.getSymbol()) ?? bannedDeclaration(type.aliasSymbol);
    if (declaredIn) return `${via} is a type declared in ${declaredIn}`;

    if (type.isUnionOrIntersection()) {
      for (const member of type.types) {
        const found = walk(member, depth, via);
        if (found) return found;
      }
      return undefined;
    }

    if (!(type.flags & ts.TypeFlags.Object)) return undefined;

    // Type arguments: Promise<Pool>, Array<Client>, Map<string, PoolClient>.
    if ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) {
      for (const argument of checker.getTypeArguments(type as ts.TypeReference)) {
        const found = walk(argument, depth + 1, `${via}, a type argument`);
        if (found) return found;
      }
    }

    for (const property of checker.getPropertiesOfType(type)) {
      if (BANNED_MEMBERS.has(property.getName())) {
        return `${via} has the member "${property.getName()}", which runs SQL or exposes the connection`;
      }
    }

    const signatures = [...type.getCallSignatures(), ...type.getConstructSignatures()];
    for (const signature of signatures) {
      const found = walk(signature.getReturnType(), depth + 1, `${via}, a returned value`);
      if (found) return found;
    }

    if (depth < MAX_DEPTH) {
      for (const property of checker.getPropertiesOfType(type)) {
        const found = walk(
          checker.getTypeOfSymbol(property),
          depth + 1,
          `${via}, property "${property.getName()}"`,
        );
        if (found) return found;
      }
    }
    return undefined;
  }

  return walk(root, 0, "its type");
}

/** The violations of one entry module, in export-name order. */
function violationsOf(
  program: ts.Program,
  checker: ts.TypeChecker,
  entry: string,
): SurfaceViolation[] {
  const source = program.getSourceFile(entry);
  if (!source) throw new Error(`entry not found: ${entry}`);
  const module = checker.getSymbolAtLocation(source);
  if (!module) throw new Error(`${entry} is not a module`);

  const violations: SurfaceViolation[] = [];
  for (const exported of checker.getExportsOfModule(module)) {
    const exportName = exported.getName();
    const target =
      exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;

    const found =
      (BANNED_NAME.test(exportName)
        ? `the name "${exportName}" looks like raw SQL or a connection`
        : undefined) ??
      (bannedDeclaration(target) ? `it is declared in ${bannedDeclaration(target)}` : undefined) ??
      leakIn(
        checker,
        target.flags & ts.SymbolFlags.Value
          ? checker.getTypeOfSymbol(target)
          : checker.getDeclaredTypeOfSymbol(target),
      );
    if (found) violations.push({ exportName, detail: found });
  }
  return violations.sort((a, b) => a.exportName.localeCompare(b.exportName));
}

/** The names an entry module exports (types included), sorted by code point. */
function exportNamesOf(program: ts.Program, checker: ts.TypeChecker, entry: string): string[] {
  const source = program.getSourceFile(entry);
  const module = source && checker.getSymbolAtLocation(source);
  if (!module) throw new Error(`entry not found: ${entry}`);
  return checker
    .getExportsOfModule(module)
    .map((exported) => exported.getName())
    .sort();
}

export interface SurfaceAnalysis {
  /** Every violation of the public surface of each entry, keyed by the entry's path. */
  violations: Map<string, SurfaceViolation[]>;
  /** The export names of each entry, sorted: what the frozen allowlist is compared with. */
  exportNames: Map<string, string[]>;
}

/** Both answers from ONE compiler program, which is the expensive part. */
export function analysePublicSurfaces(options: SurfaceOptions): SurfaceAnalysis {
  const program = createProgram(options);
  const checker = program.getTypeChecker();
  return {
    violations: new Map(
      options.entries.map((entry) => [entry, violationsOf(program, checker, entry)]),
    ),
    exportNames: new Map(
      options.entries.map((entry) => [entry, exportNamesOf(program, checker, entry)]),
    ),
  };
}

/** Every violation of the public surface of each entry, keyed by the entry's path. */
export function checkPublicSurfaces(options: SurfaceOptions): Map<string, SurfaceViolation[]> {
  return analysePublicSurfaces(options).violations;
}

/**
 * The frozen allowlist of export names (data foundation sub-step 5, note N73): the second layer behind the type
 * check above, which cannot see a parameter type, `any`, or a leak deeper than four levels. `added` are exports
 * nobody listed, `removed` are listed names that are gone. Both must be empty: the list is edited, in review, in
 * the same change that adds or removes an export.
 */
export function compareWithAllowlist(names: string[], allowed: string[]) {
  const have = new Set(names);
  const want = new Set(allowed);
  return {
    added: names.filter((name) => !want.has(name)).sort(),
    removed: allowed.filter((name) => !have.has(name)).sort(),
  };
}

export interface KnownGap {
  exportName: string;
  /** Text the violation's detail must contain, so a gap cannot be swapped for a different leak. */
  detailIncludes: string;
}

/**
 * Compares the violations with the list of known gaps (exceptions-register row #18). `unexpected` are
 * violations nobody registered; `closed` are registered gaps that no longer exist or changed their
 * reason. Both must be empty: a closed gap has to be removed from the list in the same change.
 */
export function compareWithKnownGaps(violations: SurfaceViolation[], gaps: KnownGap[]) {
  const unexpected = violations.filter(
    (v) => !gaps.some((g) => g.exportName === v.exportName && v.detail.includes(g.detailIncludes)),
  );
  const closed = gaps.filter(
    (g) =>
      !violations.some((v) => v.exportName === g.exportName && v.detail.includes(g.detailIncludes)),
  );
  return { unexpected, closed };
}
