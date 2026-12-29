import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const PREFERENCES = join(
  homedir(),
  "Library",
  "Preferences",
  ".GlobalPreferences.plist",
);

/**
 * The user's languages, the preferred one first. From the Mac's settings,
 * because lata often runs in the background, where LANG isn't set. Empty if they
 * can't be read.
 */
export function macLanguages(path = PREFERENCES): string[] {
  try {
    const json = execFileSync(
      "/usr/bin/plutil",
      ["-extract", "AppleLanguages", "json", "-o", "-", path],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
    );
    const languages: unknown = JSON.parse(json);
    return Array.isArray(languages)
      ? languages.filter((each) => typeof each === "string")
      : [];
  } catch {
    return [];
  }
}

/** Such as "zh-Hans" for "zh-CN". Null if it isn't a language tag. */
function written(tag: string): string | null {
  try {
    const { language, script } = new Intl.Locale(tag).maximize();
    return `${language}-${script}`;
  } catch {
    return null;
  }
}

/**
 * The first language that has a translation. The script has to match too, so
 * that nobody gets Simplified Chinese for Traditional. `language` keeps the
 * region, for dates.
 */
export function chooseLanguage<T extends string>(
  preferred: string[],
  translated: T[],
): { language: string; translation: T } | null {
  for (const language of preferred) {
    const wanted = written(language);
    const translation = translated.find((each) => written(each) === wanted);
    if (wanted !== null && translation) return { language, translation };
  }
  return null;
}
