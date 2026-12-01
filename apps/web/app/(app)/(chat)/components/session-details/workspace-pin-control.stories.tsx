import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn } from "storybook/test";

import {
  Sidebar,
  SidebarContent,
  SidebarProvider,
} from "@workspace/ui/components/sidebar";

import type { ChatWorkspace } from "@/lib/services/chat/queries";

import { WorkspacePinControl } from "./workspace-pin-control";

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
    (Story) => (
      <SidebarProvider keyboardShortcut={null}>
        <Sidebar collapsible="none">
          <SidebarContent>
            <Story />
          </SidebarContent>
        </Sidebar>
      </SidebarProvider>
    ),
  ],
  args: {
    workspace: { root: "machine://devbox/home/box/work/shop", pin: null },
    pending: false,
    onToggle: fn(),
  },
} satisfies Meta<typeof WorkspacePinControl>;

export default meta;

type Story = StoryObj<typeof meta>;

export const PinAndUnpin: Story = {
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
    await expect(canvas.getByText("Workspace pinned")).toBeVisible();
    await userEvent.click(
      canvas.getByRole("button", { name: "Unpin Workspace" }),
    );
    await expect(
      canvas.getByRole("button", { name: "Pin Workspace" }),
    ).toBeVisible();
    await expect(args.onToggle).toHaveBeenCalledTimes(2);
  },
};

export const Unavailable: Story = {
  args: {
    workspace: { root: null, pin: "workspace-write" },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Workspace pin unavailable")).toBeVisible();
    await expect(
      canvas.getByText(/Bash retains its native authority/),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Unpin Workspace" }),
    ).toBeVisible();
  },
};
