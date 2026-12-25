import { spawnSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access, chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { toolsDirectory } from "../modules/offer.js";
import type { PlatformOs } from "../platform/index.js";

/** The image's yt-dlp (official zipapp, spec 020 D2); a distribution package cannot update itself. */
const BUNDLED_YTDLP = "/usr/local/bin/yt-dlp";

/**
 * `densemble tools update-yt-dlp` (spec 020, D2): keeps a self-updating yt-dlp in `<runtimeDataPath>/tools/yt-dlp`,
 * outside the read-only image, so it survives restarts and new images. The first run copies the configured or
 * bundled yt-dlp there; every run then lets yt-dlp update itself (`-U` checks the release's SHA2-256SUMS) and
 * prints the version. Works while the service runs (no instance lock). Returns the exit code.
 */
export async function updateYtDlp(options: {
  runtimeDataPath: string; os: PlatformOs; configured?: string | undefined;
  write: (text: string) => void; run?: typeof spawnSync;
}): Promise<number> {
  const { write } = options;
  const run = options.run ?? spawnSync;
  if (options.os === "darwin") {
    write("On macOS yt-dlp comes from Homebrew: brew upgrade yt-dlp\n");
    return 1;
  }
  const directory = toolsDirectory(options.runtimeDataPath);
  const target = join(directory, "yt-dlp");
  await mkdir(directory, { recursive: true, mode: 0o755 });
  if (!existsSync(target)) {
    const source = [options.configured, BUNDLED_YTDLP].find((path) => path !== undefined && path !== target && existsSync(path));
    if (!source) {
      write(`No yt-dlp to start from: set modules.reels.settings.ytDlpPath or install the official release at ${BUNDLED_YTDLP}.\n`);
      return 1;
    }
    // A complete copy appears under its final name, or nothing does.
    const partial = `${target}.${randomUUID()}.partial`;
    try {
      await copyFile(source, partial);
      await chmod(partial, 0o755);
      await rename(partial, target);
    } finally { await rm(partial, { force: true }); }
    write(`Copied ${source} to ${target}.\n`);
  }
  await access(target, constants.X_OK);
  const updated = run(target, ["-U"], { stdio: "inherit", timeout: 300_000 });
  // 100: yt-dlp updated itself and asks to be started again.
  if (updated.error || (updated.status !== 0 && updated.status !== 100)) {
    write(`yt-dlp could not update itself (exit ${updated.status ?? "none"}); the existing copy stays.\n`);
    return 1;
  }
  const version = run(target, ["--version"], { encoding: "utf8", timeout: 60_000 });
  if (version.error || version.status !== 0) { write("yt-dlp --version failed.\n"); return 1; }
  write(`yt-dlp ${String(version.stdout).trim()} at ${target}. Restart Densemble if it used another yt-dlp before.\n`);
  return 0;
}
