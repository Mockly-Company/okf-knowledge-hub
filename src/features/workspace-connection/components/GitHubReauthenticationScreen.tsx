import { ExternalLink, LogIn } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { useWorkspaceConnection } from "../WorkspaceConnectionProvider";
import { DeviceCodeCopy } from "./DeviceCodeCopy";

export function GitHubReauthenticationScreen() {
  const { account, startLogin, cancelLogin, openVerificationUrl } = useWorkspaceConnection();
  const heading = useRef<HTMLHeadingElement>(null);
  const screen = useRef<HTMLElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const [browserError, setBrowserError] = useState(false);
  const waiting = account.status === "waiting_for_user";
  const starting = account.status === "login_beginning";

  useLayoutEffect(() => {
    // Dialogs and menus may be rendered directly under body, outside the hidden route.
    const surface = screen.current;
    if (!surface) return;
    const previous = new Map<HTMLElement, { display: string; priority: string; inert: boolean }>();
    const concealBackground = () => {
      for (const child of document.body.children) {
        if (!(child instanceof HTMLElement) || child === surface || previous.has(child)) continue;
        previous.set(child, {
          display: child.style.getPropertyValue("display"),
          priority: child.style.getPropertyPriority("display"),
          inert: child.inert,
        });
        child.inert = true;
        child.style.setProperty("display", "none", "important");
      }
    };
    concealBackground();
    const observer = new MutationObserver(concealBackground);
    observer.observe(document.body, { childList: true });
    const originalTitle = document.title;
    document.title = "OkHub · GitHub에 다시 로그인";
    return () => {
      observer.disconnect();
      for (const [child, properties] of previous) {
        child.style.setProperty("display", properties.display, properties.priority);
        child.inert = properties.inert;
      }
      if (document.title === "OkHub · GitHub에 다시 로그인") document.title = originalTitle;
    };
  }, []);

  useEffect(() => {
    if (account.error) retry.current?.focus();
    else heading.current?.focus();
  }, [account.status, account.error]);

  return createPortal(
    <main ref={screen} className="github-reauthentication" aria-labelledby="github-reauthentication-title">
      <div className="github-reauthentication__brand">OkHub</div>
      <div className="github-reauthentication__body">
        <span className="github-reauthentication__icon"><LogIn aria-hidden="true" strokeWidth={1.75} /></span>
        <div className="github-reauthentication__copy">
          <h1 ref={heading} tabIndex={-1} id="github-reauthentication-title">
            {waiting ? "브라우저에서 로그인하세요" : "GitHub에 다시 로그인"}
          </h1>
          <p>{waiting ? "GitHub 인증 페이지에 아래 코드를 입력하세요." : "GitHub 로그인 기간이 끝났어요."}</p>
        </div>
        {waiting && <DeviceCodeCopy code={account.authorization.userCode} />}
        {(account.error || (waiting && browserError)) && (
          <p role="alert" className="github-reauthentication__error">
            {waiting ? "브라우저를 열지 못했어요. 다시 시도해 주세요." : "로그인하지 못했어요. 다시 시도해 주세요."}
          </p>
        )}
        <div className="github-reauthentication__actions">
          {waiting ? (
            <>
              <Button type="button" onClick={() => {
                setBrowserError(false);
                void openVerificationUrl(account.authorization.verificationUri).catch(() => setBrowserError(true));
              }}>
                GitHub 인증 페이지 열기 <ExternalLink aria-hidden="true" strokeWidth={1.75} />
              </Button>
              <Button type="button" variant="secondary" onClick={() => {
                // The provider returns to the retry screen even if cancellation fails.
                void cancelLogin().catch(() => undefined);
              }}>취소</Button>
            </>
          ) : (
            <Button type="button" ref={retry} disabled={starting} onClick={() => {
              setBrowserError(false);
              void startLogin();
            }}>{starting ? "로그인 준비 중" : "다시 로그인"}</Button>
          )}
        </div>
      </div>
    </main>,
    document.body,
  );
}
