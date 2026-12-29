import { createInstance, type TFunction } from "i18next";
import type { Config } from "./config.ts";
import { chooseLanguage, macLanguages } from "./language.ts";
import en from "./locales/en.json" with { type: "json" };
import es from "./locales/es.json" with { type: "json" };
import fr from "./locales/fr.json" with { type: "json" };
import zhHans from "./locales/zh-Hans.json" with { type: "json" };

// What lata shows the user, in their language. Everything for agents, and most
// of what the terminal shows, stays in English. Each key starts with the name of
// the file that uses it.

/**
 * The languages that lata uses. Add one only once a fluent speaker has checked
 * it, because a mistake could lead someone to approve the wrong thing.
 */
const TRANSLATIONS: Translations = { en, es, fr, "zh-Hans": zhHans };

type Translations = { en: typeof en } & Record<string, object>;

declare module "i18next" {
  interface CustomTypeOptions {
    resources: { translation: typeof en };
    nsSeparator: false;
  }
}

export interface Texts {
  t: TFunction;
  /** The language of the texts, with the user's region if it is known. */
  language: string;
}

/** English if none of the languages has a translation. */
export function createTexts(
  preferred: string[],
  /** For tests, and for checking a translation. */
  translations = TRANSLATIONS,
): Texts {
  const { language, translation } = chooseLanguage(
    preferred,
    Object.keys(translations),
  ) ?? { language: "en", translation: "en" };
  const i18n = createInstance();
  // The default writes to the console. stdout carries the MCP protocol.
  i18n.use({ type: "logger", log() {}, warn() {}, error() {} });
  // It has everything it needs, so this is done when it returns.
  void i18n.init({
    lng: translation,
    fallbackLng: "en",
    resources: Object.fromEntries(
      Object.entries(translations).map(([name, texts]) => [
        name,
        { translation: texts },
      ]),
    ),
    initAsync: false,
    nsSeparator: false,
    // This is plain text, not HTML.
    interpolation: { escapeValue: false },
  });
  return { t: i18n.t, language };
}

/** In the language from the settings, or else the Mac's. */
export const textsFor = ({ language }: Pick<Config, "language">): Texts =>
  createTexts(language === null ? macLanguages() : [language]);
