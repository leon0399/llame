import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, waitFor, within } from "storybook/test";

import {
  Sidebar,
  SidebarContent,
  SidebarProvider,
} from "@workspace/ui/components/sidebar";

import type { ChatWorkspace } from "@/lib/services/chat/queries";

import { WorkspacePinControl } from "./workspace-pin-control";
import { EnvironmentSection } from "./environment-section";

function StatefulPinControl({
  initialPin,
  onToggle,
}: {
  initialPin: ChatWorkspace;
  onToggle: () => void;
}) {
  const [pin, setPin] = useState(initialPin);

  return (
    <WorkspacePinControl
      workspace={pin}
      pending={false}
      onToggle={() => {
        onToggle();
        setPin(
          pin.pin === null
            ? { ...pin, pin: "workspace-write" }
            : { ...pin, pin: null },
        );
      }}
    />
  );
}

const meta = {
  title: "Chat/Session details/Workspace pin",
  component: WorkspacePinControl,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story, { args }) => (
      <SidebarProvider keyboardShortcut={null}>
        <Sidebar collapsible="none">
          <SidebarContent>
            <EnvironmentSection
              chatLoaded
              workspaceRoot={args.workspace.root}
              workspaceAction={<Story />}
              checkout={null}
              gitState={{ status: "unbound" }}
              machineName={undefined}
              machine={undefined}
              machineLoading={false}
              project={null}
            />
          </SidebarContent>
        </Sidebar>
      </SidebarProvider>
    ),
  ],
  args: {
    workspace: { root: "machine://devbox/home/box/work/shop", pin: null },
    pending: false,
    disabled: false,
    onToggle: fn(),
  },
} satisfies Meta<typeof WorkspacePinControl>;

export default meta;

type Story = StoryObj<typeof meta>;

/**
 * Use the default control to inspect Workspace and pending states with controls.
 * @summary Unpinned Workspace with live component controls.
 */
export const Basic: Story = {
  tags: ["ai-generated"],
  play: async ({ canvas }) => {
    const path = canvas.getByText("/home/box/work/shop");
    const copy = canvas.getByRole("button", { name: "Copy path or locator" });
    const pin = canvas.getByRole("button", { name: "Pin Workspace" });
    await expect(path).toBeVisible();
    await expect(pin).toHaveAttribute("aria-pressed", "false");
    await expect(canvas.queryByRole("alert")).not.toBeInTheDocument();
    const copyBox = copy.getBoundingClientRect();
    const pinBox = pin.getBoundingClientRect();
    await expect(copy.closest("li")).toBe(path.closest("li"));
    await expect(pin.closest("li")).toBe(path.closest("li"));
    await expect(pinBox.left).toBeGreaterThanOrEqual(copyBox.right);
    await expect(pinBox.top).toBe(copyBox.top);
  },
};

/**
 * Use this interaction to verify pinning and unpinning the same Workspace.
 * @summary Owner pins and then unpins a bound Workspace.
 */
export const PinAndUnpin: Story = {
  tags: ["ai-generated"],
  argTypes: {
    workspace: { control: false },
    pending: { control: false },
    disabled: { control: false },
  },
  render: (args) => (
    <StatefulPinControl
      initialPin={{ root: "machine://devbox/home/box/work/shop", pin: null }}
      onToggle={args.onToggle}
    />
  ),
  play: async ({ canvas, userEvent, args }) => {
    await expect(
      canvas.getByRole("button", { name: "Pin Workspace" }),
    ).toBeVisible();
    await userEvent.click(
      canvas.getByRole("button", { name: "Pin Workspace" }),
    );
    await expect(
      canvas.getByRole("button", { name: "Unpin Workspace" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Unpin Workspace" }),
    ).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(
      canvas.getByRole("button", { name: "Unpin Workspace" }),
    );
    await expect(
      canvas.getByRole("button", { name: "Pin Workspace" }),
    ).toBeVisible();
    await expect(args.onToggle).toHaveBeenCalledTimes(2);
  },
};

/**
 * Use this state when a pinned Workspace no longer has an available root.
 * @summary Unavailable Workspace retains its pin and offers unpinning.
 */
export const Unavailable: Story = {
  tags: ["ai-generated"],
  args: {
    workspace: { root: null, pin: "workspace-write" },
  },
  play: async ({ canvas, userEvent, args }) => {
    const unpin = canvas.getByRole("button", { name: "Unpin Workspace" });
    await expect(canvas.getByText("No Workspace")).toBeVisible();
    await expect(
      canvas.queryByRole("button", { name: "Copy path or locator" }),
    ).not.toBeInTheDocument();
    await expect(unpin).toBeVisible();
    await expect(unpin).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(unpin);
    await expect(args.onToggle).toHaveBeenCalledOnce();
  },
};

/**
 * Use this state while a pin update is pending.
 * @summary Loading pin control shows progress and blocks another update.
 */
export const Pending: Story = {
  tags: ["ai-generated"],
  args: { pending: true },
  play: async ({ canvas, args }) => {
    const button = canvas.getByRole("button", { name: "Pin Workspace" });
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(canvas.getByRole("status", { name: "Loading" })).toBeVisible();
    button.click();
    await expect(args.onToggle).not.toHaveBeenCalled();
  },
};

/**
 * Use this state to inspect the persistent visual emphasis of a pinned Workspace.
 * @summary Closed lock with a filled button marks the pinned state.
 */
export const Pinned: Story = {
  tags: ["ai-generated"],
  args: {
    workspace: {
      root: "machine://devbox/home/box/work/shop",
      pin: "workspace-write",
    },
  },
  play: async ({ canvas, canvasElement, userEvent }) => {
    const button = canvas.getByRole("button", { name: "Unpin Workspace" });
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(button).toHaveAttribute("data-variant", "secondary");
    await expect(button).toBeEnabled();
    await userEvent.hover(button);
    await waitFor(() =>
      expect(
        within(canvasElement.ownerDocument.body).getByText(
          /The pin does not inspect commands or confine processes/,
        ),
      ).toBeVisible(),
    );
    await userEvent.unhover(button);
  },
};

/**
 * Use this state when the Chat is archived, rather than saving a pin change.
 * @summary Archived Chats disable the action without showing a loading spinner.
 */
export const Archived: Story = {
  tags: ["ai-generated"],
  args: { disabled: true },
  play: async ({ canvas, args }) => {
    const button = canvas.getByRole("button", { name: "Pin Workspace" });
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute("aria-busy", "false");
    await expect(within(button).queryByRole("status")).not.toBeInTheDocument();
    button.click();
    await expect(args.onToggle).not.toHaveBeenCalled();
  },
};
