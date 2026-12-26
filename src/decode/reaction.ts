// Messages stores a reaction (tapback) as a message of its own, which points to
// the original by guid. 2000 to 2007 are reactions, and the same numbers plus
// 1000 are reactions taken back (checked on macOS 27.3).

const CLASSIC_EMOJI = ["❤️", "👍", "👎", "😂", "‼️", "❓"];
const CUSTOM_EMOJI = 6;
const STICKER = 7;

export interface Reaction {
  /** Null for a sticker. */
  emoji: string | null;
  isRemoved: boolean;
  targetGuid: string;
}

/** Returns null if the row is not a reaction. */
export function decodeReaction(row: {
  associatedType: number;
  associatedGuid: string | null;
  associatedEmoji: string | null;
}): Reaction | null {
  const isRemoved = row.associatedType >= 3000;
  const kind = row.associatedType - (isRemoved ? 3000 : 2000);
  if (kind < 0 || kind > STICKER || !row.associatedGuid) return null;
  return {
    emoji:
      kind === CUSTOM_EMOJI
        ? row.associatedEmoji
        : (CLASSIC_EMOJI[kind] ?? null),
    isRemoved,
    // "p:0/GUID" (a part of the message), "bp:GUID" (a link preview or app),
    // or only the guid.
    targetGuid: row.associatedGuid.replace(/^(?:p:\d+\/|bp:)/, ""),
  };
}
