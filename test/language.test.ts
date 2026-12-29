import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { chooseLanguage, macLanguages } from "../src/language.ts";

const TRANSLATED = ["en", "zh-Hans", "es", "fr"];

test("chooses the first language that has a translation", () => {
  for (const [preferred, language, translation] of [
    [["en-US", "es"], "en-US", "en"],
    [["es-MX"], "es-MX", "es"],
    [["de-DE", "fr-CA", "en"], "fr-CA", "fr"],
    [["zh-CN"], "zh-CN", "zh-Hans"],
    [["zh-Hans-US"], "zh-Hans-US", "zh-Hans"],
    // Traditional, which is not the same.
    [["zh-TW", "es"], "es", "es"],
    [["zh-Hant-US", "en-US"], "en-US", "en"],
    [["not a tag", "fr"], "fr", "fr"],
  ] as const) {
    assert.deepEqual(chooseLanguage([...preferred], TRANSLATED), {
      language,
      translation,
    });
  }
  assert.equal(chooseLanguage(["de", "zh-Hant"], TRANSLATED), null);
  assert.equal(chooseLanguage([], TRANSLATED), null);
});

test("reads the languages from the Mac's settings", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lata-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "preferences.plist");
  const save = (content: string) =>
    writeFileSync(path, `<plist version="1.0"><dict>${content}</dict></plist>`);
  save(
    "<key>AppleLanguages</key><array><string>es-MX</string><string>en-US</string></array>",
  );
  assert.deepEqual(macLanguages(path), ["es-MX", "en-US"]);
  save("<key>Other</key><string>es</string>");
  assert.deepEqual(macLanguages(path), []);
  writeFileSync(path, "damaged");
  assert.deepEqual(macLanguages(path), []);
  assert.deepEqual(macLanguages(join(dir, "missing.plist")), []);
});

test("the setting is a language tag, or empty for the Mac's language", () => {
  assert.equal(loadConfig({}).language, null);
  assert.equal(loadConfig({ LATA_LANGUAGE: "pt-br" }).language, "pt-BR");
  for (const LATA_LANGUAGE of ["es_MX", "Spanish!", "e"]) {
    assert.throws(() => loadConfig({ LATA_LANGUAGE }), /LATA_LANGUAGE/);
  }
});
