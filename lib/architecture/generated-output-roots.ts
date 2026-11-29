/**
 * Sole owner of generated-output roots under the repository.
 * Each root is matched by `.gitignore` and never lies under `docs/`.
 * `LOCAL_OUTPUT_DIRECTORIES` (script-write subset) is derived from this list —
 * never a second independent declaration.
 */

export type GeneratedOutputRoot = {
  /** Repository-relative root ending in `/` (or a glob that names generated files). */
  root: string;
  /** Command or script that produces the output. */
  producingCommand: string;
  /**
   * When true, scripts write this directory under the repo root
   * (AGENTS.md local-Docker rule / ignoreSyncDefects).
   */
  scriptWrite?: boolean;
};

/**
 * Floor measured on the tree for issue #23; extend by reading when a new
 * generated root appears in TypeScript string literals.
 */
export const GENERATED_OUTPUT_ROOTS: readonly GeneratedOutputRoot[] = [
  { root: "node_modules/", producingCommand: "pnpm install" },
  {
    root: "svm/lab/node_modules/",
    producingCommand: "pnpm install:svm-lab",
  },
  { root: "artifacts/", producingCommand: "pnpm compile" },
  { root: "cache/", producingCommand: "pnpm compile" },
  { root: ".next/", producingCommand: "pnpm build" },
  {
    root: "deployments/",
    producingCommand: "pnpm deploy:local / nuclear deploy scripts",
  },
  {
    root: "svm/target/",
    producingCommand: "cargo build (svm workspace)",
  },
  {
    root: ".ponder/",
    producingCommand: "ponder local PGlite (scripts/lib/ponder-env.ts)",
    scriptWrite: true,
  },
  {
    root: ".ponder-deploy/",
    producingCommand: "scripts/ponder-deploy.sh",
    scriptWrite: true,
  },
  {
    root: ".vincent-commons/",
    producingCommand: "pnpm vincent:derive / vincent:assemble",
    scriptWrite: true,
  },
];

/** Script-write subset — sole derived owner for local-docker ignore sync. */
export const LOCAL_OUTPUT_DIRECTORIES: readonly string[] =
  GENERATED_OUTPUT_ROOTS.filter((r) => r.scriptWrite === true).map(
    (r) => r.root,
  );

export function generatedOutputRootDefects(args: {
  roots?: readonly GeneratedOutputRoot[];
  gitignoreEntries: readonly string[];
  documentsRoot?: string;
}): string[] {
  const roots = args.roots ?? GENERATED_OUTPUT_ROOTS;
  const docsRoot = args.documentsRoot ?? "docs/";
  const defects: string[] = [];
  for (const { root } of roots) {
    if (root === docsRoot || root.startsWith(docsRoot)) {
      defects.push(`generated-output root ${root} lies under ${docsRoot}`);
      continue;
    }
    if (!gitignoreMatchesRoot(args.gitignoreEntries, root)) {
      defects.push(`generated-output root ${root} not matched by .gitignore`);
    }
  }
  return defects.sort();
}

/** Whether a declared root is covered by at least one .gitignore entry. */
export function gitignoreMatchesRoot(
  entries: readonly string[],
  root: string,
): boolean {
  const normalized = root.replace(/^\.\//, "");
  for (const raw of entries) {
    const entry = raw.replace(/^\//, "");
    if (entry === normalized) return true;
    if (entry === normalized.replace(/\/$/, "")) return true;
    // svm/**/target/ covers svm/target/
    if (entry.includes("**")) {
      const re = globToRegExp(entry);
      if (re.test(normalized) || re.test(normalized.replace(/\/$/, ""))) {
        return true;
      }
    }
    // deployments/*.json covers deployments/
    if (entry.startsWith(normalized) || normalized.startsWith(entry.replace(/\*.*$/, ""))) {
      if (entry.startsWith("deployments/") && normalized === "deployments/") {
        return true;
      }
    }
  }
  return false;
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      out += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
      continue;
    }
    if (c === "*") {
      out += "[^/]*";
      continue;
    }
    if ("+.?^${}()|[]\\".includes(c)) out += `\\${c}`;
    else out += c;
  }
  out += "$";
  return new RegExp(out);
}

/** Whether a path string falls under a declared generated-output root. */
export function pathUnderGeneratedRoot(
  pathLiteral: string,
  roots: readonly GeneratedOutputRoot[] = GENERATED_OUTPUT_ROOTS,
): boolean {
  const n = pathLiteral.replace(/^\.\//, "").replace(/\\/g, "/");
  for (const { root } of roots) {
    const r = root.replace(/\/$/, "");
    if (n === r || n === root || n.startsWith(`${r}/`) || n.startsWith(root)) {
      return true;
    }
  }
  return false;
}
