import type { Texts } from "../i18n.ts";

// Who would get a text, for the user to check. In parts, so that whatever shows
// it can keep each name and number apart. Next to each other in one line, names
// in Hebrew or Arabic change the order of the numbers around them.

export interface Person {
  /** Null if the user's contacts don't have them. */
  name: string | null;
  handle: string;
}

export type Recipient =
  | ({ kind: "person" } & Person)
  | {
      kind: "group";
      members: Person[];
      /** A date, or null if it was never used. */
      last_used: string | null;
      /** Any member can change it, so it says little about who is in it. */
      title: string | null;
    }
  | { kind: "missing_group" };

const formatPerson = ({ name, handle }: Person, { t }: Texts) =>
  name
    ? t("recipient.person", { name, handle })
    : t("recipient.notInContacts", { handle });

/** Takes only a day, which would be the one before in some time zones. */
const formatDay = (day: string, { language }: Texts) =>
  new Intl.DateTimeFormat(language, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(day));

/**
 * For places that show only plain text. Each member has a line, because the
 * order of names and numbers can only change within one.
 */
export function formatRecipient(recipient: Recipient, texts: Texts): string {
  const { t } = texts;
  if (recipient.kind === "person") return formatPerson(recipient, texts);
  if (recipient.kind === "missing_group") return t("recipient.missingGroup");
  const { members, last_used, title } = recipient;
  const count = members.length;
  return [
    last_used
      ? t("recipient.groupLastUsed", {
          count,
          date: formatDay(last_used, texts),
        })
      : t("recipient.groupNeverUsed", { count }),
    ...members.map((member) => `  - ${formatPerson(member, texts)}`),
    // Last and in quotes, so that it can't pass for a member.
    ...(title ? [`  ${t("recipient.groupName", { title })}`] : []),
  ].join("\n");
}
