export interface ActiveMentionMatch {
  query: string;
  startIndex: number;
  endIndex: number;
}

export interface MentionSegment {
  type: "text" | "mention";
  text: string;
  login?: string;
}

export function getMentionQueryAtCursor(
  value: string,
  cursorIndex: number,
): ActiveMentionMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorIndex, value.length));
  const prefix = value.slice(0, safeCursor);
  const match = /(^|[\s\n(])@([a-zA-Z0-9-]*)$/.exec(prefix);
  if (!match) {
    return null;
  }
  const atIndex = prefix.length - match[2].length - 1;
  return {
    query: match[2],
    startIndex: atIndex,
    endIndex: safeCursor,
  };
}

export function insertMention(
  value: string,
  match: ActiveMentionMatch,
  login: string,
): { nextValue: string; nextCursorIndex: number } {
  const before = value.slice(0, match.startIndex);
  const after = value.slice(match.endIndex);
  const insertion = `@${login} `;
  const nextAfter = after.startsWith(" ") ? after.slice(1) : after;
  return {
    nextValue: `${before}${insertion}${nextAfter}`,
    nextCursorIndex: before.length + insertion.length,
  };
}

export function tokenizeMentions(body: string): MentionSegment[] {
  const regex = /(^|[\s\n(])(@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?))/g;
  const segments: MentionSegment[] = [];
  let lastIndex = 0;

  for (const match of body.matchAll(regex)) {
    const fullIndex = match.index ?? 0;
    const prefixSpace = match[1];
    const mentionToken = match[2];
    const login = match[3];
    const mentionStart = fullIndex + prefixSpace.length;

    if (mentionStart > lastIndex) {
      segments.push({
        type: "text",
        text: body.slice(lastIndex, mentionStart),
      });
    }
    segments.push({
      type: "mention",
      text: mentionToken,
      login,
    });
    lastIndex = mentionStart + mentionToken.length;
  }

  if (lastIndex < body.length) {
    segments.push({
      type: "text",
      text: body.slice(lastIndex),
    });
  }

  return segments.length > 0 ? segments : [{ type: "text", text: body }];
}
