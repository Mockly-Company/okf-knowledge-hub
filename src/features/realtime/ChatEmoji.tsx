import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, MoreHorizontal, SmilePlus } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ChatReaction } from "./model";

export const QUICK_EMOJI_CHOICES = [
  ["👍", "좋아요"], ["🙌", "축하"], ["❤️", "하트"], ["😊", "미소"],
  ["👀", "확인"], ["🎉", "파티"], ["✅", "완료"],
] as const;
const emojiChoices = QUICK_EMOJI_CHOICES;
const emojiNames = new Map<string, string>(emojiChoices);
const categories = [
  [-1, "전체"], [0, "표정"], [1, "사람·손"], [3, "동물·자연"], [4, "음식"],
  [5, "여행·장소"], [6, "활동"], [7, "사물"], [8, "기호"], [9, "깃발"],
] as const;
type EmojiEntry = readonly [emoji: string, name: string, group: number, tags: string, variant: number];
const emojiBatchSize = 96;
const recentEmojiKey = "okhub-chat-recent-emoji-v1";

function loadRecentEmojis(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recentEmojiKey) ?? "[]");
    if (Array.isArray(value)) return value.filter(item => typeof item === "string").slice(0, 8);
  } catch { /* Recent entries are optional. */ }
  return [];
}

function rememberEmoji(emoji: string) {
  try {
    localStorage.setItem(recentEmojiKey, JSON.stringify([emoji, ...loadRecentEmojis().filter(item => item !== emoji)].slice(0, 8)));
  } catch { /* Choosing an emoji must also work without WebView storage. */ }
}

function EmojiCategoryStrip({ selected, onSelect }: { selected: number; onSelect: (id: number) => void }) {
  const scroll = useRef<HTMLDivElement>(null);
  const items = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const [edges, setEdges] = useState({ previous: false, next: false });

  useLayoutEffect(() => {
    const viewport = scroll.current;
    const row = items.current;
    if (!viewport || !row) return;
    function update() {
      if (!viewport || !row) return;
      const hasPrevious = viewport.scrollLeft > 1;
      const hasNext = viewport.scrollWidth - viewport.clientWidth - viewport.scrollLeft > 1;
      // Keep keyboard focus inside the picker when the active arrow disappears.
      if (!hasPrevious && previous.current && document.activeElement === previous.current) {
        (row.firstElementChild as HTMLButtonElement | null)?.focus({ preventScroll: true });
      }
      if (!hasNext && next.current && document.activeElement === next.current) {
        (row.lastElementChild as HTMLButtonElement | null)?.focus({ preventScroll: true });
      }
      setEdges(current => current.previous === hasPrevious && current.next === hasNext
        ? current
        : { previous: hasPrevious, next: hasNext });
    }
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(viewport);
    observer?.observe(row);
    viewport.addEventListener("scroll", update, { passive: true });
    return () => {
      observer?.disconnect();
      viewport.removeEventListener("scroll", update);
    };
  }, []);

  function step(direction: -1 | 1) {
    const viewport = scroll.current;
    if (viewport) viewport.scrollBy({ left: direction * Math.max(32, viewport.clientWidth * 0.8) });
  }

  return (
    <div className="chat-full-emoji__category-strip">
      {edges.previous && <IconButton type="button" ref={previous} label="이전 이모지 분류 보기"
        className="chat-full-emoji__category-arrow" onClick={() => step(-1)}>
        <ChevronLeft aria-hidden="true" strokeWidth={1.75} />
      </IconButton>}
      <div ref={scroll} className="chat-full-emoji__category-scroll">
        <div ref={items} className="chat-full-emoji__categories" role="group" aria-label="이모지 분류">
          {categories.map(([id, label]) => (
            <Button key={id} type="button" variant="ghost" aria-pressed={id === selected}
              onClick={() => onSelect(id)}>{label}</Button>
          ))}
        </div>
      </div>
      {edges.next && <IconButton type="button" ref={next} label="다음 이모지 분류 보기"
        className="chat-full-emoji__category-arrow" onClick={() => step(1)}>
        <ChevronRight aria-hidden="true" strokeWidth={1.75} />
      </IconButton>}
    </div>
  );
}

export function FullEmojiPicker({ onChoose }: { onChoose: (emoji: string) => void }) {
  const [catalog, setCatalog] = useState<EmojiEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState(-1);
  const [limit, setLimit] = useState(emojiBatchSize);
  const [recent] = useState(loadRecentEmojis);
  const [includeVariants, setIncludeVariants] = useState(false);
  const results = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    import("../../../cloudflare/src/chat-emoji-ko.json").then(
      ({ default: rows }) => { if (active) setCatalog(rows as unknown as EmojiEntry[]); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [attempt]);
  const terms = query.normalize("NFKC").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = useMemo(() => {
    const search = query.normalize("NFKC").trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (catalog ?? []).filter(([emoji, name, group, tags, variant]) =>
      (category === -1 || group === category) && (!variant || includeVariants || search.length > 0) &&
      search.every(term => `${emoji} ${name} ${tags}`.normalize("NFKC").toLowerCase().includes(term)),
    );
  }, [catalog, category, includeVariants, query]);
  function resetResults() {
    setLimit(emojiBatchSize);
    if (results.current) results.current.scrollTop = 0;
  }
  function choose(emoji: string) {
    rememberEmoji(emoji);
    onChoose(emoji);
  }
  const renderEmoji = ([emoji, name]: EmojiEntry) => (
    <Button key={emoji} type="button" variant="ghost" className="p-0" title={name} aria-label={name} onClick={() => choose(emoji)}>
      {emoji}
    </Button>
  );
  const recentEntries = recent.flatMap(emoji => {
    const entry = catalog?.find(row => row[0] === emoji);
    return entry ? [entry] : [];
  });
  return (
    <div className="chat-full-emoji">
      <Input type="search" aria-label="이모지 검색" placeholder="이모지 검색" value={query}
        onKeyDown={event => {
          if (event.key !== "ArrowDown" || event.nativeEvent.isComposing) return;
          const firstResult = results.current?.querySelector<HTMLButtonElement>(".chat-full-emoji__grid button");
          if (!firstResult) return;
          event.preventDefault();
          firstResult.focus();
        }}
        onChange={event => {
          setQuery(event.target.value);
          setCategory(-1);
          resetResults();
        }} />
      <EmojiCategoryStrip selected={category} onSelect={id => { setCategory(id); resetResults(); }} />
      <div ref={results} className="chat-full-emoji__results" onScroll={event => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        if (limit >= filtered.length || scrollHeight - scrollTop - clientHeight > 64) return;
        const nextLimit = Math.min(limit + emojiBatchSize, filtered.length);
        setLimit(current => Math.max(current, nextLimit));
      }}>
        {!catalog && !failed && <p role="status">이모지를 불러오는 중…</p>}
        {failed && <Button type="button" variant="ghost" onClick={() => {
          setFailed(false);
          setAttempt(current => current + 1);
        }}>다시 불러오기</Button>}
        {catalog && filtered.length === 0 && <p role="status">검색 결과가 없어요.</p>}
        {!terms.length && category === -1 && recentEntries.length > 0 && (
          <section aria-label="최근 사용">
            <span className="chat-emoji-picker__label">최근 사용</span>
            <div className="chat-full-emoji__grid">{recentEntries.map(renderEmoji)}</div>
          </section>
        )}
        <div className="chat-full-emoji__grid">{filtered.slice(0, limit).map(renderEmoji)}</div>
      </div>
      {!terms.length && (category === -1 || category === 1) && (
        <label className="chat-full-emoji__variants">
          <input type="checkbox" checked={includeVariants}
            onChange={event => { setIncludeVariants(event.target.checked); resetResults(); }} />
          피부색 변형 포함
        </label>
      )}
    </div>
  );
}

export function ChatEmojiPicker({
  placement, label, trigger, onClose, onChoose,
}: {
  placement: "composer" | "quick" | "inline";
  label: string;
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onChoose: (emoji: string) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(placement === "composer");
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
    panel.current?.querySelector<HTMLElement>(full ? 'input[type="search"]' : "button")?.focus({ preventScroll: true });
  }, [full]);
  return createPortal(
    <div
      ref={panel}
      role="group"
      aria-label={label}
      className={`chat-emoji-picker chat-emoji-picker--${placement}${full ? " chat-emoji-picker--full" : ""}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        event.preventDefault();
        onClose();
        trigger.current?.focus();
      }}
    >
      {full ? <FullEmojiPicker onChoose={onChoose} /> : (
        <div className="chat-emoji-picker__choices" role="group" aria-label="빠른 선택">
          {emojiChoices.map(([emoji, name]) => (
            <Button type="button" key={emoji} variant="ghost" aria-label={name} onClick={() => onChoose(emoji)}>
              {emoji}
            </Button>
          ))}
          <IconButton type="button" label="전체 이모지" tooltip className="chat-emoji-picker__all" onClick={() => setFull(true)}>
            <MoreHorizontal aria-hidden="true" strokeWidth={1.75} />
          </IconButton>
        </div>
      )}
    </div>,
    document.body,
  );
}

export function ChatMessageReactions({
  enabled, reactions, setReaction, actions, hideTools = false, onOpenInlinePicker,
}: {
  enabled: boolean;
  reactions: ChatReaction[];
  setReaction: (emoji: string, active: boolean) => Promise<void>;
  actions?: ReactNode;
  hideTools?: boolean;
  onOpenInlinePicker?: () => void;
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
  const showTools = !hideTools && (enabled || Boolean(actions));
  if (!showTools && !hasReactions && !pending && !error) return null;
  return (
    <>
      {showTools && (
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
      {!hideTools && enabled && picker === "quick" && (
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
              tooltip={!onOpenInlinePicker} className="chat-reactions__add"
              aria-expanded={onOpenInlinePicker ? undefined : picker === "inline"}
              onClick={() => {
                if (onOpenInlinePicker) {
                  onOpenInlinePicker();
                  return;
                }
                setPicker((current) => current === "inline" ? null : "inline");
              }}>
              <SmilePlus aria-hidden="true" strokeWidth={1.75} />
            </IconButton>
          )}
          {!onOpenInlinePicker && enabled && hasReactions && picker === "inline" && (
            <ChatEmojiPicker placement="inline" label="이모지로 반응" trigger={inlineTrigger} onClose={close} onChoose={choose} />
          )}
          {pending && <span className="sr-only" role="status">반응을 저장하는 중</span>}
          {error && <span className="chat-reactions__error" role="status">반응을 저장하지 못했어요.</span>}
        </div>
      )}
    </>
  );
}
