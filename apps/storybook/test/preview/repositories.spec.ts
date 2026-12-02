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

    const copy = row.getByRole("button", { name: "Copy path or locator" });

    await expect(copy).toHaveCount(1);
    // Copy, Chats and Actions: no other control joins the row.
    await expect(row.getByRole("button")).toHaveCount(3);
    // A narrow row drops the short hash; the copy menu below still gives it.
    const hash = row.getByText("bbbbbbb", { exact: true });

    if (view.width >= 1280) await expect(hash).toBeVisible();
    else await expect(hash).toBeHidden();
    await expect(row.getByText("Prunable", { exact: true })).toHaveCount(0);

    const primary = page.getByRole("button", {
      name: "Actions for machine://host/repos/main",
    });

    const disclosure = page.getByRole("button", {
      name: "Collapse worktrees for machine://host/repos/main",
    });

    const [a, c, main, expand] = await Promise.all([
      actions.boundingBox(),
      copy.boundingBox(),
      primary.boundingBox(),
      disclosure.boundingBox(),
    ]);

    if (a === null || c === null || main === null || expand === null)
      throw new Error("Checkout controls are not rendered.");
    expect(
      Math.abs(main.y + main.height / 2 - expand.y - expand.height / 2),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(a.y + a.height / 2 - c.y - c.height / 2),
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
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).not.toBeVisible();
    await expect(actions).toBeFocused();
    await copy.click();
    await expect(
      page.getByRole("menuitem", { name: "Path on host" }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "Full commit hash", exact: true }),
    ).toBeVisible();
    await expectAnchored(page.getByRole("menu"), copy);
  });
}

test("Project repository menus stay anchored to their own controls", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=app-chat-projects-id-project-repository-sheet--overview&viewMode=story",
  );
  const sheet = page.getByRole("dialog", { name: "llame", exact: true });

  // The story ends with the Chats menu open; its Lease item marks the play
  // as done. Close it so the sheet's own menus are tested alone.
  await expect(
    page
      .getByRole("menuitem", { name: /^Chat chat-1/ })
      .getByText("Lease", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).not.toBeVisible();

  const more = sheet.getByRole("button", {
    name: "More actions for llame",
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
