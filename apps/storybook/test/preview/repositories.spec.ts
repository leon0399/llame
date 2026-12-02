import { expect, test } from "playwright/test";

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
