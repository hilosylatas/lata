import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeHandle } from "./normalize.ts";

const DB_NAME = "AddressBook-v22.abcddb";
const REFRESH_MS = 10 * 60 * 1000;
const RETRY_MS = 30 * 1000;

const HANDLES_SQL = `
  SELECT h.value AS handle, r.ZFIRSTNAME AS first, r.ZLASTNAME AS last,
         r.ZNICKNAME AS nickname, r.ZORGANIZATION AS organization
  FROM (
    SELECT ZOWNER AS owner, ZFULLNUMBER AS value FROM ZABCDPHONENUMBER
    UNION ALL
    SELECT ZOWNER, ZADDRESS FROM ZABCDEMAILADDRESS
  ) h
  JOIN ZABCDRECORD r ON r.Z_PK = h.owner
  WHERE h.value IS NOT NULL
  ORDER BY r.Z_PK`;

/** Only a file that is certainly absent counts as missing. */
function mayExist(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    // Not permitted, for example. Opening it will fail and be counted.
    return true;
  }
}

type HandleRow = Record<
  "handle" | "first" | "last" | "nickname" | "organization",
  string | null
>;

function displayName(row: HandleRow): string | null {
  const fullName = [row.first, row.last]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");
  return fullName || row.nickname?.trim() || row.organization?.trim() || null;
}

/** Resolves phone numbers and emails to names from the local Contacts data. */
export class AddressBook {
  readonly #dir: string;
  readonly #countryCode: string;
  /** Handles of all contacts. The name is null if a contact has none. */
  #names = new Map<string, string | null>();
  #available = false;
  /** Databases read at least once, whose contacts are therefore in #names. */
  readonly #read = new Set<string>();
  #loadedAt = Number.NEGATIVE_INFINITY;

  constructor(dir: string, countryCode: string) {
    this.#dir = dir;
    this.#countryCode = countryCode;
  }

  nameFor(handle: string): string | null {
    this.#refresh();
    return this.#names.get(normalizeHandle(handle, this.#countryCode)) ?? null;
  }

  has(handle: string): boolean {
    this.#refresh();
    return this.#names.has(normalizeHandle(handle, this.#countryCode));
  }

  /**
   * False if any account's contacts have never been read, because people in it
   * would look unknown. An account that becomes unreadable later is fine: its
   * contacts are remembered. Tries again on each call while false.
   */
  isAvailable(): boolean {
    if (!this.#available) this.#load();
    this.#refresh();
    return this.#available;
  }

  #refresh(): void {
    if (Date.now() - this.#loadedAt > REFRESH_MS) this.#load();
  }

  #load(): void {
    this.#loadedAt = Date.now();
    const names = new Map<string, string | null>();
    let failures = 0;
    const paths = this.#databasePaths();
    if (paths === null) {
      console.error("lata: could not list Contacts databases");
      this.#loadedAt += RETRY_MS - REFRESH_MS;
      return;
    }
    for (const path of paths) {
      try {
        const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
        try {
          const rows = db.prepare(HANDLES_SQL).all() as unknown as HandleRow[];
          for (const row of rows) {
            const name = displayName(row);
            if (!row.handle?.trim()) continue;
            const key = normalizeHandle(row.handle, this.#countryCode);
            if (!names.get(key)) names.set(key, name);
          }
        } finally {
          db.close();
        }
        this.#read.add(path);
      } catch {
        failures += 1;
      }
    }
    if (failures > 0) {
      console.error(`lata: could not read ${failures} Contacts database(s)`);
    }
    if (failures > 0) {
      // Keep what an unreadable account held before, and try again soon.
      for (const [key, name] of this.#names) {
        if (!names.has(key)) names.set(key, name);
      }
      this.#loadedAt += RETRY_MS - REFRESH_MS;
    }
    this.#names = names;
    // No databases at all means no contacts, which is fine.
    this.#available = paths.every((path) => this.#read.has(path));
  }

  /**
   * Each account (iCloud, Google, On My Mac) has its own database. Returns null
   * if the folder can't be listed: without Full Disk Access, macOS hides the
   * files, which must not be mistaken for having no contacts.
   */
  #databasePaths(): string[] | null {
    const list = (dir: string): string[] | null => {
      try {
        return readdirSync(dir).sort();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" ? [] : null;
      }
    };
    const top = list(this.#dir);
    const sources = join(this.#dir, "Sources");
    const accounts = top?.includes("Sources") ? list(sources) : [];
    if (top === null || accounts === null) return null;
    return [
      ...(top.includes(DB_NAME) ? [join(this.#dir, DB_NAME)] : []),
      ...accounts.map((account) => join(sources, account, DB_NAME)),
    ].filter(mayExist);
  }
}
