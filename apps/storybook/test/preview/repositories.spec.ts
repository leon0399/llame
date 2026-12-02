import { expect, test, type Locator } from "playwright/test";

const previews = [
  { id: "repositories-checkout-tree--live-tree", content: "feature-live" },
  { id: "pages-repositories--owned-catalog", content: "Unlinked repository" },
];

for (const preview of previews) {
  test(`static preview renders ${preview.id}`, async ({ page }) => {
    const errors: Array<string> = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`/iframe.html?id=${preview.id}&viewMode=story`);
    await expect(
      page.getByText(preview.content, { exact: true }),
    ).toBeVisible();
    await expect(page.locator("#error-message")).not.toBeVisible();
    expect(errors).toEqual([]);
  });
}

async function expectAnchored(menu: Locator, trigger: Locator) {
  await expect(menu).toBeVisible();
  await expect
    .poll(async () => {
      const popup = await menu.boundingBox();
      const anchor = await trigger.boundingBox();

      if (popup === null || anchor === null) return Infinity;

      return Math.max(
        Math.abs(popup.x + popup.width - anchor.x - anchor.width),
        Math.abs(popup.y - anchor.y - anchor.height - 4),
      );
    })
    .toBeLessThanOrEqual(8);
}

for (const view of [
  { name: "desktop", width: 1280, height: 900, theme: "light" },
  { name: "mobile", width: 390, height: 844, theme: "light" },
  { name: "dark", width: 1280, height: 900, theme: "dark" },
]) {
  test(`checkout controls and menus align in ${view.name}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: view.width, height: view.height });
    await page.goto(
      `/iframe.html?id=repositories-checkout-tree--live-tree&viewMode=story&globals=theme:${view.theme}`,
    );
    await expect(page.getByText("feature-live", { exact: true })).toBeVisible();

    if (view.theme === "dark")
      await expect(page.locator("html")).toHaveClass(/dark/);

    const row = page.getByRole("group", {
      name: "Checkout machine://host/worktrees/feature",
      exact: true,
    });

    const actions = row.getByRole("button", {
      name: "Actions for machine://host/worktrees/feature",
    });

    // One control per row: copying and the Chats live in its menu.
    await expect(row.getByRole("button")).toHaveCount(1);
    // A narrow row drops the short hash; the menu's Copy still gives it.
    const hash = row.getByText("bbbbbbb", { exact: true });

    if (view.width >= 1280) await expect(hash).toBeVisible();
    else await expect(hash).toBeHidden();
    await expect(row.getByText("Prunable", { exact: true })).toHaveCount(0);

    const primary = page.getByRole("button", {
      name: "Actions for machine://host/repos/main",
    });

    const [a, main, line] = await Promise.all([
      actions.boundingBox(),
      primary.boundingBox(),
      row.boundingBox(),
    ]);

    if (a === null || main === null || line === null)
      throw new Error("Checkout controls are not rendered.");
    // Controls share the row's vertical center and one right edge.
    expect(
      Math.abs(a.y + a.height / 2 - line.y - line.height / 2),
    ).toBeLessThanOrEqual(1);
    expect(Math.abs(a.x + a.width - main.x - main.width)).toBeLessThanOrEqual(
      1,
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await actions.click();
    await expectAnchored(page.getByRole("menu"), actions);
    await page.getByRole("menuitem", { name: "Copy" }).click();
    await expect(page.getByRole("menuitem", { name: "Path" })).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "Commit hash", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(actions).toBeFocused();
  });
}

test("Project repository menus stay anchored to their own controls", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=app-chat-projects-id-project-repository-sheet--overview&viewMode=story",
  );
  const sheet = page.getByRole("dialog", { name: "stead", exact: true });

  // The story's play opens and closes a worktree menu; the worktree row
  // marks the sheet as rendered.
  await expect(
    sheet.getByText("stead/clear-field-0192", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);

  const more = sheet.getByRole("button", {
    name: "More actions for stead",
    exact: true,
  });

  await more.click();
  await expectAnchored(page.getByRole("menu"), more);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).not.toBeVisible();
  await expect(more).toBeFocused();
  const policy = sheet.getByRole("combobox", { name: "Worktrees" });
  await policy.click();
  await expectAnchored(page.getByRole("listbox"), policy);
});
