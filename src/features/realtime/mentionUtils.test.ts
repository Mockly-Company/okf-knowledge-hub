import { describe, expect, it } from "vitest";
import {
  getMentionQueryAtCursor,
  insertMention,
  tokenizeMentions,
} from "./mentionUtils";

describe("mentionUtils", () => {
  it("extracts active @mention query at cursor position", () => {
    expect(getMentionQueryAtCursor("@", 1)).toEqual({
      query: "",
      startIndex: 0,
      endIndex: 1,
    });
    expect(getMentionQueryAtCursor("안녕 @dong 확인", 8)).toEqual({
      query: "dong",
      startIndex: 3,
      endIndex: 8,
    });
    expect(getMentionQueryAtCursor("foo@bar.com", 11)).toBeNull();
  });

  it("replaces partial mention query cleanly with trailing space", () => {
    const match = getMentionQueryAtCursor("리뷰 @do 부탁", 6)!;
    const res = insertMention("리뷰 @do 부탁", match, "donggeun");
    expect(res.nextValue).toBe("리뷰 @donggeun 부탁");
    expect(res.nextCursorIndex).toBe("리뷰 @donggeun ".length);
  });

  it("tokenizes mention segments for highlighted rendering", () => {
    expect(tokenizeMentions("확인했습니다 @donggeun @hyeeun!")).toEqual([
      { type: "text", text: "확인했습니다 " },
      { type: "mention", text: "@donggeun", login: "donggeun" },
      { type: "text", text: " " },
      { type: "mention", text: "@hyeeun", login: "hyeeun" },
      { type: "text", text: "!" },
    ]);
  });
});
