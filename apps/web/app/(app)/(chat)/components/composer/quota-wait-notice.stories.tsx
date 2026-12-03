import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fn, userEvent, waitFor } from "storybook/test";
import { vi } from "vitest";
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
 * The countdown ticks on `setTimeout` and reads `Date.now`, so fake both
 * together: a real timer racing a mocked clock leaves a tick that fired early
 * unrendered and the countdown stuck. Each tick advances the faked clock and
 * fires exactly the timer the component scheduled.
 */
export const WakeTimeReached: Story = {
  args: {
    quota: {
      failureClass: "quota_exhausted",
      resetsAt: new Date(NOW - 60_000).toISOString(),
      wakeAt: new Date(NOW + 2000).toISOString(),
    },
  },
  beforeEach: () => {
    vi.useFakeTimers({
      now: NOW,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });

    return () => {
      vi.useRealTimers();
    };
  },
  play: async ({ canvas }) => {
    const tick = async () => {
      await waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(1000);
    };

    await expect(canvas.getByText(/in 2 seconds/)).toBeVisible();
    await tick();
    await expect(canvas.findByText(/in 1 second/)).resolves.toBeVisible();
    await tick();
    await expect(canvas.findByText("Sending again…")).resolves.toBeVisible();
    // user-event waits on setTimeout, so it needs the real one back.
    vi.useRealTimers();
    await userEvent.click(
      canvas.getByRole("button", { name: "Stop waiting for quota reset" }),
    );
    await expect(stop).toHaveBeenCalledOnce();
    await expect(canvas.getByRole("status")).toHaveTextContent("Stopping…");
  },
};
