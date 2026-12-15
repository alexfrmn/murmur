import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Check the whole SQLite file set before recovery can read or rewrite a sidecar. */
export function openPrivateDatabase(file: string): DatabaseSync {
  if (file === ":memory:") return new DatabaseSync(file);
  if (/^file:/i.test(file)) throw new Error("sqlite-state-path-required");

  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = lstatSync(dir);
  if (!parent.isDirectory()) throw new Error("sqlite-state-directory-invalid");
  const uid = process.getuid?.();
  if (uid !== undefined) {
    if (parent.uid !== uid) throw new Error("sqlite-state-directory-owner-mismatch");
    // Never chmod an arbitrary existing parent on behalf of a library caller.
    if (parent.mode & 0o022) throw new Error("sqlite-state-directory-writable-by-others");
  }

  prepareFiles(file, uid, true);
  return new DatabaseSync(file);
}

function prepareFiles(file: string, uid: number | undefined, canCreate: boolean): void {
  const files = ["", "-wal", "-shm", "-journal"].map((suffix) => {
    const path = file + suffix;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("sqlite-state-file-invalid");
    if (stat && uid !== undefined && stat.uid !== uid) throw new Error("sqlite-state-file-owner-mismatch");
    return { path, stat };
  });
  for (const { path, stat } of files) {
    if (!stat || uid === undefined || (stat.mode & 0o777) === 0o600) continue;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== uid ||
          opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("sqlite-state-file-changed");
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  }
  // SQLite derives WAL and journal permissions from the database at creation.
  if (!files[0].stat) {
    if (!canCreate) throw new Error("sqlite-state-file-changed");
    try {
      closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
    } catch (error) {
      // A concurrent initializer won. Validate its file before opening it.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      prepareFiles(file, uid, false);
    }
  }
}
