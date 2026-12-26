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

const formatPerson = ({ name, handle }: Person) =>
  name ? `${name} (${handle})` : `${handle} (not in Contacts)`;

/**
 * For places that show only plain text. Each member has a line, because the
 * order of names and numbers can only change within one.
 */
export function formatRecipient(recipient: Recipient): string {
  if (recipient.kind === "person") return formatPerson(recipient);
  if (recipient.kind === "missing_group") {
    return "A group that no longer exists";
  }
  const { members, last_used, title } = recipient;
  const used = last_used ? `last used ${last_used}` : "never used";
  return [
    `Group of ${members.length}, ${used}. Members:`,
    ...members.map((member) => `  - ${formatPerson(member)}`),
    // Last and in quotes, so that it can't pass for a member.
    ...(title ? [`  Name, set by any member: "${title}"`] : []),
  ].join("\n");
}
