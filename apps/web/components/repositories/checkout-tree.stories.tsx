import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import type {
  CheckoutResponse,
  CheckoutWorktreeTreeResponse,
} from "@/lib/api/generated/models";
import {
  emptyResponse,
  jsonResponse,
} from "@/lib/test-support/fetch-responses";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card";
import { CheckoutTree } from "./checkout-tree";

const AT = "2026-12-01T12:00:00Z";

const main: CheckoutResponse = {
  id: "tree-main",
  repositoryId: "repo",
  executorId: "host",
  path: "machine://host/repos/main",
  kind: "main",
  parentCheckoutId: null,
  branch: "stored-main",
  origin: "registered",
  worktreeBase: null,
  chatIds: [],
  leaseChatId: null,
  createdAt: AT,
  updatedAt: AT,
};

const child: CheckoutResponse = {
  ...main,
  id: "tree-child",
  path: "machine://host/worktrees/feature",
  kind: "worktree",
  parentCheckoutId: main.id,
  branch: "stored-feature",
  chatIds: ["chat-1"],
  leaseChatId: "chat-1",
};

const snapshot: CheckoutWorktreeTreeResponse = {
  main: {
    kind: "registered",
    checkout: main,
    observation: {
      state: "observed",
      path: main.path,
      branch: "main-live",
      head: "a".repeat(40),
      locked: false,
      prunable: false,
      pathState: "present",
    },
  },
  entries: [
    {
      kind: "registered",
      checkout: child,
      observation: {
        state: "observed",
        path: child.path,
        branch: "feature-live",
        head: "b".repeat(40),
        locked: false,
        prunable: false,
        pathState: "present",
      },
    },
  ],
  mainRoot: main.path,
  observedAt: AT,
  expiresAt: AT,
  complete: true,
};

let mode:
  | "online"
  | "denied"
  | "offline"
  | "refused"
  | "pending"
  | "busy"
  | "policy"
  | "children" = "online";

let routes: Array<string> = [];
let registrations: Array<unknown> = [];
let onRegister: () => void = () => undefined;

const discovered: CheckoutResponse = {
  ...child,
  id: "tree-discovered",
  path: "machine://host/worktrees/discovered",
  chatIds: [],
  leaseChatId: null,
};

const discoveredObservation = {
  state: "observed",
  path: discovered.path,
  branch: "discovered-live",
  head: "c".repeat(40),
  locked: false,
  prunable: false,
  pathState: "present",
} as const;

let finishDeletion: (() => void) | undefined;
let liveTree = snapshot;

const meta = {
  title: "Repositories/Checkout tree",
  component: CheckoutTree,
  args: { main, checkouts: [main, child] },
  render: (args) => (
    <div className="mx-auto max-w-3xl p-4">
      <Card>
        <CardHeader>
          <CardTitle>Checkouts</CardTitle>
          <CardDescription>Working directories on host</CardDescription>
        </CardHeader>
        <CardContent>
          <ul>
            <CheckoutTree {...args} />
          </ul>
        </CardContent>
      </Card>
    </div>
  ),
  beforeEach: () => {
    mode = "online";
    routes = [];
    registrations = [];
    onRegister = () => undefined;
    finishDeletion = undefined;
    liveTree = snapshot;
    const originalFetch = globalThis.fetch;
    const fetchMock = fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    fetchMock.mockImplementation(async (input) => {
      if (!(input instanceof Request)) throw new Error("Expected a Request.");
      const url = new URL(input.url);
      const route = `${input.method} ${url.pathname}${url.search}`;
      routes.push(route);

      if (route === "GET /api/v1/checkouts/tree-main/worktrees") {
        if (mode === "offline") throw new TypeError("Offline");

        if (mode === "denied")
          return jsonResponse(
            { code: "permission_denied", message: "Inspection denied" },
            403,
          );

        return jsonResponse(liveTree);
      }

      if (route === "POST /api/v1/checkouts") {
        registrations.push(await input.clone().json());
        onRegister();

        return jsonResponse(child, 201);
      }

      if (route === "DELETE /api/v1/checkouts/tree-main")
        return mode === "children"
          ? jsonResponse(
              {
                code: "worktrees_present",
                message:
                  "Worktrees still exist. Remove them with DELETE /api/v1/checkouts/:id/worktree first.",
              },
              409,
            )
          : emptyResponse();

      if (route.startsWith("DELETE /api/v1/checkouts/tree-child")) {
        if (mode === "busy" || mode === "policy")
          return jsonResponse(
            mode === "busy"
              ? {
                  code: "worktree_in_use",
                  message: "A Run is using this worktree",
                }
              : { code: "permission_denied", message: "Removal denied" },
            mode === "busy" ? 409 : 403,
          );

        if (mode === "pending")
          return new Promise<Response>((resolve) => {
            finishDeletion = () => resolve(emptyResponse());
          });

        return mode === "refused"
          ? jsonResponse(
              { code: "worktree_not_clean", message: "Uncommitted changes" },
              409,
            )
          : emptyResponse();
      }

      throw new Error(`Unrouted story request: ${route}`);
    });

    return () => {
      globalThis.fetch = originalFetch;
    };
  },
} satisfies Meta<typeof CheckoutTree>;

export default meta;

type Story = StoryObj<typeof meta>;

async function expand(canvasElement: HTMLElement) {
  const view = within(canvasElement);
  await userEvent.click(
    view.getByRole("button", { name: `Expand worktrees for ${main.path}` }),
  );
  await expect(await view.findByText("feature-live")).toBeVisible();

  return view;
}

/** @summary one expanded request supplies fresh refs and metadata, without stored branch labels */
export const LiveTree: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);
    await expect(view.queryByText("stored-feature")).not.toBeInTheDocument();
    await expect(view.getByText("host", { exact: true })).toBeVisible();
    await expect(routes).toEqual(["GET /api/v1/checkouts/tree-main/worktrees"]);
  },
};

/** @summary partial observations retain rows and explain missing commits and Git locks */
export const PartialLockedTree: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    liveTree = {
      ...snapshot,
      complete: false,
      entries: [
        {
          kind: "registered",
          checkout: child,
          observation: {
            state: "observed",
            path: child.path,
            branch: "feature-live",
            head: null,
            locked: true,
            prunable: true,
            pathState: "present",
          },
        },
      ],
    };
  },
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);
    await expect(view.getByText("Some worktrees unavailable")).toBeVisible();
    await expect(view.getByText("No commits yet")).toBeVisible();
    await expect(view.getByText("Locked by Git")).toBeVisible();
    await expect(view.queryByText("Prunable")).not.toBeInTheDocument();
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${child.path}` }),
    );
    await expect(
      await screen.findByRole("menuitem", { name: "Force remove" }),
    ).toHaveAttribute("aria-disabled", "true");
  },
};

/** @summary force needs its own confirmation with Cancel focused and no request on cancel */
export const ForceConfirmation: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${child.path}` }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Force remove" }),
    );

    const dialog = within(
      await screen.findByRole("alertdialog", {
        name: "Force remove worktree?",
      }),
    );

    await expect(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await waitFor(() => {
      // The dialog names what it deletes, where, and at which known ref.
      expect(dialog.getByText(child.path)).toBeVisible();
      expect(dialog.getByText("Machine: host.")).toBeVisible();
      expect(
        dialog.getByText(/Latest known ref: feature-live @ bbbbbbb\./),
      ).toBeVisible();
      expect(
        dialog.getByText(/Detached commits can become unreachable/),
      ).toBeVisible();
      expect(dialog.getByText(/Symlinks are unlinked/)).toBeVisible();
      expect(
        dialog.getByText(/Commits stored only in submodules can be lost/),
      ).toBeVisible();
    });
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await expect(routes.some((route) => route.startsWith("DELETE"))).toBe(
      false,
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("alertdialog", { hidden: true }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("menu", { hidden: true }),
      ).not.toBeInTheDocument();
    });
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${child.path}` }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Force remove" }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Force remove",
      }),
    );
    await waitFor(() =>
      expect(routes).toContain(
        "DELETE /api/v1/checkouts/tree-child/worktree?force=true",
      ),
    );
  },
};

/** @summary a policy denial removes refs permanently across a later offline result */
export const DenialThenOffline: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);
    mode = "denied";
    await userEvent.click(view.getByRole("button", { name: "Refresh" }));
    await expect(await view.findByText("Inspection denied")).toBeVisible();
    await expect(view.queryByText("feature-live")).not.toBeInTheDocument();
    mode = "offline";
    await userEvent.click(view.getByRole("button", { name: "Refresh" }));
    await expect(
      await view.findByText("Live worktree information is unavailable."),
    ).toBeVisible();
    await expect(view.queryByText("feature-live")).not.toBeInTheDocument();
    await expect(view.getByTitle(child.path)).toBeVisible();
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${child.path}` }),
    );
    await expect(
      await screen.findByRole("menuitem", { name: "Force remove" }),
    ).toHaveAttribute("aria-disabled", "true");
  },
};

/** @summary unregister explains preserved files and cancellation sends no request */
export const UnregisterKeepsFiles: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${main.path}` }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Unregister checkout" }),
    );

    const dialog = within(
      await screen.findByRole("alertdialog", { name: "Unregister checkout?" }),
    );

    await waitFor(() =>
      expect(
        dialog.getByText(/Files and existing Chat Workspaces remain/),
      ).toBeVisible(),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await expect(routes).toEqual([]);
    await waitFor(() => {
      expect(
        screen.queryByRole("alertdialog", { hidden: true }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("menu", { hidden: true }),
      ).not.toBeInTheDocument();
    });
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${main.path}` }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Unregister checkout" }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Unregister",
      }),
    );
    await waitFor(() =>
      expect(routes).toEqual(["DELETE /api/v1/checkouts/tree-main"]),
    );
  },
};

/** @summary a main checkout's refused unregister names the worktrees still registered under it */
export const UnregisterNamesWorktrees: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    mode = "children";
  },
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${main.path}` }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Unregister checkout" }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Unregister",
      }),
    );
    await expect(
      await view.findByText(
        "Unregister or remove its worktrees first: feature.",
      ),
    ).toBeVisible();
    await expect(routes).toEqual(["DELETE /api/v1/checkouts/tree-main"]);
  },
};

/** @summary discovered worktrees register only on request and refresh their shared inventory */
export const RegisterDiscovery: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    liveTree = {
      ...snapshot,
      entries: [
        ...snapshot.entries,
        { kind: "discovered", observation: discoveredObservation },
      ],
    };
    onRegister = () => {
      liveTree = {
        ...snapshot,
        entries: [
          ...snapshot.entries,
          {
            kind: "registered",
            checkout: discovered,
            observation: discoveredObservation,
          },
        ],
      };
    };
  },
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);
    await expect(view.getByText("discovered-live")).toBeVisible();
    await expect(routes).toEqual(["GET /api/v1/checkouts/tree-main/worktrees"]);
    await userEvent.click(
      view.getByRole("button", {
        name: "Register checkout machine://host/worktrees/discovered",
      }),
    );
    await waitFor(() =>
      expect(registrations).toEqual([
        { path: discovered.path, repositoryId: main.repositoryId },
      ]),
    );
    // The refreshed tree now lists the discovery as a registration.
    await waitFor(() =>
      expect(
        routes.filter(
          (route) => route === "GET /api/v1/checkouts/tree-main/worktrees",
        ),
      ).toHaveLength(2),
    );
    await expect(
      await view.findByRole("button", {
        name: `Actions for ${discovered.path}`,
      }),
    ).toBeVisible();
    await expect(
      view.queryByRole("button", {
        name: `Register checkout ${discovered.path}`,
      }),
    ).not.toBeInTheDocument();
    await expect(routes.some((route) => route.startsWith("DELETE"))).toBe(
      false,
    );
  },
};

/** @summary refresh reconciles external registration changes without stale management actions */
export const RefreshRegistrations: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);

    const added = {
      kind: "registered",
      checkout: {
        ...child,
        id: "added",
        path: "machine://host/worktrees/added",
        chatIds: [],
        leaseChatId: null,
      },
      observation: {
        state: "observed",
        path: "machine://host/worktrees/added",
        branch: "added-live",
        head: "c".repeat(40),
        locked: false,
        prunable: false,
        pathState: "present",
      },
    } satisfies CheckoutWorktreeTreeResponse["entries"][number];

    liveTree = { ...snapshot, entries: [added] };
    await userEvent.click(view.getByRole("button", { name: "Refresh" }));
    await expect(await view.findByText("added-live")).toBeVisible();
    await expect(
      view.queryByRole("button", { name: `Actions for ${child.path}` }),
    ).not.toBeInTheDocument();
    await expect(
      view.getByRole("button", { name: `Actions for ${added.checkout.path}` }),
    ).toBeVisible();
    liveTree = {
      ...snapshot,
      entries: [{ kind: "discovered", observation: added.observation }],
    };
    await userEvent.click(view.getByRole("button", { name: "Refresh" }));
    await expect(
      await view.findByRole("button", {
        name: `Register checkout ${added.checkout.path}`,
      }),
    ).toBeVisible();
    await expect(
      view.queryByRole("button", {
        name: `Actions for ${added.checkout.path}`,
      }),
    ).not.toBeInTheDocument();
    await expect(routes.some((route) => route.startsWith("POST"))).toBe(false);
  },
};

/** @summary ordinary refusal makes one ordinary request and never sends force */
export const RefusalNeverEscalates: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);
    mode = "refused";
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${child.path}` }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Remove worktree" }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Remove",
      }),
    );
    await expect(await view.findByText("Uncommitted changes")).toBeVisible();
    await expect(routes.filter((route) => route.startsWith("DELETE"))).toEqual([
      "DELETE /api/v1/checkouts/tree-child/worktree",
    ]);
  },
};

async function refusalBlocksForce(
  canvasElement: HTMLElement,
  refusal: "busy" | "policy",
) {
  const view = await expand(canvasElement);
  mode = refusal;

  const actions = () =>
    view.getByRole("button", { name: `Actions for ${child.path}` });

  await userEvent.click(actions());
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "Remove worktree" }),
  );
  await userEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Remove",
    }),
  );
  await expect(
    await view.findByText(
      refusal === "busy" ? "A Run is using this worktree" : "Removal denied",
    ),
  ).toBeVisible();
  await userEvent.click(actions());
  await expect(
    await screen.findByRole("menuitem", { name: "Force remove" }),
  ).toHaveAttribute("aria-disabled", "true");
  await expect(routes.filter((route) => route.startsWith("DELETE"))).toEqual([
    "DELETE /api/v1/checkouts/tree-child/worktree",
  ]);
}

/** @summary an active-use refusal disables force even when inventory remains readable */
export const ActiveUseBlocksForce: Story = {
  tags: ["ai-generated"],
  play: ({ canvasElement }) => refusalBlocksForce(canvasElement, "busy"),
};

/** @summary policy refusal cannot be overridden through the force menu */
export const PolicyBlocksForce: Story = {
  tags: ["ai-generated"],
  play: ({ canvasElement }) => refusalBlocksForce(canvasElement, "policy"),
};

/** @summary force submission stays pending and disables duplicate requests until confirmed */
export const PendingForce: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);
    mode = "pending";
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${child.path}` }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Force remove" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    await userEvent.click(dialog.getByRole("button", { name: "Force remove" }));
    await waitFor(() =>
      expect(routes.filter((route) => route.startsWith("DELETE"))).toHaveLength(
        1,
      ),
    );
    await expect(
      dialog.getByRole("button", { name: "Force remove" }),
    ).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();

    if (finishDeletion === undefined)
      throw new Error("Pending deletion was not started.");
    finishDeletion();
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
    );
  },
};

const longBranch = "llame/repository-management-compact-sidebar-layout-0192";

/** @summary a sidebar-width tree keeps every row and the status line on one line each */
export const CompactLongBranch: Story = {
  tags: ["ai-generated"],
  render: (args) => (
    <div className="w-80 p-4">
      <ul>
        <CheckoutTree {...args} />
      </ul>
    </div>
  ),
  beforeEach: () => {
    liveTree = {
      ...snapshot,
      complete: false,
      entries: [
        {
          kind: "registered",
          checkout: { ...child, chatIds: ["chat-1", "chat-2"] },
          observation: {
            state: "observed",
            path: child.path,
            branch: longBranch,
            head: "b".repeat(40),
            locked: true,
            prunable: false,
            pathState: "present",
          },
        },
      ],
    };
  },
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await userEvent.click(
      view.getByRole("button", { name: `Expand worktrees for ${main.path}` }),
    );
    const branch = await view.findByText(longBranch);
    // One line: the branch truncates instead of wrapping the metadata.
    await expect(branch.scrollWidth).toBeGreaterThan(branch.clientWidth);
    await expect(view.getByRole("button", { name: "2 Chats" })).toHaveAttribute(
      "aria-haspopup",
      "menu",
    );
    const status = view.getByText("Some worktrees unavailable").parentElement;

    if (status === null) throw new Error("The status line did not render.");
    // One text line: a wrapped or broken status would be at least two
    // line heights tall.
    const lineHeight = Number.parseFloat(getComputedStyle(status).lineHeight);
    await expect(status.getBoundingClientRect().height).toBeLessThan(
      lineHeight * 1.5,
    );
  },
};

const longChild: CheckoutResponse = {
  ...child,
  id: "tree-long",
  path: "machine://host/home/leo/src/.llame-worktrees/llame/a-worktree-with-a-deliberately-long-folder-name-0192",
};

/** @summary a wide row shows the path and truncates it on one line */
export const WideLongPath: Story = {
  tags: ["ai-generated"],
  args: { main, checkouts: [main, longChild] },
  render: (args) => (
    <div className="w-2xl p-4">
      <ul>
        <CheckoutTree {...args} />
      </ul>
    </div>
  ),
  beforeEach: () => {
    liveTree = {
      ...snapshot,
      entries: [
        {
          kind: "registered",
          checkout: longChild,
          observation: {
            state: "observed",
            path: longChild.path,
            branch: "feature-live",
            head: "b".repeat(40),
            locked: false,
            prunable: false,
            pathState: "present",
          },
        },
      ],
    };
  },
  play: async ({ canvasElement }) => {
    const view = await expand(canvasElement);
    const path = view.getByTitle(longChild.path);
    await expect(path).toBeVisible();
    // Truncated on one line: wider content than box, and one line tall.
    await expect(path.scrollWidth).toBeGreaterThan(path.clientWidth);
    const lineHeight = Number.parseFloat(getComputedStyle(path).lineHeight);
    await expect(path.getBoundingClientRect().height).toBeLessThan(
      lineHeight * 1.5,
    );
  },
};

/** @summary worktrees that share a folder name are named by their paths */
export const UnregisterNamesSameFolders: Story = {
  tags: ["ai-generated"],
  args: {
    main,
    checkouts: [
      main,
      child,
      { ...child, id: "tree-twin", path: "machine://host/other/feature" },
    ],
  },
  beforeEach: () => {
    mode = "children";
  },
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await userEvent.click(
      view.getByRole("button", { name: `Actions for ${main.path}` }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Unregister checkout" }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Unregister",
      }),
    );
    await expect(
      await view.findByText(
        "Unregister or remove its worktrees first: /worktrees/feature, /other/feature.",
      ),
    ).toBeVisible();
  },
};
