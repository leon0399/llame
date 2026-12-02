import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readyComposer } from "../../support/composer";
import { expect, hasStableId, test } from "../../support/fixtures";

const apiUrl =
  process.env.NEXT_PUBLIC_API_URL ??
  `http://localhost:${process.env.E2E_API_PORT ?? "4301"}`;

type FixtureCheckout = {
  id: string;
  repositoryId: string;
  path: string;
  kind: string;
};

function isCheckout(value: unknown): value is FixtureCheckout {
  return (
    hasStableId(value) &&
    "repositoryId" in value &&
    typeof value.repositoryId === "string" &&
    "path" in value &&
    typeof value.path === "string" &&
    "kind" in value &&
    typeof value.kind === "string"
  );
}

function isHoldStatus(value: unknown): value is { arrived: boolean } {
  return (
    value !== null &&
    typeof value === "object" &&
    "arrived" in value &&
    typeof value.arrived === "boolean"
  );
}

function createClone() {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "llame-e2e-catalog-"),
  );

  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd: directory, stdio: "ignore" });

  git("init", "-b", "main");
  git("config", "user.email", "e2e@llame.test");
  git("config", "user.name", "llame e2e");
  fs.writeFileSync(path.join(directory, "README.md"), "Catalog fixture\n");
  git("add", "README.md");
  git("commit", "-m", "Initial commit");
  git(
    "remote",
    "add",
    "origin",
    `https://example.test/catalog/${randomUUID()}.git`,
  );

  return directory;
}

test("the catalog refuses force removal during a live Run and hides foreign checkouts", async ({
  page,
  request,
  account,
  freshAccount,
}) => {
  test.setTimeout(90_000);
  const headers = { Authorization: `Bearer ${account.token}` };

  const registered = await request.post(`${apiUrl}/api/v1/checkouts`, {
    headers,
    data: { path: createClone() },
  });

  expect(registered.ok()).toBe(true);
  const main: unknown = await registered.json();

  if (!isCheckout(main))
    throw new Error("Registration did not return a checkout.");

  const created = await request.post(`${apiUrl}/api/v1/projects`, {
    headers,
    data: { name: `Catalog ${randomUUID()}` },
  });

  expect(created.ok()).toBe(true);
  const project: unknown = await created.json();

  if (!hasStableId(project))
    throw new Error("Project creation returned no ID.");

  const linked = await request.post(
    `${apiUrl}/api/v1/projects/${project.id}/repositories`,
    {
      headers,
      data: {
        repositoryId: main.repositoryId,
        alias: "catalog",
        isPrimary: true,
      },
    },
  );

  expect(linked.ok()).toBe(true);
  const token = `catalog-${randomUUID()}`;
  const hold = `http://localhost:${process.env.E2E_MODEL_PORT ?? "4303"}/hold/${token}`;

  try {
    await page.goto(`/projects/${project.id}`);
    await page.getByRole("button", { name: /^Mode, / }).click();
    await page.getByRole("menuitemradio", { name: /^A new worktree/ }).click();
    await (
      await readyComposer(page)
    ).fill(`HOLD:${token} keep the worktree active`);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect
      .poll(
        async () => {
          const response = await fetch(hold);
          const status: unknown = await response.json();

          return isHoldStatus(status) && status.arrived;
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    const listed = await request.get(
      `${apiUrl}/api/v1/checkouts?repositoryId=${main.repositoryId}`,
      { headers },
    );

    expect(listed.ok()).toBe(true);
    const rows: unknown = await listed.json();

    if (!Array.isArray(rows)) throw new Error("Checkout list is not an array.");

    const worktree = rows
      .filter(isCheckout)
      .find((row) => row.kind === "worktree");

    if (worktree === undefined)
      throw new Error("The Chat did not create a worktree.");

    const foreign = await request.get(
      `${apiUrl}/api/v1/checkouts/${main.id}/worktrees`,
      {
        headers: { Authorization: `Bearer ${freshAccount.token}` },
      },
    );

    expect(foreign.status()).toBe(404);

    // Force over the API: a live Run refuses it like an ordinary removal.
    const forced = await request.delete(
      `${apiUrl}/api/v1/checkouts/${worktree.id}/worktree?force=true`,
      { headers },
    );

    expect(forced.status()).toBe(409);
    await page.goto("/repositories");

    // Each clone reads its worktrees on mount; there is nothing to expand.
    const actions = page.getByRole("button", {
      name: `Actions for ${worktree.path}`,
    });

    await expect(actions).toBeVisible();
    await actions.click();
    await page.getByRole("menuitem", { name: "Remove worktree" }).click();

    const dialog = page.getByRole("alertdialog", {
      name: "Remove worktree?",
    });

    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();

    const refused = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        response.url().includes(`/checkouts/${worktree.id}/worktree`),
    );

    await dialog.getByRole("button", { name: "Remove" }).click();
    const response = await refused;

    expect(response.status()).toBe(409);
    expect(new URL(response.url()).searchParams.has("force")).toBe(false);
    // Active use is not local work: the refusal is a toast and no force
    // step is offered.
    await expect(
      page.getByText("The worktree is in use by an active Run or job."),
    ).toBeVisible();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  } finally {
    const released = await fetch(`${hold}/release`, { method: "POST" });
    expect(released.ok).toBe(true);
  }
});
