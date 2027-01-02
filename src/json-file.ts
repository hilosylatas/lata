import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { z } from "zod";
import { LataError } from "./errors.ts";

const LOCK_WAIT_MS = 2000;
/** A lock this old was left by a process that died while holding it. */
const STALE_LOCK_MS = 10_000;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * A small settings file that the user can also read and edit. It is read on
 * every use, because several lata processes may share it.
 */
export class JsonFile<T> {
  readonly #path: string;
  readonly #schema: z.ZodType<T>;
  readonly #empty: T;
  readonly #label: string;
  readonly #fix: string;

  constructor(
    path: string,
    schema: z.ZodType<T>,
    empty: T,
    label: string,
    /** What the user has to do about a damaged file. */
    fix = "fix or delete it on the Mac",
  ) {
    this.#path = path;
    this.#schema = schema;
    this.#empty = empty;
    this.#label = label;
    this.#fix = fix;
  }

  read(): T {
    let content: string;
    try {
      content = readFileSync(this.#path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return this.#empty;
      }
      throw new LataError(`Cannot read lata's ${this.#label} file.`);
    }
    // Fail rather than carry on without settings the user expects to apply.
    try {
      return this.#schema.parse(JSON.parse(content));
    } catch {
      throw new LataError(
        `lata's ${this.#label} file is not valid. The user needs to ${this.#fix}.`,
      );
    }
  }

  /**
   * Reads, changes and writes the file while holding a lock, so that changes
   * made at the same time by other lata processes are not lost.
   */
  update<R>(change: (value: T) => { value: T; result: R }): R {
    return this.#locked(() => {
      const { value, result } = change(this.read());
      this.#write(value);
      return result;
    });
  }

  /** As above, but works on a damaged file too. `change` gets null for that. */
  replace(change: (value: T | null) => T): void {
    this.#locked(() => {
      let value: T | null = null;
      try {
        value = this.read();
      } catch {}
      this.#write(change(value));
    });
  }

  #locked<R>(action: () => R): R {
    const lock = `${this.#path}.lock`;
    this.#acquire(lock);
    try {
      return action();
    } finally {
      try {
        unlinkSync(lock);
      } catch {}
    }
  }

  #acquire(lock: string): void {
    try {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    } catch {
      throw new LataError(`Cannot write lata's ${this.#label} file.`);
    }
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(lock, "wx", 0o600));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new LataError(`Cannot write lata's ${this.#label} file.`);
        }
      }
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new LataError(
          `lata's ${this.#label} file is being changed by another process. Try again.`,
        );
      }
      sleep(10 + Math.random() * 20);
    }
  }

  /** Writes a new file and renames it, so readers never see half a file. */
  #write(value: T): void {
    const temporary = `${this.#path}.${process.pid}.tmp`;
    try {
      const content = JSON.stringify(value, null, 2);
      writeFileSync(temporary, `${content}\n`, { mode: 0o600 });
      renameSync(temporary, this.#path);
    } catch {
      throw new LataError(`Cannot write lata's ${this.#label} file.`);
    }
  }
}
