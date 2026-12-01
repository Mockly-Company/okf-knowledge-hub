import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { CircleAlert, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageToast, usePageToast } from "@/components/ui/page-toast";
import { docsPullKey, DocsSyncRetryContext, type DocsPullState, type RetryDocsSync } from "@/features/docs-repository/useDocsRepositorySync";

export const PULL_SKIPPED_NOTICE = "작업 중인 변경이 있어 최신 내용을 받지 않았습니다.";

/** 마지막 받기를 건너뛰었으면 알린다. 결과는 useDocsRepositorySync가 채운다. */
export function DocsPullNotice({ retry }: { retry?: RetryDocsSync } = {}) {
  const retryFromContext = useContext(DocsSyncRetryContext);
  const sync = retry ?? retryFromContext;
  const { toast, setToast } = usePageToast();
  const state = useQuery<DocsPullState>({
    queryKey: docsPullKey,
    queryFn: () => ({ outcome: null, pending: false }),
    enabled: false,
  }).data;
  const outcome = state?.outcome;
  if (!sync && !outcome) return null;
  const stale = outcome === "failed";
  const skipped = outcome?.startsWith("skipped");
  const skippedLabel = outcome === "skipped_not_on_default_branch"
    ? "기본 브랜치에서만 동기화할 수 있어요."
    : outcome === "skipped_diverged" ? "저장소 변경을 먼저 정리해 주세요." : PULL_SKIPPED_NOTICE;
  return (
    <div className="documents-sync-controls">
      {(stale || skipped) && <span className="documents-sync-status" role="status">
        <CircleAlert aria-hidden="true" />
        <span>{stale ? "이전 버전 표시 중" : skippedLabel}</span>
      </span>}
      {sync && <Button variant="secondary" type="button" className="documents-sync-button" disabled={state?.pending} onClick={async () => {
        const result = await sync();
        if (result === "succeeded") {
          setToast({ tone: "success", text: "문서 동기화 요청을 처리했어요." });
        } else if (result === "failed") {
          setToast({ tone: "error", text: "문서를 동기화하지 못했어요." });
        }
      }}>
        <RefreshCw aria-hidden="true"/>{state?.pending ? "동기화 중…" : stale ? "다시 시도" : "동기화"}
      </Button>}
      <PageToast toast={toast} />
    </div>
  );
}
