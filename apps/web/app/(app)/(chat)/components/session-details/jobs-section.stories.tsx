import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";

import { contrastKnownIssue232 } from "@workspace/ui/components/known-a11y-issues";
import {
  Sidebar,
  SidebarContent,
  SidebarProvider,
} from "@workspace/ui/components/sidebar";

import type { ChatJobResponse } from "@/lib/api/generated/models";

import { JobsSectionView } from "./jobs-section";

const secondsAgo = (seconds: number) =>
  new Date(Date.now() - seconds * 1000).toISOString();

const job = (
  overrides: Partial<ChatJobResponse> &
    Pick<ChatJobResponse, "id" | "locator" | "state">,
): ChatJobResponse => ({
  chatId: "chat-1",
  intent: null,
  command: null,
  executor: "bash",
  stoppedBy: null,
  startedAt: secondsAgo(64),
  settledAt: null,
  stopRequestedAt: null,
  stopRequestedBy: null,
  outputs: [],
  truncated: [],
  exitCode: null,
  signal: null,
  outcomeUnknown: false,
  artifact: null,
  ...overrides,
});

const meta = {
  title: "Chat/Session details/Jobs section",
  component: JobsSectionView,
  args: {
    jobs: [],
    onStop: () => {},
    onFinishedOpenChange: () => {},
  },
  parameters: { layout: "fullscreen" },
  // The section's rows are sidebar menu rows, as in the details sidebar.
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
} satisfies Meta<typeof JobsSectionView>;

export default meta;

type Story = StoryObj<typeof meta>;

/**
 * Use when two or more jobs run: Stop all asks for confirmation, then submits every live job id, closes the dialog, and exposes no Run control.
 *
 * @summary Stop all confirms, then stops every live job
 */
export const StopAllWithoutLiveRun: Story = {
  tags: ["ai-generated"],
  // #232: the destructive button and dialog action (`bg-destructive/10
  // text-destructive`, ~3.82:1) and the dialog's Kbd are the tracked
  // low-contrast token defect. Suppress only color-contrast until the token
  // fix lands.
  parameters: contrastKnownIssue232,
  args: {
    jobs: [
      job({
        id: "job-1",
        locator: "job://bash-1",
        state: "running",
        intent: "Watching the web dev server",
      }),
      job({ id: "job-2", locator: "job://bash-2", state: "running" }),
    ],
    onStop: fn(),
  },
  play: async ({ args, canvas }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Stop all/ }));
    await expect(args.onStop).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Stop all" }),
    );
    await expect(args.onStop).toHaveBeenCalledWith(["job-1", "job-2"]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await expect(
      canvas.queryByRole("button", { name: /run|generation/i }),
    ).toBeNull();
  },
};

/**
 * Shift+click on Stop all skips the confirmation and stops every live job at once.
 *
 * @summary Shift+click stops all without the dialog
 */
export const StopAllShiftClickSkipsConfirm: Story = {
  tags: ["ai-generated"],
  // #232: the destructive button and dialog action (`bg-destructive/10
  // text-destructive`, ~3.82:1) and the dialog's Kbd are the tracked
  // low-contrast token defect. Suppress only color-contrast until the token
  // fix lands.
  parameters: contrastKnownIssue232,
  args: {
    jobs: [
      job({ id: "job-1", locator: "job://bash-1", state: "running" }),
      job({ id: "job-2", locator: "job://bash-2", state: "running" }),
    ],
    onStop: fn(),
  },
  play: async ({ args, canvas }) => {
    const user = userEvent.setup();
    await user.keyboard("{Shift>}");
    await user.click(canvas.getByRole("button", { name: /^Stop all/ }));
    await user.keyboard("{/Shift}");
    await expect(args.onStop).toHaveBeenCalledWith(["job-1", "job-2"]);
    await expect(screen.queryByRole("alertdialog")).toBeNull();
  },
};

/**
 * The default Jobs section: a running job goes by the intent of its call, and by its locator when the call carried none. Its stop control carries that name and confirms before it stops.
 *
 * @summary running jobs named by intent
 */
export const Basic: Story = {
  tags: ["ai-generated"],
  // #232: the destructive button and dialog action (`bg-destructive/10
  // text-destructive`, ~3.82:1) and the dialog's Kbd are the tracked
  // low-contrast token defect. Suppress only color-contrast until the token
  // fix lands.
  parameters: contrastKnownIssue232,
  args: {
    jobs: [
      job({
        id: "job-1",
        locator: "job://bash-1",
        state: "running",
        intent: "Running the API integration suite against a fresh database",
        startedAt: secondsAgo(187),
      }),
      job({
        id: "job-2",
        locator: "job://bash-2",
        state: "running",
        startedAt: secondsAgo(9),
      }),
    ],
    onStop: fn(),
  },
  play: async ({ args, canvas }) => {
    await expect(canvas.getByText("job://bash-2")).toBeVisible();
    await expect(canvas.queryByText("job://bash-1")).toBeNull();
    await userEvent.click(
      canvas.getByRole("button", {
        name: "Stop Running the API integration suite against a fresh database",
      }),
    );
    await expect(args.onStop).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: /^Stop$/ }),
    );
    await expect(args.onStop).toHaveBeenCalledWith(["job-1"]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  },
};

/**
 * Settled jobs stay out of the section; one Finished row with their count opens their panel.
 *
 * @summary settled jobs behind the Finished row
 */
export const FinishedJobsBehindTheirControl: Story = {
  tags: ["ai-generated"],
  args: {
    jobs: [
      job({
        id: "job-1",
        locator: "job://bash-1",
        state: "running",
        intent: "Building the web app",
      }),
      job({
        id: "job-2",
        locator: "job://bash-2",
        state: "succeeded",
        intent: "Checking lint errors",
        exitCode: 0,
      }),
      job({ id: "job-3", locator: "job://bash-3", state: "failed" }),
    ],
    onFinishedOpenChange: fn(),
  },
  play: async ({ args, canvas }) => {
    await expect(canvas.getByText("Building the web app")).toBeVisible();
    await expect(canvas.queryByText("Checking lint errors")).toBeNull();
    await expect(canvas.queryByText("job://bash-3")).toBeNull();

    const finished = canvas.getByRole("button", { name: /Finished/ });

    await expect(finished).toHaveTextContent("2");
    await userEvent.click(finished);
    await expect(args.onFinishedOpenChange).toHaveBeenCalledWith(true);
  },
};

/**
 * With nothing running, a muted row says so above the Finished row.
 *
 * @summary nothing running, finished jobs present
 */
export const OnlyFinishedJobs: Story = {
  tags: ["ai-generated"],
  args: {
    jobs: [
      job({
        id: "job-1",
        locator: "job://bash-1",
        state: "cancelled",
        stoppedBy: "owner",
      }),
    ],
    finishedOpen: true,
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Nothing running")).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: /Finished/ }),
    ).toHaveAttribute("aria-expanded", "true");
  },
};

/**
 * A requested stop shows on the row and disables its control until the job settles.
 *
 * @summary a stop request in progress
 */
export const StopRequested: Story = {
  tags: ["ai-generated"],
  args: {
    jobs: [
      job({
        id: "job-1",
        locator: "job://bash-1",
        state: "running",
        intent: "Watching the web dev server",
        stopRequestedAt: secondsAgo(1),
        stopRequestedBy: "owner",
      }),
    ],
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Stopping")).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Stop Watching the web dev server" }),
    ).toBeDisabled();
  },
};

/**
 * A Chat that has not started a job yet.
 *
 * @summary no jobs yet
 */
export const NoJobs: Story = { tags: ["ai-generated"] };

/**
 * While the job list loads.
 *
 * @summary job list loading
 */
export const Loading: Story = {
  tags: ["ai-generated"],
  args: { loading: true },
};

/**
 * When the job list cannot be read.
 *
 * @summary job list read failure
 */
export const ReadFailed: Story = {
  tags: ["ai-generated"],
  args: { error: "The request failed (503)." },
};

/**
 * When stops fail, each failed job says so on its own row, with the reason as its tooltip; the jobs whose stop went through are unaffected.
 *
 * @summary a failed stop marks its own job
 */
export const StopFailed: Story = {
  tags: ["ai-generated"],
  // #232: the destructive button and dialog action (`bg-destructive/10
  // text-destructive`, ~3.82:1) and the dialog's Kbd are the tracked
  // low-contrast token defect. Suppress only color-contrast until the token
  // fix lands.
  parameters: contrastKnownIssue232,
  args: {
    jobs: [
      job({
        id: "job-1",
        locator: "job://bash-1",
        state: "running",
        intent: "Watching the web dev server",
      }),
      job({ id: "job-2", locator: "job://bash-2", state: "running" }),
    ],
    stopFailures: { "job-1": "The request failed (503)." },
  },
  play: async ({ canvas }) => {
    const failure = canvas.getByRole("alert");

    await expect(failure).toHaveTextContent("Stop failed");
    await expect(failure).toHaveAttribute("title", "The request failed (503).");
    await expect(canvas.getAllByRole("alert")).toHaveLength(1);
  },
};
