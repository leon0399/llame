import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent } from "storybook/test";
import { QuotaWaitNotice } from "./quota-wait-notice";

const NOW = Date.parse("2026-11-19T09:00:00.000Z");
const stop = fn();
const nextCandidate = fn();

const meta = {
  title: "Chat/Components/QuotaWaitNotice",
  component: QuotaWaitNotice,
  parameters: { layout: "padded" },
  args: {
    modelName: "GPT-5.4",
    pendingStop: false,
    onStop: stop,
    nextCandidate: null,
    onNextCandidate: nextCandidate,
    pendingNextCandidate: false,
    quota: {
      failureClass: "quota_exhausted",
      resetsAt: new Date(NOW + 183_600_000).toISOString(),
      wakeAt: new Date(NOW + 183_675_000).toISOString(),
    },
  },
  beforeEach: () => {
    const original = Date.now;
    stop.mockClear();
    nextCandidate.mockClear();
    Date.now = () => NOW;

    return () => {
      Date.now = original;
    };
  },
  render: function InteractiveNotice(args) {
    const [requestedStop, setRequestedStop] = useState(false);

    return (
      <QuotaWaitNotice
        {...args}
        pendingStop={args.pendingStop || requestedStop}
        onStop={() => {
          args.onStop();
          setRequestedStop(true);
        }}
      />
    );
  },
} satisfies Meta<typeof QuotaWaitNotice>;

export default meta;

type Story = StoryObj<typeof meta>;

export const CodexWeeklyLimit: Story = {
  play: async ({ canvas }) => {
    await expect(canvas.getByText("GPT-5.4 usage limit reached")).toBeVisible();
    await expect(canvas.getByText(/in 2 days 3 hours 1 minute/)).toBeVisible();
    await expect(canvas.getByText(/Resets at/)).toBeVisible();
    await userEvent.click(
      canvas.getByRole("button", { name: "Stop waiting for quota reset" }),
    );
    await expect(stop).toHaveBeenCalledOnce();
    await expect(canvas.getByRole("status")).toHaveTextContent("Stopping…");
  },
};

/**
 * The wait offers the next candidate of the Run's role: the label names the
 * model and marks it paid, and the click runs the action instead of waiting.
 *
 * @summary a waiting role Run offers its paid next candidate
 */
export const NextCandidateOffered: Story = {
  args: {
    nextCandidate: {
      modelId: "system:anthropic:sonnet",
      paid: true,
      name: "Claude Sonnet",
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole("button", {
        name: "Continue on next candidate → Claude Sonnet (paid)",
      }),
    );
    await expect(nextCandidate).toHaveBeenCalledOnce();
  },
};

export const RateLimited: Story = {
  args: {
    quota: {
      failureClass: "rate_limited",
      resetsAt: new Date(NOW + 90_000).toISOString(),
      wakeAt: new Date(NOW + 165_000).toISOString(),
    },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText("GPT-5.4 rate limit reached")).toBeVisible();
    await expect(canvas.getByText(/in 2 minutes 45 seconds/)).toBeVisible();
    await userEvent.click(
      canvas.getByRole("button", { name: "Stop waiting for quota reset" }),
    );
    await expect(stop).toHaveBeenCalledOnce();
    await expect(canvas.getByRole("status")).toHaveTextContent("Stopping…");
  },
};

/**
 * The countdown re-reads `Date.now` on a real one-second `setTimeout` and
 * reschedules only when the value it reads changed. A fixed mocked clock lets
 * an early tick read the time it already rendered and stop rescheduling, so
 * this clock moves forward by a millisecond per read: an early tick still
 * re-renders the same text and schedules the next one, and the text changes
 * only when the story advances `clockBase`.
 */
let clockBase = NOW;

export const WakeTimeReached: Story = {
  args: {
    quota: {
      failureClass: "quota_exhausted",
      resetsAt: new Date(NOW - 60_000).toISOString(),
      wakeAt: new Date(NOW + 2000).toISOString(),
    },
  },
  beforeEach: () => {
    const previous = Date.now;
    let reads = 0;
    let readsBase = NOW;

    clockBase = NOW;
    Date.now = () => {
      if (readsBase !== clockBase) {
        readsBase = clockBase;
        reads = 0;
      }

      reads = Math.min(reads + 1, 500);

      return clockBase + reads;
    };

    return () => {
      Date.now = previous;
    };
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/in 2 seconds/)).toBeVisible();
    clockBase = NOW + 1000;
    await expect(
      canvas.findByText(/in 1 second/, undefined, { timeout: 3000 }),
    ).resolves.toBeVisible();
    clockBase = NOW + 2000;
    await expect(
      canvas.findByText("Sending again…", undefined, { timeout: 3000 }),
    ).resolves.toBeVisible();
    await userEvent.click(
      canvas.getByRole("button", { name: "Stop waiting for quota reset" }),
    );
    await expect(stop).toHaveBeenCalledOnce();
    await expect(canvas.getByRole("status")).toHaveTextContent("Stopping…");
  },
};
