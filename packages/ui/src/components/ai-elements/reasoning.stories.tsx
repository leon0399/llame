import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, waitFor, within } from "storybook/test";

import { ReasoningContent } from "./reasoning-content.js";
import { Reasoning, ReasoningTrigger } from "./reasoning.js";

const REASONING_TEXT =
  "The user is asking for the capital of France. This is a straightforward factual question, so I can answer directly without using any tools.";

const REASONING_MATH_TEXT =
  "Rest energy is $E = mc^2$, and the Pythagorean identity is \\(a^2 + b^2 = c^2\\). Summing the first n integers:\n\n" +
  String.raw`$$\sum_{k=1}^{n} k = \frac{n(n+1)}{2}$$`;

// `Reasoning`'s props extend `ComponentProps<typeof Collapsible>`, whose
// props reference Radix's non-exported `CollapsibleProps` — an inferred
// `satisfies Meta<typeof Reasoning>` object type can't be named once
// exported, so annotate explicitly instead (tsgo TS2883).
const meta: Meta<typeof Reasoning> = {
  component: Reasoning,
  // Full-width: Reasoning is a `w-full` collapsible, so let it span the canvas
  // and align to the real edges. No narrowing decorator — a centered inner
  // column inside the full-width padded root floats in the visual capture.
  parameters: { layout: "padded" },
  tags: ["autodocs"],
  render: (args) => (
    <Reasoning {...args}>
      <ReasoningTrigger />
      <ReasoningContent>{REASONING_TEXT}</ReasoningContent>
    </Reasoning>
  ),
};

export default meta;

type Story = StoryObj<typeof meta>;

/**
 * While a model is still emitting reasoning tokens, the panel stays open and
 * the trigger shows the animated "Thinking…" label instead of an elapsed
 * duration, so the user can see reasoning arrive in real time. Transcribed
 * from the chat-integration example's reasoning block (`isStreaming` driven
 * by whether the last message part is still streaming reasoning).
 *
 * @summary for a reasoning panel that is actively streaming
 * @see https://elements.ai-sdk.dev/components/reasoning#usage-with-ai-sdk
 */
export const Streaming: Story = {
  tags: ["ai-elements-example", "ai-generated"],
  // Animated "Thinking…" shimmer — non-deterministic frames; skip visual
  // capture (interaction/a11y still run).
  parameters: { visualTests: { disable: true } },
  args: {
    className: "w-full",
    isStreaming: true,
  },
  play: async ({ canvas }) => {
    const trigger = canvas.getByRole("button", { name: /thinking/i });
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(canvas.getByText(/capital of France/i)).toBeVisible();
  },
};

/**
 * Reasoning renders through the same Streamdown pipeline as a reply, so a
 * model that thinks in math shows rendered formulas rather than raw LaTeX —
 * including the escaped `\(…\)` delimiters several providers emit instead of
 * dollars.
 *
 * @summary for a reasoning panel whose trace contains LaTeX math
 */
export const MathDelimiters: Story = {
  tags: ["ai-generated"],
  args: {
    isStreaming: false,
    defaultOpen: true,
    duration: 2,
  },
  render: (args) => (
    <Reasoning {...args}>
      <ReasoningTrigger />
      <ReasoningContent>{REASONING_MATH_TEXT}</ReasoningContent>
    </Reasoning>
  ),
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelectorAll(".katex")).toHaveLength(3);
  },
};

/**
 * The confirmation covers the viewport even when the link is inside the
 * paint-contained reasoning panel.
 *
 * @summary for confirming an external link from reasoning
 */
export const ExternalLinkConfirmation: Story = {
  tags: ["ai-generated"],
  args: { defaultOpen: true },
  render: (args) => (
    <Reasoning {...args}>
      <ReasoningTrigger />
      <ReasoningContent>{"[Docs](https://example.com/docs)"}</ReasoningContent>
    </Reasoning>
  ),
  play: async ({ canvas, canvasElement, userEvent }) => {
    const link = await canvas.findByRole("button", {
      name: "Docs opens in a new tab",
    });

    const { ownerDocument } = canvasElement;
    const page = within(ownerDocument.body);

    await userEvent.click(link);
    const title = await page.findByText("Open external link?");
    await expect(canvasElement).not.toContainElement(title);
    const dialog = page.getByRole("dialog", { name: "Open external link?" });
    const open = within(dialog).getByRole("button", { name: "Open link" });
    await waitFor(async () => {
      await expect(open).toBeVisible();

      const { x, y, width, height } = open.getBoundingClientRect();
      const hit = ownerDocument.elementFromPoint(x + width / 2, y + height / 2);
      await expect(open.contains(hit)).toBe(true);
    });

    await userEvent.keyboard("{Escape}");
    await waitFor(async () => {
      await expect(dialog).not.toBeVisible();
      await expect(link).toHaveFocus();
    });
  },
};

/**
 * Once reasoning has finished, the panel auto-collapses to a single-line
 * summary ("Thought for N seconds") so it doesn't compete with the model's
 * final answer — the user can still expand it to review the full trace.
 *
 * @summary for a finished reasoning panel the user can expand
 */
export const Collapsed: Story = {
  tags: ["ai-generated"],
  args: {
    isStreaming: false,
    defaultOpen: false,
    duration: 4,
  },
  play: async ({ canvas, userEvent }) => {
    const trigger = canvas.getByRole("button");

    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(
      canvas.queryByText(/capital of France/i),
    ).not.toBeInTheDocument();

    await userEvent.click(trigger);

    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const content = await canvas.findByText(/capital of France/i);
    await expect(content).toBeVisible();
  },
};

/**
 * An absent summary title, including an empty one, leaves the disclosure named.
 *
 * @summary an empty title falls back to the completed thinking label
 */
export const EmptyTitle: Story = {
  args: { title: "", isStreaming: false, duration: 4, defaultOpen: false },
  play: async ({ canvas, userEvent }) => {
    const trigger = canvas.getByRole("button", { name: /Thought/u });

    await userEvent.click(trigger);
    await expect(canvas.getByText(/capital of France/i)).toBeVisible();
  },
};

/**
 * Reasoning summaries arrive as discrete headed blocks, and a wire that drops
 * the summary index concatenates them into a `****` run that markdown cannot
 * read as bold. The panel separates the glued pair at render, so each title is
 * its own block — and the stored text is untouched.
 *
 * @summary for a reasoning panel whose trace is discrete summary parts
 * @see https://github.com/vercel/ai/issues/6742
 */
export const GluedSummaryHeadings: Story = {
  tags: ["ai-generated"],
  args: {
    isStreaming: false,
    defaultOpen: true,
    duration: 3,
  },
  render: (args) => (
    <Reasoning {...args}>
      <ReasoningTrigger />
      <ReasoningContent>
        {
          "**Investigating likely culprit PRs****Inspecting message schema**\n\nThe stored parts array is the source of truth."
        }
      </ReasoningContent>
    </Reasoning>
  ),
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByText(/investigating likely culprit prs/i),
    ).toBeVisible();
    await expect(canvas.getByText(/inspecting message schema/i)).toBeVisible();
    await expect(canvasElement.textContent).not.toContain("****");
    // Streamdown renders `**bold**` as a tagged span, not a `strong` element.
    await expect(
      canvasElement.querySelectorAll('[data-streamdown="strong"]'),
    ).toHaveLength(2);
  },
};
