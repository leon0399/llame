import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, spyOn, waitFor, within } from "storybook/test";

import { ModelOutputStreamdown } from "./model-output-streamdown.js";

const meta = {
  component: ModelOutputStreamdown,
  parameters: { layout: "padded" },
  tags: ["autodocs"],
} satisfies Meta<typeof ModelOutputStreamdown>;

export default meta;

type Story = StoryObj<typeof meta>;

/**
 * Assistant text, the owner's own message, reasoning, and `web_search`
 * results all render through this component. An outbound link — another
 * origin, or `mailto:` / `tel:` — carries a trailing outwards icon and an
 * accessible name that says it opens in a new tab. A same-origin path and a
 * `#fragment` stay plain. A href that does not parse is blocked before it
 * becomes a link, and shows no icon. The icon is decorative; confirming the
 * click still opens Streamdown's external-link dialog.
 *
 * @summary for outbound links marked before the click, and in-app links left plain
 */
export const OutboundLinks: Story = {
  tags: ["ai-generated"],
  args: {
    children:
      "[Docs](https://example.com/docs), [Email](mailto:owner@example.com), [Phone](tel:+15551212), [Settings](/settings), [Section](#section), and [Broken](http://%5B).",
  },
  play: async ({ canvas, canvasElement, userEvent }) => {
    const page = within(canvasElement.ownerDocument.body);

    const docs = await canvas.findByRole("button", {
      name: "Docs opens in a new tab",
    });

    const email = canvas.getByRole("button", {
      name: "Email opens in a new tab",
    });

    const phone = canvas.getByRole("button", {
      name: "Phone opens in a new tab",
    });

    const settings = canvas.getByRole("button", { name: "Settings" });
    const section = canvas.getByRole("button", { name: "Section" });
    const broken = canvas.getByText(/Broken/);

    for (const link of [docs, email, phone]) {
      const icon = link.querySelector("svg");
      await expect(icon).not.toBeNull();
      await expect(icon).toHaveAttribute("aria-hidden", "true");
      await expect(icon).toHaveClass("size-3");
      await expect(icon).not.toHaveAttribute("tabindex");
      await expect(within(link).queryByRole("img")).toBeNull();
      await expect(link.querySelector(".sr-only")).toHaveTextContent(
        "opens in a new tab",
      );
      await expect(link).not.toHaveAttribute("aria-label");
    }

    for (const link of [settings, section]) {
      await expect(link.querySelector("svg")).toBeNull();
      await expect(link.querySelector(".sr-only")).toBeNull();
    }

    await expect(broken.closest("button")).toBeNull();
    await expect(broken.closest("a")).toBeNull();
    await expect(broken.querySelector("svg")).toBeNull();

    for (const link of [docs, settings]) {
      await userEvent.click(link);

      const dialog = await page.findByRole("dialog", {
        name: "Open external link?",
      });

      await expect(dialog).toHaveAccessibleDescription(
        "You're about to visit an external website.",
      );
      await userEvent.keyboard("{Escape}");
      await waitFor(async () => {
        await expect(dialog).not.toBeInTheDocument();
      });
    }
  },
};

/**
 * Copying a destination keeps the dialog open; confirming opens the link.
 *
 * @summary for copying or opening a confirmed destination
 */
export const ConfirmationActions: Story = {
  tags: ["ai-generated"],
  args: { children: "[Docs](https://example.com/docs)" },
  play: async ({ canvas, canvasElement, userEvent }) => {
    const url = "https://example.com/docs";
    const open = spyOn(window, "open").mockReturnValue(null);
    const copy = spyOn(navigator.clipboard, "writeText").mockResolvedValue();

    try {
      await userEvent.click(
        await canvas.findByRole("button", { name: "Docs opens in a new tab" }),
      );

      const dialog = await within(canvasElement.ownerDocument.body).findByRole(
        "dialog",
        { name: "Open external link?" },
      );

      const actions = within(dialog);

      await userEvent.click(actions.getByRole("button", { name: "Copy link" }));
      await expect(copy).toHaveBeenCalledWith(url);
      await expect(
        await actions.findByRole("button", { name: "Copied" }),
      ).toBeVisible();
      await expect(open).not.toHaveBeenCalled();

      await userEvent.click(actions.getByRole("button", { name: "Open link" }));
      await expect(open).toHaveBeenCalledWith(url, "_blank", "noreferrer");
      await waitFor(async () => {
        await expect(dialog).not.toBeInTheDocument();
      });
    } finally {
      copy.mockRestore();
      open.mockRestore();
    }
  },
};
