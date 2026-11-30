import { expect, test } from "@playwright/test";

test("sidebar constrains nested names and uses a subtle vertical scrollbar", async ({ page }) => {
  await page.goto("/iframe.html?id=patterns-appsidebar--tree-expanded&viewMode=story");
  const sidebar = page.locator(".app-sidebar");
  await expect(sidebar.getByRole("treeitem", { name: "지도 검색 API 계약" })).toBeVisible();
  const row = sidebar.getByRole("treeitem", { name: "지도 검색 API 계약" });
  // Stress the real tree layout with an unbroken name, without changing selection handlers.
  await row.locator(".document-tree__label").evaluate(element => {
    element.textContent = "매우긴문서제목".repeat(40);
  });
  const dimensions = await sidebar.evaluate(element => {
    const scroll = element.querySelector(".app-sidebar__documents")!;
    const label = element.querySelector(".document-tree__item--selected .document-tree__label")!;
    return {
      width: element.getBoundingClientRect().width,
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
      overflowX: getComputedStyle(scroll).overflowX,
      scrollbarWidth: getComputedStyle(scroll).scrollbarWidth,
      ellipsis: getComputedStyle(label).textOverflow,
      labelWidth: label.clientWidth,
      contentWidth: label.scrollWidth,
    };
  });
  expect(dimensions.width).toBe(264);
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  expect(dimensions.overflowX).toBe("hidden");
  expect(dimensions.scrollbarWidth).toBe("thin");
  expect(dimensions.ellipsis).toBe("ellipsis");
  expect(dimensions.contentWidth).toBeGreaterThan(dimensions.labelWidth);
});
