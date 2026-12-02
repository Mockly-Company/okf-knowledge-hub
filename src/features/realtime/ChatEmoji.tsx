import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { SmilePlus } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import type { ChatReaction } from "./model";

const emojiChoices = [
  ["👍", "좋아요"], ["🙌", "축하"], ["❤️", "하트"], ["😊", "미소"],
  ["👀", "확인"], ["🎉", "파티"], ["✅", "완료"],
] as const;
const emojiNames = new Map<string, string>(emojiChoices);
export function ChatEmojiPicker({
  placement, label, trigger, onClose, onChoose,
}: {
  placement: "quick" | "inline";
  label: string;
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onChoose: (emoji: string) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = panel.current;
    const position = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!el || !anchor) return;
      const gap = 6;
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      const x = placement === "inline" ? anchor.left : anchor.right - width;
      const above = anchor.top - height - gap;
      const below = anchor.bottom + gap;
      el.style.left = `${Math.max(gap, Math.min(x, window.innerWidth - width - gap))}px`;
      el.style.top = `${Math.max(gap, Math.min(above >= gap ? above : below, window.innerHeight - height - gap))}px`;
    };
    position();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    if (el) resize?.observe(el);
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !el?.contains(event.target) && !trigger.current?.contains(event.target)) onClose();
    };
    document.addEventListener("pointerdown", dismiss);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      resize?.disconnect();
      document.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [onClose, placement, trigger]);
  useLayoutEffect(() => {
    panel.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, []);
  return createPortal(
    <div
      ref={panel}
      role="group"
      aria-label={label}
      className={`chat-emoji-picker chat-emoji-picker--${placement}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        event.preventDefault();
        onClose();
        trigger.current?.focus();
      }}
    >
      {(
        <div className="chat-emoji-picker__choices" role="group" aria-label="빠른 선택">
          {emojiChoices.map(([emoji, name]) => (
            <Button type="button" key={emoji} variant="ghost" aria-label={name} onClick={() => onChoose(emoji)}>
              {emoji}
            </Button>
          ))}
        </div>
      )}
    </div>,
    document.body,
  );
}

export function ChatMessageReactions({
  enabled, reactions, setReaction, actions,
}: {
  enabled: boolean;
  reactions: ChatReaction[];
  setReaction: (emoji: string, active: boolean) => Promise<void>;
  actions?: ReactNode;
}) {
  const quickTrigger = useRef<HTMLButtonElement>(null);
  const inlineTrigger = useRef<HTMLButtonElement>(null);
  const [picker, setPicker] = useState<"inline" | "quick" | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const hasReactions = reactions.length > 0;
  const busy = useRef(false);
  const close = useRef(() => setPicker(null)).current;
  async function toggle(emoji: string) {
    if (!enabled || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(false);
    try {
      await setReaction(emoji, !reactions.find((entry) => entry.emoji === emoji)?.reactedByMe);
    } catch {
      setError(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  function choose(emoji: string) {
    (picker === "quick" ? quickTrigger : inlineTrigger).current?.focus();
    close();
    void toggle(emoji);
  }
  if (!enabled && !hasReactions && !actions) return null;
  return (
    <>
      {(enabled || actions) && (
        <div className="chat-message__tools">
          {enabled && (
            <IconButton type="button" ref={quickTrigger} label="빠른 반응 추가"
              tooltip className="chat-reactions__quick" aria-expanded={picker === "quick"}
              data-first-reaction={!hasReactions || undefined}
              onClick={() => setPicker((current) => current === "quick" ? null : "quick")}>
              <SmilePlus aria-hidden="true" strokeWidth={1.75} />
            </IconButton>
          )}
          {actions}
        </div>
      )}
      {enabled && picker === "quick" && (
        <ChatEmojiPicker placement="quick" label="이모지로 반응" trigger={quickTrigger} onClose={close} onChoose={choose} />
      )}
      {(hasReactions || pending || error) && (
        <div className="chat-reactions" aria-label="메시지 반응">
          {reactions.map(({ emoji, count, reactedByMe }) => (
            <Button key={emoji} type="button" variant="secondary" className="chat-reactions__chip"
              aria-label={`${emojiNames.get(emoji) ?? emoji} 반응 ${count}개`} aria-pressed={reactedByMe}
              disabled={!enabled} onClick={() => void toggle(emoji)}>
              {emoji} {count}
            </Button>
          ))}
          {enabled && hasReactions && (
            <IconButton type="button" ref={inlineTrigger} label="반응 추가"
              tooltip className="chat-reactions__add" aria-expanded={picker === "inline"}
              onClick={() => setPicker((current) => current === "inline" ? null : "inline")}>
              <SmilePlus aria-hidden="true" strokeWidth={1.75} />
            </IconButton>
          )}
          {enabled && hasReactions && picker === "inline" && (
            <ChatEmojiPicker placement="inline" label="이모지로 반응" trigger={inlineTrigger} onClose={close} onChoose={choose} />
          )}
          {pending && <span className="sr-only" role="status">반응을 저장하는 중</span>}
          {error && <span className="chat-reactions__error" role="status">반응을 저장하지 못했어요.</span>}
        </div>
      )}
    </>
  );
}
