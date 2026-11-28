import { useEffect, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryRouter, useLocation } from "react-router-dom";
import { GuardedNavLink, NavigationGuardProvider, useNavigationGuard } from "./NavigationGuard";
afterEach(cleanup);
function Harness() {
  const guard = useNavigationGuard(), location = useLocation();
  const [pending, setPending] = useState<(() => void) | null>(null);
  useEffect(() => guard.register(action => setPending(() => action)), [guard]);
  return <><GuardedNavLink to="/home">홈</GuardedNavLink><output aria-label="location">{location.pathname}</output>{pending && <div><button onClick={() => setPending(null)}>계속 편집</button><button onClick={() => { const action = pending; setPending(null); action(); }}>버리기</button></div>}</>;
}
describe("app navigation guard", () => {
  it("defers app navigation until unsaved changes are explicitly discarded", () => {
    render(<MemoryRouter initialEntries={["/settings"]}><NavigationGuardProvider><Harness /></NavigationGuardProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole("link", { name: "홈" }));
    expect(screen.getByLabelText("location")).toHaveTextContent("/settings");
    fireEvent.click(screen.getByRole("button", { name: "계속 편집" }));
    expect(screen.getByLabelText("location")).toHaveTextContent("/settings");
    fireEvent.click(screen.getByRole("link", { name: "홈" }));
    fireEvent.click(screen.getByRole("button", { name: "버리기" }));
    expect(screen.getByLabelText("location")).toHaveTextContent("/home");
  });
});
