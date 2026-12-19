/**
 * Path-safety helpers for routes that write into the agent's working folder.
 *
 * The AI plugin is an external package and cannot import the agent's
 * `src/core/safe-paths.ts`, so the `isPathInside` guard is replicated here.
 * Everything written by `instructions.ts` / `context-files.ts` must stay inside
 * the resolved working directory — never escape via `..`, absolute names, or
 * symbolic links (BOFF-25847).
 */

import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";

/** True when `child` resolves to `parent` itself or a path strictly inside it. */
export function isPathInside(child: string, parent: string): boolean {
  const c = resolve(child);
  const p = resolve(parent);
  if (c === p) return true;
  const withSep = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(withSep);
}

/**
 * Validate + normalise a user-supplied filename to a safe basename. Rejects path
 * separators, traversal, and anything outside a conservative charset.
 */
export function safeBasename(name: string): string {
  const trimmed = (name ?? "").trim();
  // Strip any directory component a caller may have included.
  const base = trimmed.replace(/^.*[\\/]/, "");
  if (
    !base ||
    base === "." ||
    base === ".." ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(base)
  ) {
    throw new Error(`Unsafe filename: ${name}`);
  }
  return base;
}

/**
 * Strict filename validator for instruction files (BOFF-25847).
 * Unlike `safeBasename`, this NEVER silently strips path prefixes: any `/`, `\`,
 * `..`, `.`, null byte, or character outside `[A-Za-z0-9._-]` is rejected.
 */
export function safeInstructionFilename(name: string): string {
  if (typeof name !== "string" || name.includes("\0")) {
    throw new Error(`Unsafe instruction filename: ${String(name)}`);
  }
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(trimmed)
  ) {
    throw new Error(`Unsafe instruction filename: ${name}`);
  }
  return trimmed;
}

/**
 * Resolve `baseDir` + segments and assert the result stays within `baseDir`.
 * Throws on traversal. Segments are not basename-validated here — pass already
 * validated basenames (or fixed subdir names you control).
 */
export function safeJoinWithin(baseDir: string, ...segments: string[]): string {
  const joined = resolve(baseDir, ...segments);
  if (!isPathInside(joined, baseDir)) {
    throw new Error("Resolved path escapes the working directory");
  }
  return joined;
}

/**
 * Find the deepest existing ancestor of `targetPath` and return its canonical
 * realpath (used when `workingDirectory` does not exist yet so we can verify
 * containment before creating it).
 */
async function resolveDeepestExistingAncestor(
  targetPath: string,
): Promise<{ ancestorRealPath: string; remainingSegments: string[] }> {
  let current = resolve(targetPath);
  const remaining: string[] = [];

  while (true) {
    try {
      const real = await realpath(current);
      const st = await stat(real);
      if (!st.isDirectory()) {
        throw new Error(
          `Working directory ancestor is not a directory: ${current}`,
        );
      }
      return { ancestorRealPath: real, remainingSegments: remaining.reverse() };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") throw err;
      const parent = dirname(current);
      if (parent === current) {
        throw new Error(`Unable to resolve working directory: ${targetPath}`, {
          cause: err,
        });
      }
      const segment = current.slice(
        parent.endsWith(sep) ? parent.length : parent.length + 1,
      );
      remaining.push(segment);
      current = parent;
    }
  }
}

/**
 * Resolve and validate a working directory path using `realpath`.
 * - Rejects null bytes, empty strings, and non-absolute paths.
 * - When `allowedRoot` is supplied (e.g. from the session record), ensures the
 *   resolved directory stays strictly inside `allowedRoot` even across symlinks.
 * - When `allowCreate` is true, creates the directory if missing (only after
 *   containment verification).
 */
export async function resolveSafeWorkingDir(
  workingDir: string,
  opts?: { allowCreate?: boolean; allowedRoot?: string },
): Promise<{ realPath: string; exists: boolean }> {
  if (typeof workingDir !== "string" || workingDir.includes("\0")) {
    throw new Error("Invalid workingDirectory");
  }
  const trimmed = workingDir.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new Error("workingDirectory must be an absolute path");
  }

  let allowedRootReal: string | undefined;
  if (opts?.allowedRoot) {
    const rootTrimmed = opts.allowedRoot.trim();
    if (!isAbsolute(rootTrimmed)) {
      throw new Error("Session workingDirectory must be an absolute path");
    }
    try {
      allowedRootReal = await realpath(rootTrimmed);
    } catch {
      const { ancestorRealPath, remainingSegments } =
        await resolveDeepestExistingAncestor(rootTrimmed);
      allowedRootReal = resolve(ancestorRealPath, ...remainingSegments);
    }
  }

  const normalized = resolve(trimmed);
  let realDir: string;
  let exists = true;

  try {
    realDir = await realpath(normalized);
    const st = await stat(realDir);
    if (!st.isDirectory()) {
      throw new Error("workingDirectory is not a directory");
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") throw err;
    exists = false;
    const { ancestorRealPath, remainingSegments } =
      await resolveDeepestExistingAncestor(normalized);
    realDir = resolve(ancestorRealPath, ...remainingSegments);
  }

  if (allowedRootReal && !isPathInside(realDir, allowedRootReal)) {
    throw new Error(
      "workingDirectory escapes the session's allowed working directory",
    );
  }

  if (!exists && opts?.allowCreate) {
    await mkdir(realDir, { recursive: true });
    realDir = await realpath(realDir);
    if (allowedRootReal && !isPathInside(realDir, allowedRootReal)) {
      throw new Error(
        "workingDirectory escapes the session's allowed working directory",
      );
    }
    exists = true;
  }

  return { realPath: realDir, exists };
}

/**
 * Resolve an instruction file inside a canonical `rootRealPath` with full
 * symlink and path-containment protection (BOFF-25847).
 *
 * - Rejects traversal, separators, and unsafe filenames.
 * - Rejects dangling symlinks and symlinks resolving outside `rootRealPath`.
 * - On mutating operations (`forWrite: true`), refuses ANY symlink at the
 *   target path so writes/deletes can never follow a symlink.
 * - Rejects directories at the target path.
 */
export async function resolveContainedInstructionFile(
  rootRealPath: string,
  filename: string,
  opts?: { forWrite?: boolean },
): Promise<{ filename: string; filePath: string; exists: boolean }> {
  const safeName = safeInstructionFilename(filename);
  const candidate = safeJoinWithin(rootRealPath, safeName);
  if (candidate === resolve(rootRealPath)) {
    throw new Error(
      "Resolved path must refer to a file inside workingDirectory",
    );
  }

  let linkStat: Awaited<ReturnType<typeof lstat>>;
  try {
    linkStat = await lstat(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { filename: safeName, filePath: candidate, exists: false };
    }
    throw err;
  }

  if (linkStat.isSymbolicLink()) {
    let targetReal: string;
    try {
      targetReal = await realpath(candidate);
    } catch (err) {
      throw new Error(
        `Refusing to follow dangling symbolic link '${safeName}'`,
        { cause: err },
      );
    }
    if (!isPathInside(targetReal, rootRealPath)) {
      throw new Error(
        `Symbolic link '${safeName}' escapes the working directory`,
      );
    }
    if (opts?.forWrite) {
      throw new Error(
        `Refusing to modify symbolic link '${safeName}' in working directory`,
      );
    }
    const targetStat = await stat(targetReal);
    if (!targetStat.isFile()) {
      throw new Error(`Target '${safeName}' is not a regular file`);
    }
    return { filename: safeName, filePath: targetReal, exists: true };
  }

  if (linkStat.isDirectory()) {
    throw new Error(`Target '${safeName}' is a directory, not a file`);
  }

  if (!linkStat.isFile()) {
    throw new Error(`Target '${safeName}' is not a regular file`);
  }

  const realFile = await realpath(candidate);
  if (!isPathInside(realFile, rootRealPath)) {
    throw new Error(
      `Resolved path '${safeName}' escapes the working directory`,
    );
  }

  return { filename: safeName, filePath: realFile, exists: true };
}
