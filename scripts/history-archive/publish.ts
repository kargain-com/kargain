/**
 * Publish step of `history-archive:build --publish` (ADR 0023 §g). Runs on
 * the maintainer's machine with the existing `gh` login:
 *
 * 1. create the release when it is absent and upload every asset;
 * 2. download each asset again from its public URL and compare digests;
 * 3. only then write the manifest on a branch from `origin/master` in a
 *    temporary worktree and open the manifest pull request.
 *
 * Every step can be repeated: the tag is derived from the asset digests,
 * uploads replace identical bytes, and assets no manifest names are harmless.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HistoryArchiveManifest } from "../../lib/history-archive/manifest.ts";
import {
  HISTORY_ARCHIVE_MANIFEST_PATH,
  renderManifestModule,
} from "./manifest-render.ts";
import { fetchPublicAsset, historyArchiveAssetUrl } from "./served-set.ts";
import { sha256Hex } from "./segment-format.ts";

function run(cmd: string, args: readonly string[], opts?: { cwd?: string; input?: string }): string {
  return execFileSync(cmd, [...args], {
    encoding: "utf8",
    cwd: opts?.cwd,
    input: opts?.input,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

function succeeds(cmd: string, args: readonly string[]): boolean {
  try {
    execFileSync(cmd, [...args], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export async function publishHistoryArchive(opts: {
  tag: string;
  assets: readonly { name: string; bytes: Buffer }[];
  manifest: HistoryArchiveManifest;
  summary: unknown;
}): Promise<void> {
  const { tag, assets, manifest } = opts;
  const committed = readFileSync(HISTORY_ARCHIVE_MANIFEST_PATH, "utf8");
  run("git", ["fetch", "origin", "master"]);
  const upstream = run("git", ["show", `origin/master:${HISTORY_ARCHIVE_MANIFEST_PATH}`]);
  if (upstream !== committed) {
    throw new Error(`${HISTORY_ARCHIVE_MANIFEST_PATH} differs from origin/master; update the checkout first`);
  }

  const staging = mkdtempSync(join(tmpdir(), "kargain-history-archive-"));
  try {
    const files = assets.map((a) => {
      const path = join(staging, a.name);
      writeFileSync(path, a.bytes);
      return path;
    });
    if (!succeeds("gh", ["release", "view", tag])) {
      run("gh", [
        "release",
        "create",
        tag,
        "--title",
        tag,
        "--notes",
        "Kargain history archive assets (ADR 0023). The manifest in git names the assets in use.",
        "--latest=false",
      ]);
    }
    run("gh", ["release", "upload", tag, ...files, "--clobber"]);

    for (const asset of assets) {
      const url = historyArchiveAssetUrl({ tag, name: asset.name });
      const digest = sha256Hex(await fetchPublicAsset(url));
      if (digest !== sha256Hex(asset.bytes)) {
        throw new Error(`public asset ${url} has sha256 ${digest}, built ${sha256Hex(asset.bytes)}`);
      }
      process.stderr.write(`verified ${url}\n`);
    }

    const branch = `history-archive/${tag}`;
    if (succeeds("gh", ["pr", "view", branch])) {
      const state = run("gh", ["pr", "view", branch, "--json", "state", "-q", ".state"]).trim();
      if (state !== "OPEN") {
        throw new Error(`pull request for ${branch} is ${state}, not open`);
      }
      process.stdout.write(`${run("gh", ["pr", "view", branch, "--json", "url", "-q", ".url"])}`);
      return;
    }
    const worktree = join(staging, "worktree");
    run("git", ["worktree", "add", "-B", branch, worktree, "origin/master"]);
    try {
      writeFileSync(
        join(worktree, HISTORY_ARCHIVE_MANIFEST_PATH),
        renderManifestModule(committed, manifest),
      );
      run("git", ["add", HISTORY_ARCHIVE_MANIFEST_PATH], { cwd: worktree });
      run("git", ["commit", "-m", `History archive publication ${tag}`], { cwd: worktree });
      run("git", ["push", "--force-with-lease", "-u", "origin", branch], { cwd: worktree });
      const body = [
        `History archive publication \`${tag}\` (ADR 0023 §g).`,
        "",
        "Every asset was downloaded again from its public URL and its SHA-256 matched before this pull request was opened.",
        "",
        "```json",
        JSON.stringify(opts.summary, null, 2),
        "```",
      ].join("\n");
      process.stdout.write(
        run(
          "gh",
          ["pr", "create", "--base", "master", "--head", branch, "--title", `History archive publication ${tag}`, "--body-file", "-"],
          { cwd: worktree, input: body },
        ),
      );
    } finally {
      run("git", ["worktree", "remove", "--force", worktree]);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
