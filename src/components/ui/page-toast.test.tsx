import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PageToast, usePageToast } from "./page-toast";

function Preview() {
  const { toast, setToast } = usePageToast();
  return <><button onClick={() => setToast({tone:"success",text:"저장했어요."})}>저장</button><PageToast toast={toast}/></>;
}

afterEach(() => { cleanup(); vi.useRealTimers(); });

it("announces a transient result without a close button or moving focus", () => {
  vi.useFakeTimers();
  render(<Preview />);
  const save = screen.getByRole("button", {name:"저장"});
  save.focus();
  fireEvent.click(save);
  expect(screen.getByRole("status")).toHaveTextContent("저장했어요.");
  expect(screen.getAllByRole("button")).toEqual([save]);
  expect(save).toHaveFocus();
  act(() => vi.advanceTimersByTime(5000));
  expect(screen.queryByRole("status")).toBeNull();
  expect(save).toHaveFocus();
});
