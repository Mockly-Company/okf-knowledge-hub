import { describe, expect, it } from "vitest";
import { decodeChatWindowDraft, encodeChatWindowDraft, splitChatDraft } from "./chatWindowDraft";

describe("desktop chat draft handoff", () => {
  it("copies text, mention ranges, image previews and file bytes without uploading", async () => {
    const encoded = await encodeChatWindowDraft({
      body: "먼저 @minji 확인 👋",
      mentions: [{ start: 3, end: 9 }],
      attachments: [
        { kind: "file", localId: "file", file: new File(["PDF draft"], "draft.pdf", { type: "application/pdf" }) },
        { kind: "image", localId: "image", fileName: "preview.webp", image: {
          bytesBase64: "AQID", mimeType: "image/webp", width: 2, height: 3, sizeBytes: 3, previewUrl: "blob:old-window",
        } },
      ],
      uploaded: [],
    });
    const copy = decodeChatWindowDraft(encoded);
    expect(copy.body).toBe("먼저 @minji 확인 👋");
    expect(copy.mentions).toEqual([{ start: 3, end: 9 }]);
    expect(copy.attachments[0]).toMatchObject({ file: { name: "draft.pdf", type: "application/pdf" } });
    const file = copy.attachments[0];
    if (file.kind !== "file") throw new Error("expected file");
    const contents = await new Promise<string | ArrayBuffer | null>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsText(file.file);
    });
    expect(contents).toBe("PDF draft");
    expect(copy.attachments[1]).toMatchObject({ image: { previewUrl: "data:image/webp;base64,AQID" } });
  });

  it("keeps pairs of Unicode code units together across IPC chunks", () => {
    const chunks = splitChatDraft("ab👋cd", 3);
    expect(chunks).toEqual(["ab", "👋c", "d"]);
    expect(chunks.join("")).toBe("ab👋cd");
  });
});
