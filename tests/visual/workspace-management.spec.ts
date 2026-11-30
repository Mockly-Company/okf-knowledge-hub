import {test,expect} from "@playwright/test";
test.use({launchOptions:{args:["--password-store=basic","--use-mock-keychain"]}});
for(const width of [390,1024,1440]){
  test(`new workspace connection at ${width}px`,async({page})=>{
    await page.setViewportSize({width,height:1000});await page.goto("/iframe.html?id=workspace-management-product--new-workspace&viewMode=story");
    await page.getByRole("button",{name:"저장소에서 가져오기",exact:true}).click();let dialog=page.getByRole("dialog");await dialog.getByRole("button",{name:"example-team/knowledge",exact:true}).click();
    await dialog.getByRole("textbox",{name:"워크스페이스 이름",exact:true}).fill("Product Team");await dialog.getByRole("button",{name:"다음",exact:true}).click();
    const repository=page.getByRole("checkbox",{name:"example-team/knowledge",exact:true});await expect(repository).not.toBeChecked();await repository.check();await page.getByRole("button",{name:"다음",exact:true}).click();
    await expect(page.getByRole("checkbox",{name:"문서",exact:true})).not.toBeChecked();await expect(page.getByRole("checkbox",{name:"코드",exact:true})).not.toBeChecked();await page.getByRole("checkbox",{name:"문서",exact:true}).check();await expect(page.getByRole("button",{name:"다음",exact:true})).toBeEnabled();await page.getByRole("button",{name:"다음",exact:true}).click();
    await expect(page.getByRole("heading",{level:2,name:"프로젝트 보드 선택"})).toBeVisible();await expect(page.getByRole("button",{name:"다음",exact:true})).toBeEnabled();await page.getByRole("button",{name:"다음",exact:true}).click();
    await expect(page.getByRole("heading",{level:2,name:"확인",exact:true})).toBeVisible();const connect=page.getByRole("button",{name:"연결",exact:true});await expect(connect).toBeVisible();await connect.scrollIntoViewIfNeeded();
    await page.screenshot({path:`/private/tmp/okhub-workspace-continuation-20261129/workspace-new-confirm-${width}.png`,fullPage:true});await connect.click();await expect(page.getByRole("heading",{level:2,name:"Product Team"})).toBeVisible();await expect(page.getByText("연결했어요.",{exact:true})).toBeVisible();
  });
  for(const kind of ["repositories","boards"]){
    for(const [variant,count] of [["empty",0],["five",5],["many",12]] as const){
      test(`${kind} ${count} rows at ${width}px`,async({page})=>{
        await page.setViewportSize({width,height:1000});await page.goto(`/iframe.html?id=workspace-configuration-parts--${kind}-${variant}&viewMode=story`);
        await expect(page.getByRole("heading",{level:1,name:kind==="repositories"?"저장소 선택":"프로젝트 보드 선택"})).toBeVisible();
        if(count===0)await expect(page.getByText(kind==="repositories"?"선택할 저장소가 없어요.":"선택할 보드가 없어요.",{exact:true})).toBeVisible();
        await expect(page.locator(".workspace-picker-list > li")).toHaveCount(count);
        if(kind==="boards"||count>0)await expect(page.getByRole("button",{name:"다음",exact:true})).toBeEnabled();
        const rows=await page.locator(".workspace-picker-list > li").evaluateAll(elements=>elements.map(element=>element.getBoundingClientRect().height));for(const height of rows)expect(height).toBe(48);
        const footer=page.locator(".workspace-picker-footer"),before=(await footer.boundingBox())!.y;
        await page.locator(".workspace-picker-scroll").evaluate(element=>{element.scrollTop=element.scrollHeight;});expect((await footer.boundingBox())!.y).toBe(before);expect((await footer.boundingBox())!.y+(await footer.boundingBox())!.height).toBeLessThanOrEqual(1000);
        await page.screenshot({path:`/private/tmp/okhub-workspace-continuation-20261129/workspace-${kind}-${count}-${width}.png`,fullPage:true});
      });
    }
  }
  test(`workspace edits stay aligned and unclipped at ${width}px`,async({page})=>{
    await page.setViewportSize({width,height:1000});
    await page.goto("/iframe.html?id=workspace-management-product--connected&viewMode=story");
    await page.getByRole("button",{name:"Example workspace",exact:true}).click();
    await page.getByRole("button",{name:"example-team/knowledge 편집",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"저장소 편집"});await expect(dialog.getByRole("checkbox",{name:"docs",exact:true})).toBeVisible();
    await page.waitForTimeout(250);
    const before=await dialog.boundingBox();expect(before!.x).toBeGreaterThanOrEqual(0);expect(before!.y).toBeGreaterThanOrEqual(0);expect(before!.x+before!.width).toBeLessThanOrEqual(width);expect(before!.y+before!.height).toBeLessThanOrEqual(1000);
    await dialog.getByRole("checkbox",{name:"코드",exact:true}).check();
    await dialog.getByRole("checkbox",{name:"문서",exact:true}).uncheck();expect((await dialog.boundingBox())!.height).toBe(before!.height);
    await dialog.getByRole("checkbox",{name:"문서",exact:true}).check();
    await dialog.getByRole("button",{name:"docs 펼치기",exact:true}).click();
    const scroll=dialog.locator(".workspace-folder-viewport"),apply=dialog.getByRole("button",{name:"적용",exact:true});
    const footerY=(await apply.boundingBox())!.y;
    await scroll.evaluate(element=>{element.scrollTop=element.scrollHeight;});expect((await apply.boundingBox())!.y).toBe(footerY);
    await page.screenshot({path:`/private/tmp/okhub-workspace-continuation-20261129/workspace-folder-${width}.png`,fullPage:true});
    await apply.click();await expect(dialog).toBeHidden();
    await expect(page.getByRole("button",{name:"example-team/knowledge 편집",exact:true})).toBeFocused();
    await page.getByRole("button",{name:"보드 편집",exact:true}).click();
    const boards=page.getByRole("dialog",{name:"프로젝트 보드 편집"});
    await boards.getByRole("checkbox",{name:"배포 준비 · example-team #3",exact:true}).check();
    await boards.getByRole("button",{name:"배포 준비 기본으로 설정",exact:true}).click();await boards.getByRole("button",{name:"적용",exact:true}).click();
    const measurements=await page.locator(".workspace-edit-row").evaluateAll(rows=>rows.map(row=>({title:row.closest("section")!.querySelector("h2")!.getBoundingClientRect().left,name:row.querySelector(".workspace-management-identity")!.getBoundingClientRect().left,mark:row.querySelector(".workspace-change-mark")!.getBoundingClientRect().left,right:row.getBoundingClientRect().right})));
    for(const row of measurements){expect(row.name).toBe(row.title);expect(row.mark).toBe(measurements[0].mark);expect(row.right).toBeLessThanOrEqual(width);}
    await page.getByRole("button",{name:"변경 저장",exact:true}).click();const review=page.getByRole("dialog",{name:"변경 내용 확인"});await expect(review).toBeVisible();await page.waitForTimeout(250);
    const box=await review.boundingBox();expect(box!.y).toBeGreaterThanOrEqual(0);expect(box!.y+box!.height).toBeLessThanOrEqual(1000);
    await page.screenshot({path:`/private/tmp/okhub-workspace-continuation-20261129/workspace-review-${width}.png`,fullPage:true});
    await review.getByRole("button",{name:"저장",exact:true}).click();await expect(page.getByText("저장했어요.",{exact:true})).toBeVisible();
  });
}
test("source replacement and local disconnect stay inside the app",async({page})=>{
  await page.goto("/iframe.html?id=workspace-management-product--connected&viewMode=story");await page.getByRole("button",{name:"Example workspace",exact:true}).click();
  await page.getByRole("button",{name:"워크스페이스 메뉴",exact:true}).click();await page.getByRole("menuitem",{name:"설정 저장소 변경",exact:true}).click();
  let dialog=page.getByRole("dialog",{name:"설정 저장소 변경"});await dialog.getByRole("button",{name:"example-team/knowledge",exact:true}).click();await expect(dialog.getByRole("button",{name:"변경",exact:true})).toBeEnabled();
  await page.screenshot({path:"/private/tmp/okhub-workspace-continuation-20261129/workspace-source-confirm.png",fullPage:true});await dialog.getByRole("button",{name:"변경",exact:true}).click();await expect(dialog).toBeHidden();
  await page.getByRole("button",{name:"워크스페이스 메뉴",exact:true}).click();await page.getByRole("menuitem",{name:"연결 해제",exact:true}).click();dialog=page.getByRole("dialog",{name:"연결을 해제할까요?",exact:true});await dialog.getByRole("button",{name:"연결 해제",exact:true}).click();await expect(page.getByText("등록된 워크스페이스가 없어요.",{exact:true})).toBeVisible();
});
