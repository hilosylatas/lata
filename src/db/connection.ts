import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { LataError } from "../errors.ts";

/** Messages is using the database. Trying again soon should work. */
export class BusyError extends LataError {
  constructor() {
    super("The Messages database is busy. Try again.");
  }
}

const BUSY_TIMEOUT_MS = 1000;
const BUSY_ATTEMPTS = 3;
const SQLITE_BUSY = 5;

/** SQLite reports a permission failure vaguely, so check the file directly. */
function assertReadable(path: string): void {
  try {
    closeSync(openSync(path, "r"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new LataError(
        "Messages database not found. Check that this Mac is signed in to Messages.",
      );
    }
    if (code === "EPERM" || code === "EACCES") {
      throw new LataError(
        "Cannot read the Messages database: Full Disk Access is missing. On the Mac, open System Settings > Privacy & Security > Full Disk Access, enable the app that launches lata (such as your terminal or MCP client), then restart that app.",
      );
    }
    throw new LataError(`Cannot open the Messages database (${code}).`);
  }
}

function isBusy(error: unknown): boolean {
  // The low byte is the primary code; higher bits hold the extended code.
  const code = (error as { errcode?: number }).errcode;
  return code !== undefined && (code & 0xff) === SQLITE_BUSY;
}

/** Read-only access to chat.db, opened on first use and reopened on failure. */
export class ChatDb {
  readonly #path: string;
  #db: DatabaseSync | null = null;

  constructor(path: string) {
    this.#path = path;
  }

  /** Runs a short synchronous read, retrying briefly if Messages is writing. */
  read<T>(query: (db: DatabaseSync) => T): T {
    for (let attempt = 1; ; attempt++) {
      try {
        return query(this.#open());
      } catch (error) {
        if (error instanceof LataError) throw error;
        this.close();
        if (!isBusy(error)) throw error;
        if (attempt === BUSY_ATTEMPTS) {
          throw new BusyError();
        }
      }
    }
  }

  close(): void {
    this.#db?.close();
    this.#db = null;
  }

  #open(): DatabaseSync {
    if (!this.#db) {
      assertReadable(this.#path);
      this.#db = new DatabaseSync(this.#path, {
        readOnly: true,
        timeout: BUSY_TIMEOUT_MS,
      });
    }
    return this.#db;
  }
}
