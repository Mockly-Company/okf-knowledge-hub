import type { CompressedWebpImage } from "./imageCompression";
import type { ChatAttachmentRecord } from "./model";

export type DraftAttachment = { localId: string } & (
  | { kind: "image"; image: CompressedWebpImage; fileName: string }
  | { kind: "file"; file: File }
);
export type MentionRange = { start: number; end: number };
export type ChatWindowDraft = {
  body: string;
  mentions: MentionRange[];
  attachments: DraftAttachment[];
  uploaded: [string, ChatAttachmentRecord][];
};
export type ChatDraftScope = { workspaceId: string; userId: number };
export type DraftOperation =
  | { kind: "start"; id: string }
  | { kind: "append"; id: string; chunk: string }
  | { kind: "seal" | "accept" | "cancel" | "accepted" | "finish" | "clear"; id: string }
  | { kind: "info"; id?: string }
  | { kind: "chunk"; id: string; index: number };

type WireAttachment =
  | { localId: string; kind: "file"; name: string; type: string; data: string }
  | { localId: string; kind: "image"; fileName: string; image: Omit<CompressedWebpImage, "previewUrl"> };
type WireDraft = Omit<ChatWindowDraft, "attachments"> & { attachments: WireAttachment[] };

export function fileBytesBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",", 2)[1] : undefined;
      if (data) resolve(data);
      else reject(new Error("첨부 파일을 읽지 못했어요."));
    };
    reader.onerror = () => reject(new Error("첨부 파일을 읽지 못했어요."));
    reader.onabort = () => reject(new Error("첨부 파일 읽기가 취소됐어요."));
    reader.readAsDataURL(file);
  });
}

export async function encodeChatWindowDraft(draft: ChatWindowDraft): Promise<string> {
  const attachments: WireAttachment[] = [];
  for (const item of draft.attachments) {
    if (item.kind === "image") {
      const { previewUrl: _previewUrl, ...image } = item.image;
      attachments.push({ ...item, image });
    } else {
      attachments.push({
        kind: "file", localId: item.localId, name: item.file.name, type: item.file.type,
        data: await fileBytesBase64(item.file),
      });
    }
  }
  return JSON.stringify({ ...draft, attachments });
}

export function decodeChatWindowDraft(value: string): ChatWindowDraft {
  const draft = JSON.parse(value) as WireDraft;
  return {
    ...draft,
    attachments: draft.attachments.map(item => item.kind === "image"
      ? { ...item, image: { ...item.image, previewUrl: `data:image/webp;base64,${item.image.bytesBase64}` } }
      : { kind: "file", localId: item.localId, file: new File([
          Uint8Array.from(atob(item.data), char => char.charCodeAt(0)),
        ], item.name, { type: item.type }) }),
  };
}

export function splitChatDraft(value: string, size = 1024 * 1024): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + Math.max(2, size), value.length);
    if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
    chunks.push(value.slice(start, end));
    start = end;
  }
  return chunks;
}

type Relay = <T>(scope: ChatDraftScope, operation: DraftOperation) => Promise<T>;
type DraftInfo = { id: string; count: number };

const WINDOW_DRAFT_RESPONSE_MS = 4_000;
export const WINDOW_DRAFT_HANDOFF_MS = 15_000;

export function withWindowDraftDeadline<T>(
  request: () => Promise<T>,
  signal?: AbortSignal,
  timeoutMs = WINDOW_DRAFT_RESPONSE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let onAbort: () => void;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Draft request timed out")), timeoutMs);
    onAbort = () => reject(new Error("Draft handoff interrupted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    void Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return request();
    }).then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  });
}

export async function stageWindowDraft(relay: Relay, scope: ChatDraftScope, id: string, draft: ChatWindowDraft) {
  const chunks = splitChatDraft(await encodeChatWindowDraft(draft));
  await relay(scope, { kind: "start", id });
  try {
    for (const chunk of chunks) await relay(scope, { kind: "append", id, chunk });
    await relay(scope, { kind: "seal", id });
  } catch (error) {
    await relay(scope, { kind: "cancel", id }).catch(() => undefined);
    throw error;
  }
}

export async function loadWindowDraft(relay: Relay, scope: ChatDraftScope, id?: string) {
  const info = await relay<DraftInfo | null>(scope, { kind: "info", id });
  if (!info) return null;
  const chunks: string[] = [];
  for (let index = 0; index < info.count; index++) {
    chunks.push(await relay<string>(scope, { kind: "chunk", id: info.id, index }));
  }
  return { id: info.id, draft: decodeChatWindowDraft(chunks.join("")) };
}

export async function waitForWindowDraft(relay: Relay, scope: ChatDraftScope, id: string, signal: AbortSignal) {
  const deadline = Date.now() + WINDOW_DRAFT_HANDOFF_MS;
  while (Date.now() < deadline) {
    if (await withWindowDraftDeadline(
      () => relay<boolean>(scope, { kind: "accepted", id }),
      signal,
      Math.min(WINDOW_DRAFT_RESPONSE_MS, deadline - Date.now()),
    )) return;
    await new Promise<void>(resolve => setTimeout(resolve, 150));
  }
  throw new Error("Draft was not received");
}
