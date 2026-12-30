import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createTexts } from "../src/i18n.ts";
import en from "../src/locales/en.json" with { type: "json" };
import notes from "../src/locales/notes.json" with { type: "json" };
import { alsoAllowsNote } from "../src/send/approval.ts";
import { formatRecipient } from "../src/send/recipient.ts";

type Texts = Record<string, Record<string, string>>;

const LOCALES = "src/locales";
/** Every translation, also one that isn't used yet. */
const languages = globSync(`${LOCALES}/*.json`)
  .map((path) => basename(path, ".json"))
  .filter((name) => name !== "notes");

const read = (language: string): Texts =>
  JSON.parse(readFileSync(join(LOCALES, `${language}.json`), "utf8"));

const PLURAL = /_(zero|one|two|few|many|other)$/;
const flatten = (texts: Texts) =>
  Object.entries(texts).flatMap(([file, entries]) =>
    Object.entries(entries).map(
      ([key, text]) => [`${file}.${key}`, text] as const,
    ),
  );
const withoutPlural = (texts: Texts) =>
  [...new Set(flatten(texts).map(([key]) => key.replace(PLURAL, "")))].sort();
const placeholders = (text: string) =>
  [...text.matchAll(/{{(\w+)}}/g)].map(([, name]) => name).sort();

test("every language has the same texts as English", () => {
  const english = new Map<string, string>(flatten(en));
  for (const language of languages) {
    const texts = read(language);
    assert.deepEqual(withoutPlural(texts), withoutPlural(en), language);
    const forms = new Intl.PluralRules(language)
      .resolvedOptions()
      .pluralCategories.toSorted();
    const found = new Map<string, string[]>();
    for (const [key, text] of flatten(texts)) {
      const where = `${language}: ${key}`;
      assert.notEqual(text.trim(), "", where);
      const base = key.replace(PLURAL, "");
      const form = PLURAL.exec(key)?.[1];
      if (form) found.set(base, [...(found.get(base) ?? []), form]);
      const source = english.get(form ? `${base}_other` : key);
      assert.ok(source, where);
      // "this text" needs no number.
      const isSingular = form === "one";
      const wanted = placeholders(source).filter(
        (name) => !isSingular || name !== "count" || text.includes("{{count}}"),
      );
      assert.deepEqual(placeholders(text), wanted, where);
    }
    for (const [base, some] of found) {
      assert.deepEqual(some.sort(), forms, `${language}: ${base}`);
    }
  }
});

test("no translation can make a name pass for something else", () => {
  for (const language of languages) {
    const { recipient, service } = read(language);
    // lata takes only these quotes out of the name.
    assert.ok(recipient?.groupName?.includes('"{{title}}"'), language);
    // What follows would look like a part of the recipient.
    assert.ok(service?.previewText?.endsWith("{{recipient}}"), language);
  }
});

test("follows the glossary's punctuation", () => {
  for (const [key, text] of flatten(read("fr"))) {
    assert.doesNotMatch(text, /'|[^\xa0][:;?!»]|«[^\xa0]/, key);
  }
  const mixed = /[,;:?!()]|\p{Script=Han}[a-z\d]|[a-z\d]\p{Script=Han}/iu;
  for (const [key, text] of flatten(read("zh-Hans"))) {
    assert.doesNotMatch(text.replaceAll(/{{\w+}}/g, "x"), mixed, key);
  }
  for (const [key, text] of flatten(read("es"))) {
    const count = (mark: string) => text.split(mark).length;
    assert.equal(count("¿"), count("?"), key);
    assert.equal(count("¡"), count("!"), key);
  }
});

test("uses no wording that the glossary rules out", () => {
  // Apple's names for Undo Send, its word for a filter in Chinese, and
  // "pair" for connecting a phone.
  const never: Record<string, RegExp> = {
    es: /deshacer envío|cancelar envío|enl[aá]z/i,
    fr: /annuler l[’']envoi|jumel/i,
    "zh-Hans": /撤回|过滤器|配对/,
  };
  // A button has to name what it cancels.
  const bareCancel = /^(cancelar|annuler|取消)$/i;
  for (const [language, pattern] of Object.entries(never)) {
    for (const [key, text] of flatten(read(language))) {
      const where = `${language}: ${key}`;
      assert.doesNotMatch(text, pattern, where);
      assert.doesNotMatch(text.trim(), bareCancel, where);
    }
  }
});

test("each file uses only its own texts, and all of them", () => {
  const used = globSync("src/**/*.ts").flatMap((path) => {
    const calls = readFileSync(path, "utf8").matchAll(/\bt\(\s*"([^"]+)"/g);
    return [...calls].map(([, key = ""]) => {
      assert.equal(key.split(".")[0], basename(path, ".ts"), path);
      return key;
    });
  });
  assert.deepEqual([...new Set(used)].sort(), withoutPlural(en));
  assert.deepEqual(withoutPlural(notes), withoutPlural(en));
});

test("uses the plural forms and dates of the language", () => {
  const es = {
    approval: { alsoAllows_one: "uno", alsoAllows_other: "{{count}} otros" },
    recipient: { groupLastUsed_other: "{{count}}, {{date}}" },
  };
  const texts = createTexts(["de", "es-MX"], { en, es });
  assert.equal(texts.language, "es-MX");
  assert.equal(alsoAllowsNote(1, texts), "uno");
  assert.equal(alsoAllowsNote(5, texts), "5 otros");
  const members = Array(2).fill({ name: null, handle: "a@example.com" });
  const group = { kind: "group", members, title: null } as const;
  const [first, second] = formatRecipient(
    { ...group, last_used: "2026-01-02" },
    texts,
  ).split("\n");
  assert.match(first ?? "", /^2, 2 ene/);
  // English for what is missing.
  assert.equal(second, "  - a@example.com (not in Contacts)");
});

test("uses English if there is no translation", () => {
  const { t, language } = createTexts(["de", "zh-Hant"]);
  assert.equal(language, "en");
  assert.equal(t("recipient.missingGroup"), "A group that no longer exists");
});

test("names are shown as they are, whatever they contain", () => {
  const texts = createTexts(["en"]);
  for (const name of [
    "{{handle}}",
    "{{count}}",
    "$t(server.listFiltersTitle)",
    "$t(recipient.person, {'name': 'Mom'})",
    "$& $1 $$",
    "<b>&amp;</b>",
  ]) {
    const person = { name, handle: "+15550100001" };
    assert.equal(
      formatRecipient({ kind: "person", ...person }, texts),
      `${name} (+15550100001)`,
    );
    const group = {
      kind: "group" as const,
      members: [person],
      last_used: null,
    };
    assert.equal(
      formatRecipient({ ...group, title: name }, texts),
      `Group of 1, never used. Members:\n  - ${name} (+15550100001)\n  Name, which any member can change: "${name}"`,
    );
    const recipient = `${name} (+15550100001)`;
    assert.equal(
      texts.t("service.previewText", { number: 1, recipient }),
      `1. To: ${recipient}`,
    );
  }
});

test("lists a translation for someone to check", () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["src/translations-cli.ts", ...args], {
      encoding: "utf8",
    });
  for (const language of languages) {
    const { status, stdout } = run(language);
    assert.equal(status, 0);
    const [terms = "", texts = ""] = stdout.split("## Texts\n");
    const rows = texts.trim().split("\n").length - 2;
    assert.equal(rows, flatten(read(language)).length, language);
    // One from each of the glossary's tables. It has no column for English.
    for (const term of ["approve", "connect, connection", "passkey"]) {
      const isListed = terms.includes(`\n| ${term} | `);
      assert.equal(isListed, language !== "en", `${language}: ${term}`);
    }
    assert.doesNotMatch(stdout, /Missing/, language);
  }
  assert.equal(run("../en").status, 2);
  assert.equal(run("xx").status, 1);
});
