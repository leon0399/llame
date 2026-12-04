import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { onlineManager } from "@tanstack/react-query";
import {
  expect,
  fn,
  screen,
  spyOn,
  userEvent,
  waitFor,
  within,
} from "storybook/test";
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
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card";
import { Toaster } from "@workspace/ui/components/sonner";
import { CheckoutTree, InventoryRefresh } from "./checkout-tree";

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

const observed = (path: string, branch: string, head: string) =>
  ({
    state: "observed",
    path,
    branch,
    head,
    locked: false,
    prunable: false,
    pathState: "present",
  }) as const;

const snapshot: CheckoutWorktreeTreeResponse = {
  main: {
    kind: "registered",
    checkout: main,
    observation: observed(main.path, "main-live", "a".repeat(40)),
  },
  entries: [
    {
      kind: "registered",
      checkout: child,
      observation: observed(child.path, "feature-live", "b".repeat(40)),
    },
  ],
  mainRoot: main.path,
  observedAt: AT,
  expiresAt: "2026-12-01T12:00:05Z",
  complete: true,
};

const discovered: CheckoutResponse = {
  ...child,
  id: "tree-discovered",
  path: "machine://host/worktrees/discovered",
  chatIds: [],
  leaseChatId: null,
};

const discoveredObservation = observed(
  discovered.path,
  "discovered-live",
  "c".repeat(40),
);

/** How the mocked API answers removal and inventory reads in one story. */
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
let finishDeletion: (() => void) | undefined;
let liveTree = snapshot;

/** Owner Chat cards the menu reads by id. */
type ChatCard = { title: string | null; archivedAt: string | null };

let chats = new Map<string, ChatCard>();

function removalResponse(): Response | Promise<Response> {
  if (mode === "busy")
    return jsonResponse(
      { code: "worktree_in_use", message: "A Run is using this worktree" },
      409,
    );

  if (mode === "policy")
    return jsonResponse(
      { code: "permission_denied", message: "Removal denied" },
      403,
    );

  if (mode === "pending")
    return new Promise<Response>((resolve) => {
      finishDeletion = () => resolve(emptyResponse());
    });

  // Git keeps a dirty worktree for an ordinary request; force removes it.
  return mode === "refused" && !routes.at(-1)?.endsWith("force=true")
    ? jsonResponse(
        { code: "worktree_not_clean", message: "Uncommitted changes" },
        409,
      )
    : emptyResponse();
}

async function route(input: Request): Promise<Response> {
  const url = new URL(input.url);
  const request = `${input.method} ${url.pathname}${url.search}`;
  routes.push(request);

  if (request === "GET /api/v1/checkouts/tree-main/worktrees") {
    if (mode === "offline") throw new TypeError("Offline");

    return mode === "denied"
      ? jsonResponse(
          { code: "permission_denied", message: "Inspection denied" },
          403,
        )
      : jsonResponse(liveTree);
  }

  const chat = /^GET \/api\/v1\/chats\/([^/]+)$/u.exec(request)?.[1];

  if (chat !== undefined)
    return chats.has(chat)
      ? jsonResponse({ id: chat, ...chats.get(chat) })
      : jsonResponse({ message: "Not found" }, 404);

  if (request === "POST /api/v1/checkouts") {
    registrations.push(await input.clone().json());
    onRegister();

    return jsonResponse(discovered, 201);
  }

  if (request === "DELETE /api/v1/checkouts/tree-main")
    return mode === "children"
      ? jsonResponse({ code: "worktrees_present", message: "Busy" }, 409)
      : emptyResponse();

  if (request.startsWith("DELETE /api/v1/checkouts/tree-child/worktree"))
    return removalResponse();

  if (request === "DELETE /api/v1/checkouts/tree-child") return emptyResponse();

  throw new Error(`Unrouted story request: ${request}`);
}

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
          <CardAction>
            <InventoryRefresh mainIds={[args.main.id]} />
          </CardAction>
        </CardHeader>
        <CardContent>
          <ul>
            <CheckoutTree {...args} />
          </ul>
        </CardContent>
      </Card>
      <Toaster />
    </div>
  ),
  beforeEach: () => {
    mode = "online";
    routes = [];
    registrations = [];
    onRegister = () => undefined;
    finishDeletion = undefined;
    liveTree = snapshot;
    chats = new Map([
      ["chat-1", { title: "Rework the tree", archivedAt: null }],
    ]);
    const originalFetch = globalThis.fetch;
    const fetchMock = fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    fetchMock.mockImplementation(async (input) => {
      if (!(input instanceof Request)) throw new Error("Expected a Request.");

      return route(input);
    });

    return () => {
      globalThis.fetch = originalFetch;
    };
  },
} satisfies Meta<typeof CheckoutTree>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Waits for the mounted tree's live read; there is nothing to expand. */
async function loaded(canvasElement: HTMLElement) {
  const view = within(canvasElement);
  await expect(await view.findByText("feature-live")).toBeVisible();

  return view;
}

async function openMenu(view: ReturnType<typeof within>, path: string) {
  await userEvent.click(
    view.getByRole("button", { name: `Actions for ${path}` }),
  );

  const menu = await screen.findByRole("menu");
  // The menu animates in; assertions wait until it shows.
  await waitFor(() => expect(menu).toBeVisible());

  return within(menu);
}

/** Waits for a dialog's opening animation to finish. */
async function openedDialog(name: string) {
  // Re-queried each time: the popup element can be replaced while it opens,
  // and a previous dialog's exit animation can overlap this one's opening.
  await waitFor(
    () => expect(screen.getByRole("alertdialog", { name })).toBeVisible(),
    { timeout: 3000 },
  );

  return within(screen.getByRole("alertdialog", { name }));
}

async function startRemoval(view: ReturnType<typeof within>) {
  const menu = await openMenu(view, child.path);
  await userEvent.click(
    menu.getByRole("menuitem", { name: "Remove worktree" }),
  );

  return openedDialog("Remove worktree?");
}

/** @summary mounting reads one live inventory: branches show at once, stored branch labels never */
export const LiveTree: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    await expect(view.getByText("main-live")).toBeVisible();
    await expect(view.queryByText("stored-feature")).not.toBeInTheDocument();
    await expect(view.getByText("host", { exact: true })).toBeVisible();
    await expect(routes).toEqual(["GET /api/v1/checkouts/tree-main/worktrees"]);
  },
};

/** @summary a partial read says so on the main checkout's line; a Git lock disables removal and says how to lift it */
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
            ...observed(child.path, "feature-live", "b".repeat(40)),
            head: null,
            locked: true,
            prunable: true,
          },
        },
      ],
    };
  },
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    await expect(view.getByText("Some worktrees unavailable")).toBeVisible();
    await expect(view.getByText("No commits yet")).toBeVisible();
    await expect(view.getByText("Locked")).toBeVisible();
    await expect(view.queryByText("Prunable")).not.toBeInTheDocument();
    const menu = await openMenu(view, child.path);
    await expect(
      menu.getByRole("menuitem", { name: "Remove worktree" }),
    ).toHaveAttribute("aria-disabled", "true");
    await expect(menu.getByText(/git worktree unlock/)).toBeVisible();
    await expect(
      menu.queryByRole("menuitem", { name: "Force remove" }),
    ).not.toBeInTheDocument();
  },
};

/** @summary Remove names what it deletes, focuses Cancel, sends nothing on cancel, then removes without force */
export const RemoveConfirmation: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    let dialog = await startRemoval(view);
    await expect(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await expect(dialog.getByText("/worktrees/feature")).toBeVisible();
    await expect(dialog.getByText(/on host/)).toBeVisible();
    await expect(dialog.getByText("feature-live")).toBeVisible();
    await expect(dialog.getByText(/skip this dialog/)).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await expect(routes.some((request) => request.startsWith("DELETE"))).toBe(
      false,
    );
    // Both overlays must be gone before the menu opens again.
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });
    dialog = await startRemoval(view);
    await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(routes).toContain("DELETE /api/v1/checkouts/tree-child/worktree"),
    );
    await expect(routes.some((request) => request.includes("force"))).toBe(
      false,
    );
  },
};

/** @summary Shift+click on Remove worktree skips the ordinary confirmation */
export const ShiftSkipsConfirmation: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    const menu = await openMenu(view, child.path);
    const user = userEvent.setup();
    await user.keyboard("{Shift>}");
    await user.click(menu.getByRole("menuitem", { name: "Remove worktree" }));
    await user.keyboard("{/Shift}");
    await waitFor(() =>
      expect(routes).toContain("DELETE /api/v1/checkouts/tree-child/worktree"),
    );
    await expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    );
  },
};

/** @summary Git keeping local work turns the same dialog into a confirmed force step; Cancel there sends no force */
export const RefusalOffersForce: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    mode = "refused";
  },
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    let dialog = await startRemoval(view);
    await userEvent.click(dialog.getByRole("button", { name: "Remove" }));

    const force = within(
      await screen.findByRole("alertdialog", {
        name: "Force remove worktree?",
      }),
    );

    await expect(force.getByText("Uncommitted changes")).toBeVisible();
    await expect(force.getByText(/submodule files/)).toBeVisible();
    await expect(force.getByText(/commits on no branch/)).toBeVisible();
    await expect(routes.filter((request) => request.includes("force"))).toEqual(
      [],
    );
    await userEvent.click(force.getByRole("button", { name: "Cancel" }));
    // Both overlays must be gone before the menu opens again.
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });
    await expect(routes.filter((request) => request.includes("force"))).toEqual(
      [],
    );
    dialog = await startRemoval(view);
    await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
    await userEvent.click(
      within(
        await screen.findByRole("alertdialog", {
          name: "Force remove worktree?",
        }),
      ).getByRole("button", { name: "Force remove" }),
    );
    await waitFor(() =>
      expect(routes).toContain(
        "DELETE /api/v1/checkouts/tree-child/worktree?force=true",
      ),
    );
  },
};

async function refusalOffersNoForce(
  canvasElement: HTMLElement,
  message: string,
) {
  const view = await loaded(canvasElement);
  const dialog = await startRemoval(view);
  await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
  const toast = await screen.findByText(message);
  await waitFor(() => expect(toast).toBeVisible());
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
  );
  await expect(routes.filter((request) => request.includes("force"))).toEqual(
    [],
  );
}

/** @summary an active Run refuses removal as a toast and offers no force */
export const ActiveUseOffersNoForce: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    mode = "busy";
  },
  play: ({ canvasElement }) =>
    refusalOffersNoForce(canvasElement, "A Run is using this worktree"),
};

/** @summary host policy refuses removal as a toast and offers no force */
export const PolicyOffersNoForce: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    mode = "policy";
  },
  play: ({ canvasElement }) =>
    refusalOffersNoForce(canvasElement, "Removal denied"),
};

/** @summary a pending removal keeps its dialog open with both buttons disabled until it settles */
export const PendingRemoval: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    mode = "pending";
  },
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    const dialog = await startRemoval(view);
    await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(finishDeletion).toBeDefined());
    await expect(dialog.getByRole("button", { name: "Remove" })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    finishDeletion?.();
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
    );
  },
};

/** @summary a denied then offline read keeps registered rows and states why on the main checkout's line */
export const DenialThenOffline: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    mode = "denied";
    await userEvent.click(view.getByRole("button", { name: "Refresh" }));
    await expect(
      await view.findByText(
        /Current worktrees unavailable · Inspection denied/,
      ),
    ).toBeVisible();
    await expect(view.queryByText("feature-live")).not.toBeInTheDocument();
    mode = "offline";
    await userEvent.click(view.getByRole("button", { name: "Refresh" }));
    await expect(
      await view.findByText(/Live worktree information is unavailable/),
    ).toBeVisible();
    await expect(view.getByTitle("/worktrees/feature")).toBeVisible();
    const menu = await openMenu(view, child.path);
    await expect(
      menu.getByRole("menuitem", { name: "Remove worktree" }),
    ).toHaveAttribute("aria-disabled", "true");
  },
};

/** @summary unregistering a worktree keeps its files and sends nothing on cancel */
export const UnregisterKeepsFiles: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    let menu = await openMenu(view, child.path);
    await userEvent.click(
      menu.getByRole("menuitem", { name: "Unregister checkout" }),
    );

    const dialog = await openedDialog("Unregister checkout?");

    await expect(
      dialog.getByText(/Its files and Chat Workspaces stay/),
    ).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await expect(routes.some((request) => request.startsWith("DELETE"))).toBe(
      false,
    );
    // Both overlays must be gone before the menu opens again.
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });
    menu = await openMenu(view, child.path);
    await userEvent.click(
      menu.getByRole("menuitem", { name: "Unregister checkout" }),
    );
    await userEvent.click(
      (await openedDialog("Unregister checkout?")).getByRole("button", {
        name: "Unregister",
      }),
    );
    await waitFor(() =>
      expect(routes).toContain("DELETE /api/v1/checkouts/tree-child"),
    );
  },
};

/** @summary a main checkout's unregister names its registered worktrees and cannot submit */
export const UnregisterNamesWorktrees: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    const menu = await openMenu(view, main.path);
    await userEvent.click(
      menu.getByRole("menuitem", { name: "Unregister checkout" }),
    );

    const dialog = await openedDialog("Unregister checkout?");

    await expect(dialog.getByText("feature")).toBeVisible();
    await expect(
      dialog.getByText(/Unregister or remove its worktrees first/),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Unregister" }),
    ).toBeDisabled();
    await expect(routes.some((request) => request.startsWith("DELETE"))).toBe(
      false,
    );
  },
};

/** @summary worktrees that share a folder name are named by their paths */
export const UnregisterNamesSameFolders: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    const twin = {
      ...child,
      id: "tree-twin",
      path: "machine://host/other/feature",
    };

    liveTree = {
      ...snapshot,
      entries: [
        ...snapshot.entries,
        {
          kind: "registered",
          checkout: twin,
          observation: observed(twin.path, "twin-live", "d".repeat(40)),
        },
      ],
    };
  },
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    const menu = await openMenu(view, main.path);
    await userEvent.click(
      menu.getByRole("menuitem", { name: "Unregister checkout" }),
    );
    await expect(
      (await openedDialog("Unregister checkout?")).getByText(
        "/worktrees/feature, /other/feature",
      ),
    ).toBeVisible();
  },
};

/** @summary a discovered worktree registers only on request, with its path and repository, and then becomes a managed row */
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
    const view = await loaded(canvasElement);
    await expect(view.getByText("discovered-live")).toBeVisible();
    await expect(
      view.queryByRole("button", { name: `Actions for ${discovered.path}` }),
    ).not.toBeInTheDocument();
    await userEvent.click(
      view.getByRole("button", {
        name: `Register checkout ${discovered.path}`,
      }),
    );
    await waitFor(() =>
      expect(registrations).toEqual([
        { path: discovered.path, repositoryId: main.repositoryId },
      ]),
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
  },
};

/** @summary Refresh reconciles registrations changed elsewhere without stale management actions */
export const RefreshRegistrations: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);

    const added = {
      kind: "registered",
      checkout: {
        ...child,
        id: "added",
        path: "machine://host/worktrees/added",
        chatIds: [],
        leaseChatId: null,
      },
      observation: observed(
        "machine://host/worktrees/added",
        "added-live",
        "c".repeat(40),
      ),
    } satisfies CheckoutWorktreeTreeResponse["entries"][number];

    liveTree = { ...snapshot, entries: [added] };
    await userEvent.click(view.getByRole("button", { name: "Refresh" }));
    await expect(await view.findByText("added-live")).toBeVisible();
    await expect(
      view.queryByRole("button", { name: `Actions for ${child.path}` }),
    ).not.toBeInTheDocument();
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
    await expect(routes.some((request) => request.startsWith("POST"))).toBe(
      false,
    );
  },
};

/** @summary the menu opens bound Chats by name in a new tab, with the lease Chat marked */
export const ChatLinks: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    const warn = spyOn(console, "warn");

    return () => warn.mockRestore();
  },
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    const menu = await openMenu(view, child.path);
    const link = await menu.findByRole("menuitem", { name: /Rework the tree/ });
    await expect(link).toHaveAttribute("href", "/chat/chat-1");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(within(link).getByText("Lease")).toBeVisible();
    // The title measures inside its own menu-item row, not a sidebar's.
    await expect(console.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("SidebarRowTitle must render inside"),
    );
  },
};

/** @summary a first read paused offline says so on the main checkout's line instead of spinning */
export const FirstLoadOffline: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    onlineManager.setOnline(false);

    return () => onlineManager.setOnline(true);
  },
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    await expect(
      await view.findByText("Offline, showing registered checkouts"),
    ).toBeVisible();
    await expect(view.queryByRole("status")).not.toBeInTheDocument();
    await expect(view.getByTitle("/worktrees/feature")).toBeVisible();
  },
};

const manyChats = Array.from({ length: 20 }, (_, index) => `chat-${index + 1}`);

/** @summary a checkout with many Chats lists the five newest, always its lease Chat, and counts the rest */
export const ManyChats: Story = {
  tags: ["ai-generated"],
  args: { checkouts: [main, { ...child, chatIds: manyChats }] },
  beforeEach: () => {
    liveTree = {
      ...snapshot,
      entries: [
        {
          kind: "registered",
          checkout: { ...child, chatIds: manyChats },
          observation: observed(child.path, "feature-live", "b".repeat(40)),
        },
      ],
    };
    chats = new Map(
      manyChats.map((id) => [
        id,
        {
          title: `Topic ${id.slice(5)}`,
          archivedAt: id === "chat-19" ? AT : null,
        },
      ]),
    );
  },
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    const menu = await openMenu(view, child.path);
    await expect(await menu.findByText("Topic 20")).toBeVisible();
    await expect(menu.getByText("Topic 1")).toBeVisible();
    await expect(menu.queryByText("Topic 16")).not.toBeInTheDocument();
    await expect(menu.getByText("and 15 more Chats")).toBeVisible();
    await expect(await menu.findByText("Archived")).toBeVisible();
    await expect(
      routes.filter((request) => request.startsWith("GET /api/v1/chats/")),
    ).toHaveLength(5);
  },
};

const longBranch = "stead/repository-management-compact-sidebar-layout-0192";

/** @summary a sidebar-width tree keeps every row and the status on one line each */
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
          checkout: child,
          observation: {
            ...observed(child.path, longBranch, "b".repeat(40)),
            locked: true,
          },
        },
      ],
    };
  },
  play: async ({ canvasElement }) => {
    const view = within(canvasElement);
    const branch = await view.findByText(longBranch);
    // One line: the branch truncates instead of wrapping the row.
    await expect(branch.scrollWidth).toBeGreaterThan(branch.clientWidth);
    const status = view.getByText("Some worktrees unavailable");
    const lineHeight = Number.parseFloat(getComputedStyle(status).lineHeight);
    await expect(status.getBoundingClientRect().height).toBeLessThan(
      lineHeight * 1.5,
    );
  },
};

const longMain: CheckoutResponse = {
  ...main,
  path: "machine://host/home/leo/src/a-main-checkout-with-a-deliberately-long-folder-name-0192",
};

/** @summary a wide row shows the main checkout's path and truncates it on one line */
export const WideLongPath: Story = {
  tags: ["ai-generated"],
  args: { main: longMain, checkouts: [longMain, child] },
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
      main: { ...snapshot.main, checkout: longMain },
      mainRoot: longMain.path,
    };
  },
  play: async ({ canvasElement }) => {
    const view = await loaded(canvasElement);
    const path = view.getByTitle(longMain.path);
    await expect(path).toBeVisible();
    await expect(path.scrollWidth).toBeGreaterThan(path.clientWidth);
    const lineHeight = Number.parseFloat(getComputedStyle(path).lineHeight);
    await expect(path.getBoundingClientRect().height).toBeLessThan(
      lineHeight * 1.5,
    );
  },
};
