// Lists the texts in a language for a fluent speaker to check, as Markdown:
//   npm run translations -- es
import { readFileSync } from "node:fs";
import { join } from "node:path";
import en from "./locales/en.json" with { type: "json" };
import notes from "./locales/notes.json" with { type: "json" };

type Texts = Record<string, Record<string, string>>;

const PLURAL = /_(zero|one|two|few|many|other)$/;
const cell = (text: string) =>
  text.replaceAll("|", "\\|").replaceAll("\n", "<br>");

const [language, ...rest] = process.argv.slice(2);
if (!language || !/^[a-zA-Z-]+$/.test(language) || rest.length > 0) {
  console.error("Usage: npm run translations -- <language, such as es>");
  process.exit(2);
}

let translated: Texts;
try {
  const path = join(import.meta.dirname, "locales", `${language}.json`);
  translated = JSON.parse(readFileSync(path, "utf8"));
} catch {
  console.error(`There is no translation that can be read for ${language}.`);
  process.exit(1);
}

const forms: string[] = new Intl.PluralRules(language).resolvedOptions()
  .pluralCategories;

console.log("| Key | Where it appears | English | Translation |");
console.log("| --- | --- | --- | --- |");
for (const [file, english] of Object.entries(en as Texts)) {
  const texts = translated[file] ?? {};
  // A language can have plural forms that English doesn't, or lack some.
  for (const key of new Set([...Object.keys(english), ...Object.keys(texts)])) {
    const form = PLURAL.exec(key)?.[1];
    if (form && !forms.includes(form)) continue;
    const base = key.replace(PLURAL, "");
    const note = (notes as Texts)[file]?.[base] ?? "";
    const source = english[key] ?? english[`${base}_other`] ?? "";
    const row = [`${file}.${key}`, note, source, texts[key] ?? "**Missing**"];
    console.log(`| ${row.map(cell).join(" | ")} |`);
  }
}
