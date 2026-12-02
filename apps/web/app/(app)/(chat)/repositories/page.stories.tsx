import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { SidebarProvider } from "@workspace/ui/components/sidebar";
import type { RepositoryListResponse } from "@/lib/api/generated/models";
import RepositoriesPage from "./page";
import {
  api,
  clearFieldWorktree,
  devboxClone,
  hostClone,
  stead,
  routeFetch,
} from "../projects/[id]/project-repository-story-support";

const meta = {
  title: "Pages/Repositories",
  component: RepositoriesPage,
  parameters: { nextjs: { navigation: { pathname: "/repositories" } } },
  render: () => (
    <SidebarProvider>
      {/* The column the Chat layout's inset gives every page. */}
      <div className="flex h-svh w-full flex-col overflow-hidden">
        <RepositoriesPage />
      </div>
    </SidebarProvider>
  ),
  beforeEach: () => {
    const linked: RepositoryListResponse = {
      ...stead,
      projects: [
        { projectId: "p1", name: "Research", alias: "stead", archivedAt: null },
      ],
    };

    const unlinked: RepositoryListResponse = {
      ...stead,
      id: "unlinked",
      displayName: "Unlinked repository",
      projects: [],
    };

    api.repositories = [linked, unlinked];
    api.checkouts = [hostClone, devboxClone, clearFieldWorktree];
    api.checkoutsFail = false;
    api.refusal = null;

    return routeFetch();
  },
} satisfies Meta<typeof RepositoriesPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** @summary repositories inside and outside Projects share the same live checkout tree */
export const OwnedCatalog: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(
      await view.findByRole("heading", { name: "stead" }),
    ).toBeVisible();
    await expect(
      view.getByRole("heading", { name: "Unlinked repository" }),
    ).toBeVisible();
    await expect(view.getByRole("link", { name: "Research" })).toHaveAttribute(
      "href",
      "/projects/p1",
    );
    await expect(view.getByText("No Project")).toBeVisible();
    // Each clone reads its live worktrees on mount; nothing to expand.
    await expect(await view.findByText("stead/clear-field-0192")).toBeVisible();
  },
};

/** @summary a checkout read failure retains the repository catalog and offers explicit retry */
export const CheckoutReadFailure: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    api.checkoutsFail = true;
  },
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(
      await view.findByText("Could not load checkouts."),
    ).toBeVisible();
    await expect(
      view.getByRole("heading", { name: "Unlinked repository" }),
    ).toBeVisible();
    await expect(view.getByRole("button", { name: "Try again" })).toBeVisible();
  },
};
