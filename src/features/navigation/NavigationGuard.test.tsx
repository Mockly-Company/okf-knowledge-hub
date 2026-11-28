import { useEffect, useState } from "react";
import { cleanup, fireEvent, render, screen,waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryRouter, useLocation, useNavigate,createMemoryRouter,RouterProvider } from "react-router-dom";
import { GuardedNavLink, NavigationGuardProvider, useNavigationGuard } from "./NavigationGuard";
afterEach(cleanup);
function Harness() {
  const guard = useNavigationGuard(), location = useLocation(),navigate=useNavigate();
  const [pending, setPending] = useState<{proceed():void;cancel?():void} | null>(null);
  useEffect(() => guard.register((proceed,cancel) => setPending({proceed,cancel})), [guard]);
  return <><button onClick={()=>navigate(-1)}>뒤로</button><GuardedNavLink to="/home">홈</GuardedNavLink><output aria-label="location">{location.pathname}</output>{pending && <div><button onClick={() => {pending.cancel?.();setPending(null);}}>계속 편집</button><button onClick={() => { const action = pending; setPending(null); action.proceed(); }}>버리기</button></div>}</>;
}
describe("app navigation guard", () => {
  it("also blocks history back and can cancel or proceed it",async()=>{
    const router=createMemoryRouter([{path:"*",element:<NavigationGuardProvider><Harness/></NavigationGuardProvider>}],{initialEntries:["/home","/settings"],initialIndex:1});
    render(<RouterProvider router={router}/>);
    fireEvent.click(screen.getByRole("button",{name:"뒤로"}));
    expect(screen.getByLabelText("location")).toHaveTextContent("/settings");
    fireEvent.click(await screen.findByRole("button",{name:"계속 편집"}));
    expect(screen.getByLabelText("location")).toHaveTextContent("/settings");
    fireEvent.click(screen.getByRole("button",{name:"뒤로"}));fireEvent.click(await screen.findByRole("button",{name:"버리기"}));
    await waitFor(()=>expect(screen.getByLabelText("location")).toHaveTextContent("/home"));router.dispose();
  });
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
