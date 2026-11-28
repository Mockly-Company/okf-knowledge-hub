import { Button } from "@/components/ui/button";
import type { SaveOutcome } from "./workspace-save";
export function WorkspaceSaveFeedback({ outcome, busy, onResolve, onClose }: { outcome: SaveOutcome | null; busy: boolean; onResolve(): void; onClose(): void }) {
  if (!outcome) return null;
  if (outcome.status === "saved" && !outcome.localRegistrationPending) return <p role="status" className="workspace-save-success">{outcome.registrationSuperseded ? "저장은 완료됐지만 연결은 현재 상태를 유지했어요." : "저장했어요."}</p>;
  if (outcome.status === "unknown" || outcome.status === "saved") return <div role="status" className="workspace-save-feedback"><p>{outcome.status === "unknown" ? "저장 결과를 확인하지 못했어요." : "변경은 저장됐지만 연결 정보를 갱신하지 못했어요."}</p><div><Button variant="secondary" disabled={busy} onClick={onClose}>닫기</Button><Button loading={busy} onClick={onResolve}>{outcome.status === "unknown" ? "결과 확인" : "연결 다시 시도"}</Button></div></div>;
  return <p role="alert">{outcome.message}</p>;
}
