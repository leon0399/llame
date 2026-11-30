import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../alert-dialog.js";
import { Button } from "../button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../dialog.js";
import { Kbd } from "../kbd.js";
import { contrastKnownIssue232 } from "../known-a11y-issues.js";
import { Tip } from "./tip.js";

const meta = {
  component: Tip,
  parameters: { layout: "centered", ...contrastKnownIssue232 },
  tags: ["autodocs"],
  args: {
    children: (
      <>
        hold <Kbd>Shift</Kbd> as you click to skip this dialog next time.
      </>
    ),
  },
  decorators: [
    (Story) => (
      <div className="w-80">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Tip>;

export default meta;

type Story = StoryObj<typeof meta>;

/**
 * Use a Tip for one optional hint beside the content it improves; it is a note, not an instruction the content depends on.
 *
 * @summary for an optional hint with a key inside
 */
export const Basic: Story = {
  tags: ["ai-generated"],
  play: async ({ canvas }) => {
    const tip = canvas.getByRole("note");

    await expect(tip).toHaveTextContent(
      "Tip: hold Shift as you click to skip this dialog next time.",
    );
  },
};

/**
 * Text of any length wraps inside the Tip, and a word longer than the line breaks within it, so a translation never widens the surface it sits in.
 *
 * @summary for long translated text and unbroken words
 */
export const LongText: Story = {
  tags: ["ai-generated"],
  args: {
    children: (
      <>
        halten Sie <Kbd>Umschalt</Kbd> gedrückt, um diesen Dialog zu
        überspringen:
        Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft.
      </>
    ),
  },
  play: async ({ canvas }) => {
    const tip = canvas.getByRole("note");

    await expect(tip.scrollWidth).toBeLessThanOrEqual(tip.clientWidth);
  },
};

/**
 * In an alert dialog the Tip sits between the description and the footer, apart from the actions it is about.
 *
 * @summary for a shortcut hint in a confirmation
 */
export const InAlertDialog: Story = {
  tags: ["ai-generated"],
  render: (args) => (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant="outline" />}>
        Stop all jobs
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Stop all 3 jobs?</AlertDialogTitle>
          <AlertDialogDescription>
            Every running job stops and cannot be resumed.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Tip {...args} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive">Stop all</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  ),
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: "Stop all jobs" }),
    );
    const dialog = await screen.findByRole("alertdialog");

    // The dialog fades in, so the Tip becomes visible after it mounts.
    await waitFor(() => expect(within(dialog).getByRole("note")).toBeVisible());
  },
};

/**
 * A plain dialog places the Tip the same way, above its footer.
 *
 * @summary for a hint in a dialog
 */
export const InDialog: Story = {
  tags: ["ai-generated"],
  args: {
    children: (
      <>
        press <Kbd>Enter</Kbd> to save without leaving the field.
      </>
    ),
  },
  render: (args) => (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" />}>
        Rename project
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Rename project</DialogTitle>
          <DialogDescription>The new name shows everywhere.</DialogDescription>
        </DialogHeader>
        <Tip {...args} />
        <DialogFooter>
          <Button variant="outline">Cancel</Button>
          <Button>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ),
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: "Rename project" }),
    );
    const dialog = await screen.findByRole("dialog");

    // The dialog fades in, so the Tip becomes visible after it mounts.
    await waitFor(() => expect(within(dialog).getByRole("note")).toBeVisible());
  },
};
