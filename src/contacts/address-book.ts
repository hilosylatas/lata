import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeEntry, normalizeHandle } from "./normalize.ts";

const DB_NAME = "AddressBook-v22.abcddb";
const REFRESH_MS = 10 * 60 * 1000;
const RETRY_MS = 30 * 1000;
/** Marks a name among handles. */
const NAME = "name:";

const HANDLES_SQL = `
  SELECT h.owner, h.value AS handle, r.ZFIRSTNAME AS first, r.ZLASTNAME AS last,
         r.ZNICKNAME AS nickname, r.ZORGANIZATION AS organization
  FROM (
    SELECT ZOWNER AS owner, ZFULLNUMBER AS value FROM ZABCDPHONENUMBER
    UNION ALL
    SELECT ZOWNER, ZADDRESS FROM ZABCDEMAILADDRESS
  ) h
  JOIN ZABCDRECORD r ON r.Z_PK = h.owner
  WHERE h.value IS NOT NULL
  ORDER BY r.Z_PK`;

/**
 * The user's own card, which Contacts calls My Card. Apple doesn't document the
 * column (checked on macOS 27.3), so nothing else may depend on this.
 */
const OWN_CARD_SQL = `
  SELECT r.Z_PK AS owner, h.value AS handle, r.ZFIRSTNAME AS first,
         r.ZLASTNAME AS last, r.ZNICKNAME AS nickname,
         r.ZORGANIZATION AS organization
  FROM ZABCDRECORD r
  LEFT JOIN (
    SELECT ZOWNER AS owner, ZFULLNUMBER AS value FROM ZABCDPHONENUMBER
    UNION ALL
    SELECT ZOWNER, ZADDRESS FROM ZABCDEMAILADDRESS
  ) h ON h.owner = r.Z_PK
  WHERE r.ZCONTAINERWHERECONTACTISME IS NOT NULL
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
> & { owner: number };

const fullName = ({ first, last }: HandleRow) =>
  [first, last]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");

function displayName(row: HandleRow): string | null {
  return (
    fullName(row) || row.nickname?.trim() || row.organization?.trim() || null
  );
}

/** The user, as their own card in Contacts describes them. */
export interface OwnCard {
  name: string | null;
  /**
   * Phone numbers and emails as they are on the card. Adding a calling code to a
   * number could make it someone else's.
   */
  addresses: string[];
}

/** Resolves phone numbers and emails to names from the local Contacts data. */
export class AddressBook {
  readonly #dir: string;
  readonly #countryCode: string;
  /** Handles of all contacts. The name is null if a contact has none. */
  #names = new Map<string, string | null>();
  /** For each handle or name, all those of the contacts that have it. */
  #together = new Map<string, Set<string>>();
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
   * Every number and email of the same person, including this one. Someone can
   * have several contacts, for example in two accounts, so those that share a
   * number, email or name count as one. That can be too many, so use this only
   * to be more careful.
   */
  samePerson(handle: string): string[] {
    this.#refresh();
    const found = new Set([normalizeHandle(handle, this.#countryCode)]);
    // This also goes through what is added on the way.
    for (const key of found) {
      for (const other of this.#together.get(key) ?? []) found.add(other);
    }
    return [...found].filter((key) => !key.startsWith(NAME));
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

  /**
   * Null if no card says who the user is. Each account can have one, and some
   * are empty, so they count as one. Throws if any account can't be read,
   * because its card may be the one that says the most.
   */
  ownCard(): OwnCard | null {
    const paths = this.#databasePaths();
    if (paths === null) throw new Error("Could not list Contacts databases");
    const rows = paths.flatMap((path) => this.#ownRows(path));
    // A company on one card mustn't win over the user's name on another.
    const named = rows.find(fullName) ?? rows.find(displayName);
    const name = named ? displayName(named) : null;
    /** By their normalized form, so that each is there only once. */
    const addresses = new Map<string, string>();
    for (const { handle } of rows) {
      const address = handle?.trim();
      if (!address) continue;
      const key = normalizeHandle(address, this.#countryCode);
      if (!addresses.has(key)) addresses.set(key, address);
    }
    return name || addresses.size > 0
      ? { name, addresses: [...addresses.values()] }
      : null;
  }

  #ownRows(path: string): HandleRow[] {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
    try {
      return db.prepare(OWN_CARD_SQL).all() as unknown as HandleRow[];
    } finally {
      db.close();
    }
  }

  #refresh(): void {
    if (Date.now() - this.#loadedAt > REFRESH_MS) this.#load();
  }

  #load(): void {
    this.#loadedAt = Date.now();
    const names = new Map<string, string | null>();
    const together = new Map<string, Set<string>>();
    const link = (key: string, others: Iterable<string>) => {
      const known = together.get(key) ?? new Set();
      for (const other of others) known.add(other);
      together.set(key, known);
    };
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
          const contacts = new Map<number, string[]>();
          for (const row of rows) {
            const name = displayName(row);
            if (!row.handle?.trim()) continue;
            const keys = normalizeEntry(row.handle, this.#countryCode);
            for (const key of keys) {
              if (!names.get(key)) names.set(key, name);
            }
            const known = contacts.get(row.owner) ?? [];
            if (name) known.push(NAME + name.toLowerCase());
            contacts.set(row.owner, [...known, ...keys]);
          }
          for (const keys of contacts.values()) {
            for (const key of keys) link(key, keys);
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
      for (const [key, others] of this.#together) link(key, others);
      this.#loadedAt += RETRY_MS - REFRESH_MS;
    }
    this.#names = names;
    this.#together = together;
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
