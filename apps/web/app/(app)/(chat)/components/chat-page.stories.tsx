import { EventType } from "@ag-ui/core";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { getRouter } from "@storybook/nextjs-vite/navigation.mock";
import { MessageResponse } from "@workspace/ui/components/ai-elements/message-response";
import { ReasoningContent } from "@workspace/ui/components/ai-elements/reasoning-content";
import { contrastKnownIssue232 } from "@workspace/ui/components/known-a11y-issues";
import {
  SidebarInset,
  SidebarProvider,
} from "@workspace/ui/components/sidebar";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { useState, type ComponentProps } from "react";
import {
  expect,
  fn,
  mocked,
  screen,
  userEvent,
  waitFor,
  within,
} from "storybook/test";
import {
  AgUiRunEvents,
  agUiStreamResponse,
} from "@/lib/test-support/ag-ui-stream";

import { ChatProvider } from "@/contexts/chat-context";
import { createAuthenticatedBrowserFetch } from "@/lib/api/fetch";
import type {
  ChatDeliveryResponse,
  ChatJobResponse,
  ChatListItemResponse,
  ChatModelSelectionResponse,
  GitStateOkResponse,
  PersonalizationResponse,
  PublicUserResponse,
} from "@/lib/api/generated/models";
import { listPermissionModes } from "@/lib/api/generated/permission-modes/permission-modes";
import type { ChatLatestRunResponse } from "@/lib/api/generated/models";
import type {
  ChatMessageResponse,
  Compaction,
} from "@/lib/services/chat/history";
import { rawChatMessage } from "@/lib/services/chat/message-fixtures";
import { applyLiveMessage } from "@/lib/services/live/apply-live-message";
import {
  chatQueryKeys,
  seedChatMessagesQueryData,
} from "@/lib/services/chat/queries";
// Import via the REAL specifiers: sb.mock (preview.tsx) redirects them to the
// __mocks__ modules, so these are the SAME instances the page reads.
import * as runs from "@/lib/services/chat/runs";
import * as uploads from "@/lib/services/media/uploads";
import type { MediaDescriptor } from "@/lib/services/media/uploads";
import * as modelQueries from "@/lib/services/models/queries";
import type { AvailableModel } from "@/lib/services/models/queries";
import { localTimeOf } from "@/lib/services/models/selection";
import * as permissionModeQueries from "@/lib/services/permission-modes/queries";
import type { PermissionModesResponse } from "@/lib/services/permission-modes/queries";
import {
  emptyResponse,
  jsonResponse,
} from "@/lib/test-support/fetch-responses";
import { ChatHeader } from "./chat-header";
import { SessionDetailsProvider } from "./session-details/details-state";
import { SessionDetails } from "./session-details";
import { parseSessionDetailsLayout } from "./session-details/details-cookie";
import { ChatPage } from "./chat-page";
import { NewChatHome } from "./new-chat-home";
import { wideViewport } from "@/lib/test-support/wide-viewport";
import { requestNewChat } from "@/lib/new-chat";
import {
  setChatMarkdownLoadForTests,
  type ChatMarkdownRenderers,
} from "./session/use-chat-markdown-ready";

const useModelsQuery = mocked(modelQueries.useModelsQuery, {
  partial: true,
});

const usePermissionModesQuery = mocked(
  permissionModeQueries.usePermissionModesQuery,
  { partial: true },
);

const runIdToCancel = mocked(runs.runIdToCancel);
const cancelRun = mocked(runs.cancelRun);
const nextCandidateRun = mocked(runs.nextCandidateRun);

const CHAT_ID = "a5dc235e-1de8-4aad-84d8-e0e247b6a135";
const HISTORY_ROUTE = `GET /api/v1/chats/${CHAT_ID}/messages`;
const RESUME_ROUTE = `GET /api/v1/chats/${CHAT_ID}/stream`;
const SEND_ROUTE = `POST /api/v1/chats/${CHAT_ID}/messages`;
const DELIVERIES_ROUTE = `GET /api/v1/chats/${CHAT_ID}/deliveries`;
const JOBS_ROUTE = `GET /api/v1/chats/${CHAT_ID}/jobs`;

// The server page seeds an opened chat's history into the query cache, so the
// browser only probes for a run to resume (204: none) and re-reads history
// once the probe settles.
const OPEN_CHAT_ROUTES = [RESUME_ROUTE, HISTORY_ROUTE];

const HISTORY = [
  rawChatMessage({
    id: "m1",
    chatId: CHAT_ID,
    role: "user",
    seq: 1,
    parts: [{ type: "text", text: "Hello from history" }],
  }),
];

const GPT_5_4_MINI: AvailableModel = {
  id: "system:openai:gpt-5.4-mini",
  source: "system",
  name: "GPT-5.4 mini",
  contextWindowTokens: 400_000,
  input: ["text"],
};

const GPT_5_4: AvailableModel = {
  id: "system:openai:gpt-5.4",
  source: "system",
  name: "GPT-5.4",
  contextWindowTokens: 400_000,
  input: ["text"],
};

/** A one-turn history whose assistant reply recorded `usage`. */
function historyWithUsage(
  usage: ChatMessageResponse["usage"],
): Array<ChatMessageResponse> {
  return [
    rawChatMessage({
      id: "m1",
      chatId: CHAT_ID,
      role: "assistant",
      seq: 1,
      parts: [{ type: "text", text: "Reply from history" }],
      usage,
    }),
  ];
}

/** Story parameters: the opened chat's history (default `HISTORY`) and the
 *  URL fragment it opens at (default none). A `checkpointRow` in the history
 *  is what supplies the compaction boundary, as it does from the api. */
type ChatPageParameters = {
  history?: Array<ChatMessageResponse>;
  hash?: string;
  /** The Chat's newest Run, as the same history read reports it. */
  latestRun?: ChatLatestRunResponse | null;
  /** The Chat's pending items, as `GET /deliveries` reports them. */
  pending?: Array<ChatDeliveryResponse>;
  /** The model selection the Chat read reports; null when it stores none. */
  modelSelection?: ChatModelSelectionResponse | null;
  /** Session details docked beside the chat, as from 80rem. */
  wide?: boolean;
};

const RENDERERS: ChatMarkdownRenderers = { MessageResponse, ReasoningContent };

type ChunkLoad = {
  resolve: (renderers: ChatMarkdownRenderers) => void;
  reject: (error: unknown) => void;
};

// Each renderer chunk import the page starts, held until the story settles it.
// Executor form: apps/web's TypeScript lib predates Promise.withResolvers.
let chunkLoads: Array<ChunkLoad> = [];

function holdMarkdownChunks() {
  chunkLoads = [];
  setChatMarkdownLoadForTests(
    () =>
      new Promise<ChatMarkdownRenderers>((resolve, reject) => {
        chunkLoads.push({ resolve, reject });
      }),
  );

  return () => setChatMarkdownLoadForTests(null);
}

/** Settles the `attempt`-th chunk import (1-based) once the page starts it. */
async function chunkLoad(attempt: number) {
  await waitFor(() => expect(chunkLoads).toHaveLength(attempt));
  const load = chunkLoads[attempt - 1];

  if (load === undefined) throw new Error(`no chunk import ${attempt}`);

  return load;
}

// The resume probe, history re-read, delivery list, and jobs list run through
// the REAL hooks against a stubbed fetch. A send is held unanswered: the
// stories assert only what it carries. A story can answer more routes with
// `routeAlso`. Any other request is recorded and the meta's afterEach fails
// the story on it: the throw alone only becomes a query error.
const fetchMock = fn<typeof fetch>();
let unrouted: Array<string> = [];

/** The Request a fetch call carries. */
function requestOf(input: RequestInfo | URL) {
  return input instanceof Request ? input : new Request(input);
}

/** The "METHOD /path" a fetch call targets. */
function routeOf(input: RequestInfo | URL) {
  const request = requestOf(input);

  return `${request.method} ${new URL(request.url).pathname}`;
}

// A draft's composer reads the owner's projects and checkouts for its `+`
// menu. They answer empty here, and `sentRoutes` leaves them out: the stories
// are about what the chat itself sends.
const DRAFT_CATALOG_ROUTES = [
  "GET /api/v1/projects",
  "GET /api/v1/checkouts",
  "GET /api/v1/repositories",
];

// A draft's greeting reads the owner's name: their personalization, then
// their account. They answer here, and `sentRoutes` leaves them out like the
// catalog.
const GREETING_READS = new Map<
  string,
  PersonalizationResponse | PublicUserResponse
>([
  [
    "GET /api/v1/me/personalization",
    {
      preferredName: null,
      about: null,
      responsePreferences: null,
      enabled: true,
      shareAccountIdentity: false,
    },
  ],
  [
    "GET /auth/v1/me",
    {
      id: "user-1",
      name: "Leo",
      email: "leo@example.com",
      emailVerified: null,
      image: null,
    },
  ],
]);

function routeOpenChat(
  history: Array<ChatMessageResponse>,
  latestRun: ChatLatestRunResponse | null,
  pending: Array<ChatDeliveryResponse>,
) {
  const originalFetch = globalThis.fetch;
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
  unrouted = [];
  fetchMock.mockImplementation((input) => {
    const key = routeOf(input);

    if (key === HISTORY_ROUTE) {
      return Promise.resolve(jsonResponse({ messages: history, latestRun }));
    }

    if (key === RESUME_ROUTE) return Promise.resolve(emptyResponse());

    if (key === DELIVERIES_ROUTE) {
      return Promise.resolve(jsonResponse({ items: pending }));
    }

    if (key === JOBS_ROUTE) {
      return Promise.resolve(jsonResponse({ items: [] }));
    }

    if (key === SEND_ROUTE) return new Promise<Response>(() => {});

    if (DRAFT_CATALOG_ROUTES.includes(key)) {
      return Promise.resolve(jsonResponse([]));
    }

    const greetingRead = GREETING_READS.get(key);

    if (greetingRead !== undefined) {
      return Promise.resolve(jsonResponse(greetingRead));
    }

    unrouted.push(key);
    throw new Error(`unrouted fetch in story: ${key}`);
  });

  return () => {
    globalThis.fetch = originalFetch;
  };
}

/** Answers `routes` ahead of the opened chat's own routes. */
function routeAlso(
  routes: Record<string, (input: RequestInfo | URL) => Promise<Response>>,
) {
  const openChat = fetchMock.getMockImplementation();

  if (openChat === undefined) throw new Error("routeOpenChat must run first");
  fetchMock.mockImplementation((input, init) => {
    const answer = routes[routeOf(input)];

    return answer === undefined ? openChat(input, init) : answer(input);
  });
}

/** "METHOD /path" of every request sent so far, in order, catalog included. */
function everyRoute() {
  return fetchMock.mock.calls.map(([input]) => routeOf(input));
}

/** "METHOD /path" of every request the chat sent so far, in order. The
 *  pending-item, jobs and greeting reads are left out like the catalog: these
 *  stories are about chat behavior, not background reads. */
function sentRoutes() {
  return everyRoute().filter(
    (route) =>
      !DRAFT_CATALOG_ROUTES.includes(route) &&
      !GREETING_READS.has(route) &&
      route !== JOBS_ROUTE &&
      !route.endsWith("/deliveries"),
  );
}

/** The JSON bodies of every request sent to `route`, in order. */
async function sentBodies(route: string) {
  const calls = fetchMock.mock.calls.filter(
    ([input]) => routeOf(input) === route,
  );

  return Promise.all(
    calls.map(([input]) =>
      input instanceof Request ? input.clone().json() : undefined,
    ),
  );
}

/** The JSON body of the first request sent to `route`. */
async function sentBody(route: string) {
  const index = everyRoute().indexOf(route);
  const input = fetchMock.mock.calls[index]?.[0];

  if (!(input instanceof Request)) {
    throw new Error(`expected a Request for ${route}`);
  }

  return input.clone().json();
}

// A per-story client seeded the way the server page seeds it
// (app/(chat)/chat/[id]/page.tsx), with the app's own 60 s staleTime, so the
// history is in place on the page's first render.
let queryClient: QueryClient;

function seedHistory(
  chatExists: boolean,
  history: Array<ChatMessageResponse>,
  latestRun: ChatLatestRunResponse | null,
  modelSelection: ChatModelSelectionResponse | null,
) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60 * 1000 } },
  });

  if (chatExists) {
    // No seeded compaction: the opened chat's history re-read derives it from
    // a `checkpointRow` in `history`, the boundary's single source here.
    seedChatMessagesQueryData(queryClient, CHAT_ID, {
      messages: history,
      compaction: null,
      latestRun,
    });
    // The Chat read: the composer shows its stored selection from here.
    queryClient.setQueryData(chatQueryKeys.detail(CHAT_ID), {
      ...chatCard(LLAME_ROOT),
      modelSelection,
    });
  }
}

function composer(canvasElement: HTMLElement) {
  return within(canvasElement).getByPlaceholderText(
    "Describe a task or ask a question",
  );
}

const meta = {
  component: ChatPage,
  args: { chatId: CHAT_ID, initialChatExists: true, initialDraftPhase: null },
  beforeEach: ({ args, parameters }) => {
    const {
      history = HISTORY,
      hash = "",
      latestRun = null,
      pending = [],
      modelSelection = null,
      wide = false,
    }: ChatPageParameters = parameters;

    // The page reads and rewrites its URL (draft marker, #msg-N target), so
    // each story opens on its own chat route and leaves the URL as it was.
    const href = window.location.href;
    window.history.replaceState(
      window.history.state,
      "",
      `/chat/${CHAT_ID}${hash}`,
    );
    seedHistory(args.initialChatExists, history, latestRun, modelSelection);
    // isSuccess too: the page enables Send only on a successful catalog.
    useModelsQuery.mockReturnValue({
      data: {
        defaultSelector: GPT_5_4_MINI.id,
        models: [GPT_5_4_MINI],
        roles: [],
      },
      isError: false,
      isPending: false,
      isSuccess: true,
    });
    usePermissionModesQuery.mockReturnValue({
      data: { modes: [{ value: "default" }] },
      isError: false,
      isPending: false,
    });
    const restoreFetch = routeOpenChat(history, latestRun, pending);
    const restoreChunks = holdMarkdownChunks();
    const restoreViewport = wide ? wideViewport() : () => {};

    return () => {
      restoreViewport();
      restoreChunks();
      restoreFetch();
      window.history.replaceState(window.history.state, "", href);
    };
  },
  afterEach: async () => {
    await expect(unrouted).toEqual([]);
  },
  decorators: [
    (Story) => (
      <QueryClientProvider client={queryClient}>
        <ChatProvider>
          <div className="flex h-150 flex-col">
            <Story />
          </div>
        </ChatProvider>
      </QueryClientProvider>
    ),
  ],
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof ChatPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/**
 * While the markdown renderer chunks load, an opened chat shows a centered
 * spinner in place of its transcript and keeps the composer disabled — even
 * with its history already fetched, no message bubble is painted yet.
 *
 * @summary spinner and a disabled composer while markdown chunks load
 */
export const MarkdownLoading: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("status", { name: "Loading" }),
    ).toBeVisible();
    await waitFor(() => expect(sentRoutes()).toEqual(OPEN_CHAT_ROUTES));

    await expect(canvas.queryByText("Hello from history")).toBeNull();
    await expect(canvas.queryByRole("log")).toBeNull();
    await expect(composer(canvasElement)).toBeDisabled();
  },
};

/**
 * Once the chunks load, the spinner gives way to the transcript with the
 * message bodies already in place, and the composer unlocks.
 *
 * @summary history and an enabled composer once markdown is ready
 */
export const MarkdownReady: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("status", { name: "Loading" }),
    ).toBeVisible();
    await waitFor(() => expect(sentRoutes()).toEqual(OPEN_CHAT_ROUTES));

    (await chunkLoad(1)).resolve(RENDERERS);

    await waitFor(() =>
      expect(
        within(canvas.getByRole("log")).getByText("Hello from history"),
      ).toBeVisible(),
    );
    await expect(canvas.queryByRole("status", { name: "Loading" })).toBeNull();
    await expect(composer(canvasElement)).toBeEnabled();
  },
};

/**
 * A failed chunk import replaces the spinner with a "Messages unavailable"
 * alert; Try again starts a fresh import behind the spinner, and its success
 * shows the history.
 *
 * @summary unavailable after a chunk failure, then recovered by Try again
 */
export const MarkdownUnavailable: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    (await chunkLoad(1)).reject(new Error("chunk failed"));

    await expect(await canvas.findByText("Messages unavailable")).toBeVisible();
    await waitFor(() => expect(sentRoutes()).toEqual(OPEN_CHAT_ROUTES));
    await expect(canvas.queryByRole("status", { name: "Loading" })).toBeNull();
    await expect(canvas.queryByText("Hello from history")).toBeNull();

    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(
      await canvas.findByRole("status", { name: "Loading" }),
    ).toBeVisible();
    await expect(canvas.queryByText("Messages unavailable")).toBeNull();

    (await chunkLoad(2)).resolve(RENDERERS);
    await waitFor(() =>
      expect(canvas.getByText("Hello from history")).toBeVisible(),
    );
    await expect(canvas.queryByText("Messages unavailable")).toBeNull();
  },
};

/**
 * A fresh draft has no history to wait for and no transcript to hold a
 * spinner: the start screen shows the composer at once but keeps it disabled
 * until the chunks load, so its first message never lands in an empty
 * bubble. Nothing but the greeting's reads is requested from the api.
 *
 * @summary a fresh draft's composer unlocks only once markdown is ready
 */
export const DraftMarkdownLoading: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(composer(canvasElement)).toBeDisabled());
    await expect(canvas.queryByRole("log")).toBeNull();

    (await chunkLoad(1)).resolve(RENDERERS);

    await waitFor(() => expect(composer(canvasElement)).toBeEnabled());
    await expect(sentRoutes()).toEqual([]);
  },
};

/**
 * A fresh draft whose chunk import fails shows the same "Messages
 * unavailable" alert as a stored chat, above the start screen's disabled
 * composer; Try again loads the chunks and unlocks the composer.
 *
 * @summary a new chat recovers from a failed markdown load
 */
export const DraftMarkdownUnavailable: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    (await chunkLoad(1)).reject(new Error("chunk failed"));

    await expect(await canvas.findByText("Messages unavailable")).toBeVisible();
    await expect(composer(canvasElement)).toBeDisabled();

    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(canvas.queryByText("Messages unavailable")).toBeNull();

    (await chunkLoad(2)).resolve(RENDERERS);
    await waitFor(() => expect(composer(canvasElement)).toBeEnabled());
    await expect(sentRoutes()).toEqual([]);
  },
};

/** Loads the markdown chunks and waits for the composer they unlock. */
async function readyComposer(canvasElement: HTMLElement) {
  (await chunkLoad(1)).resolve(RENDERERS);
  await waitFor(() => expect(composer(canvasElement)).toBeEnabled());

  return composer(canvasElement);
}

/**
 * While the model catalog loads, a fresh draft's composer still takes typing,
 * but Send stays disabled and Enter sends nothing: the typed text stays put.
 *
 * @summary typing works but nothing sends while models load
 */
export const ModelsLoading: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  tags: ["ai-generated"],
  beforeEach: () => {
    useModelsQuery.mockReturnValue({
      data: undefined,
      isError: false,
      isPending: true,
      isSuccess: false,
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    await expect(
      canvas.getByRole("button", { name: "Send message" }),
    ).toBeDisabled();

    await userEvent.type(input, "Hello{Enter}");

    await expect(composer(canvasElement)).toHaveValue("Hello");
    await expect(
      canvas.getByRole("button", { name: "Send message" }),
    ).toBeDisabled();
    await expect(sentRoutes()).toEqual([]);
  },
};

/**
 * Once the catalog loads, a fresh draft selects the api's default model and
 * Send enables; the first message goes out with that model.
 *
 * @summary the api default is selected and the message sends with it
 */
export const SendsWithDefaultModel: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    await expect(
      canvas.getByRole("combobox", { name: "Select model, GPT-5.4 mini" }),
    ).toBeVisible();

    await userEvent.type(input, "Hello");
    const send = canvas.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);

    await waitFor(() => expect(sentRoutes()).toEqual([SEND_ROUTE]));
    await expect(await sentBody(SEND_ROUTE)).toMatchObject({
      selector: GPT_5_4_MINI.id,
      message: { parts: [{ type: "text", text: "Hello" }] },
    });
  },
};

/**
 * The first send moves the composer from the centred start column to its
 * dock under the transcript without rebuilding it: the same input keeps the
 * focus, so the owner can type the next message at once.
 *
 * @summary the first send keeps the composer and its focus
 */
export const FirstSendKeepsComposerFocus: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);

    await userEvent.type(input, "Hello");
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Send message" }),
      ).toBeEnabled(),
    );
    await userEvent.keyboard("{Enter}");

    await waitFor(() => expect(sentRoutes()).toEqual([SEND_ROUTE]));
    await canvas.findByRole("log");
    await expect(composer(canvasElement)).toBe(input);
    await expect(input).toHaveFocus();
  },
};

/**
 * `/` is the new-chat page: a draft whose id stays in the browser, shown as
 * the greeting over a composer that unlocks once markdown is ready, without
 * a request about the chat itself.
 *
 * @summary the home page opens a fresh draft under the greeting
 */
export const NewChatHomeOpensDraft: Story = {
  parameters: { nextjs: { appDirectory: true, navigation: { pathname: "/" } } },
  render: () => <NewChatHome />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await readyComposer(canvasElement);

    await expect(
      // The line is drawn at random (lib/greeting covers which); here it
      // only has to have resolved.
      await canvas.findByRole("heading", { level: 1, name: /\S/ }),
    ).toBeVisible();
    await expect(canvas.queryByRole("log")).toBeNull();
    await expect(sentRoutes()).toEqual([]);
    await expect(getRouter().replace).not.toHaveBeenCalled();
  },
};

/**
 * New chat while already on `/` starts a clean draft: the address does not
 * change, so the request itself discards the unsent text.
 *
 * @summary New chat on the home page clears the unsent draft
 */
export const NewChatHomeNewChatStartsClean: Story = {
  parameters: { nextjs: { appDirectory: true, navigation: { pathname: "/" } } },
  render: () => <NewChatHome />,
  play: async ({ canvasElement }) => {
    const input = await readyComposer(canvasElement);

    await userEvent.type(input, "an unsent draft");
    await expect(input).toHaveValue("an unsent draft");

    requestNewChat();

    await waitFor(() => expect(composer(canvasElement)).toHaveValue(""));
  },
};

/**
 * History can land the home page on another chat's address (Back or Forward
 * to an entry a home send rewrote). The page renders nothing there and routes
 * the address again, so that chat's own page renders.
 *
 * @summary another chat's address is routed again instead of drafted over
 */
export const NewChatHomeReroutesOtherChat: Story = {
  parameters: {
    nextjs: {
      appDirectory: true,
      // Not this story's chat: the page itself sits on `/chat/${CHAT_ID}`.
      navigation: { pathname: "/chat/c3a1f1e2-5d6b-4f7a-8c9d-0e1f2a3b4c5d" },
    },
  },
  render: () => <NewChatHome />,
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(getRouter().replace).toHaveBeenCalledWith(`/chat/${CHAT_ID}`),
    );
    await expect(
      within(canvasElement).queryByPlaceholderText(
        "Describe a task or ask a question",
      ),
    ).toBeNull();
  },
};

/**
 * An owner pick makes the next send name `selector`; once the api accepted it
 * the pick is spent, so the following send names nothing and the Chat's stored
 * selection applies (available-models "Web sends selected model id").
 *
 * @summary a pick names the selector once, then the stored selection applies
 */
export const SendsSelectedModelId: Story = {
  tags: ["ai-generated"],
  parameters: {
    modelSelection: { selector: GPT_5_4_MINI.id, effort: null },
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  beforeEach: () => {
    serveRoleCatalog();
    routeAlso({ [SEND_ROUTE]: () => Promise.resolve(streamedReply()) });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement);

    await userEvent.click(
      canvas.getByRole("combobox", { name: /^Select model/ }),
    );
    // The picker is portalled, so query the document, not the canvas.
    await userEvent.click(
      await within(document.body).findByRole("option", { name: "@coding" }),
    );
    await expect(
      canvas.getByRole("combobox", { name: "Select model, @coding" }),
    ).toBeVisible();

    await userEvent.type(composer(canvasElement), "first");
    await userEvent.click(canvas.getByRole("button", { name: "Send message" }));

    await waitFor(async () =>
      expect(await sentBodies(SEND_ROUTE)).toHaveLength(1),
    );
    await expect((await sentBodies(SEND_ROUTE))[0]).toMatchObject({
      selector: "@coding",
      message: { parts: [{ type: "text", text: "first" }] },
    });

    await transcriptShows(canvasElement, "streamed reply");

    await userEvent.type(composer(canvasElement), "second");
    const send = canvas.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);

    await waitFor(async () =>
      expect(await sentBodies(SEND_ROUTE)).toHaveLength(2),
    );
    const [, second] = await sentBodies(SEND_ROUTE);
    await expect(second).not.toHaveProperty("selector");
    await expect(second).toMatchObject({
      message: { parts: [{ type: "text", text: "second" }] },
    });
  },
};

const uploadAttachment = mocked(uploads.uploadAttachment);

const VISION: AvailableModel = {
  id: "system:openai:vision",
  source: "system",
  name: "Vision",
  contextWindowTokens: 400_000,
  input: ["text", "image"],
};

/** The stored descriptor of an uploaded `name`, under `id`. */
function uploaded(id: string, name: string): MediaDescriptor {
  return {
    id,
    locator: `media://${id}`,
    mediaType: "image/png",
    name,
    width: 4,
    height: 4,
    byteSize: 68,
    model: { mediaType: "image/png", width: 4, height: 4, byteSize: 68 },
  };
}

/**
 * On a vision model, two pasted images upload, and a message of images alone
 * goes out as their file parts, in paste order and without a text part; the
 * composer's attached row clears once it is sent.
 *
 * @summary an image-only message sends its file parts
 */
export const SendsImageOnlyMessage: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  tags: ["ai-generated"],
  beforeEach: () => {
    useModelsQuery.mockReturnValue({
      data: {
        defaultSelector: VISION.id,
        models: [VISION],
        roles: [],
      },
      isError: false,
      isPending: false,
      isSuccess: true,
    });

    const ids = [
      "0192f4a8-7c1e-7d3a-9b2f-3c4d5e6f7a01",
      "0192f4a8-7c1e-7d3a-9b2f-3c4d5e6f7a02",
    ];

    uploadAttachment.mockImplementation((file: File) => {
      const id = ids.shift();

      if (id === undefined) throw new Error("unexpected extra upload");

      return Promise.resolve(uploaded(id, file.name));
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    const send = canvas.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());

    const files = new DataTransfer();

    for (const name of ["a.png", "b.png"]) {
      files.items.add(new File(["png"], name, { type: "image/png" }));
    }

    await userEvent.click(input);
    await userEvent.paste(files);
    const form = input.closest("form");

    if (form === null) throw new Error("expected the composer form");

    const list = await within(form).findByRole("list", {
      name: "Attachments",
    });

    await waitFor(() =>
      expect(within(list).queryAllByRole("status")).toEqual([]),
    );
    await userEvent.click(send);

    await waitFor(() => expect(sentRoutes()).toEqual([SEND_ROUTE]));
    const body = await sentBody(SEND_ROUTE);
    await expect(body).toMatchObject({
      selector: VISION.id,
      message: {
        parts: [
          {
            type: "file",
            mediaType: "image/png",
            url: "media://0192f4a8-7c1e-7d3a-9b2f-3c4d5e6f7a01",
            filename: "a.png",
          },
          {
            type: "file",
            mediaType: "image/png",
            url: "media://0192f4a8-7c1e-7d3a-9b2f-3c4d5e6f7a02",
            filename: "b.png",
          },
        ],
      },
    });
    await expect(body.message.parts).toHaveLength(2);
    await waitFor(() =>
      expect(within(form).queryByRole("list", { name: "Attachments" })).toBe(
        null,
      ),
    );
  },
};

/** An HTTP refusal restores both parts of the draft for an owner's retry. */
export const RefusedSendRestoresTextAndImage: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  parameters: contrastKnownIssue232,
  beforeEach: () => {
    useModelsQuery.mockReturnValue({
      data: {
        defaultSelector: VISION.id,
        models: [VISION],
        roles: [],
      },
      isError: false,
      isPending: false,
      isSuccess: true,
    });
    uploadAttachment.mockImplementation((file: File) =>
      Promise.resolve(
        uploaded("0192f4a8-7c1e-7d3a-9b2f-3c4d5e6f7a01", file.name),
      ),
    );
    routeAlso({
      [SEND_ROUTE]: () =>
        Promise.resolve(jsonResponse({ message: "Send was refused" }, 422)),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    const files = new DataTransfer();

    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      ),
      (character) => character.charCodeAt(0),
    );

    files.items.add(new File([png], "draft.png", { type: "image/png" }));
    await userEvent.click(input);
    await userEvent.type(input, "Inspect this draft");
    await userEvent.paste(files);
    const form = input.closest("form");

    if (form === null) throw new Error("expected the composer form");
    const list = await within(form).findByRole("list", { name: "Attachments" });
    await waitFor(() =>
      expect(within(list).queryAllByRole("status")).toEqual([]),
    );
    await userEvent.click(canvas.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(input).toHaveValue("Inspect this draft"));

    const restoredImage = within(
      await within(form).findByRole("list", { name: "Attachments" }),
    ).getByRole("img", { name: "draft.png" });

    await expect(restoredImage).toBeVisible();
    await waitFor(() =>
      expect(restoredImage).toHaveProperty("naturalWidth", 1),
    );
    await expect(
      canvas.getByRole("button", { name: "Send message" }),
    ).toBeEnabled();
    await expect(
      within(canvas.getByRole("log")).queryByText("Inspect this draft"),
    ).not.toBeInTheDocument();
    // The refusal's reason stays on screen beside the restored draft.
    await expect(canvas.getByText(/Send was refused/)).toBeVisible();
  },
};

/** Serves a two-model catalog whose default is GPT-5.4 mini. */
function serveTwoModelCatalog(gpt54: AvailableModel = GPT_5_4) {
  useModelsQuery.mockReturnValue({
    data: {
      defaultSelector: GPT_5_4_MINI.id,
      models: [GPT_5_4_MINI, gpt54],
      roles: [],
    },
    isError: false,
    isPending: false,
    isSuccess: true,
  });
}

/** Waits until the opened chat's history shows `text` and the page has sent
 *  exactly `routes` (default: the opened chat's own). */
async function settledChat(
  canvasElement: HTMLElement,
  routes: Array<string> = OPEN_CHAT_ROUTES,
  text = "Reply from history",
) {
  const canvas = within(canvasElement);
  await readyComposer(canvasElement);
  await waitFor(() =>
    expect(within(canvas.getByRole("log")).getByText(text)).toBeVisible(),
  );
  await waitFor(() => expect(chatRoutes()).toEqual(routes));
}

/** Waits for the settled chat, then returns the model selector. */
async function settledModelSelector(canvasElement: HTMLElement) {
  await settledChat(canvasElement);

  return within(canvasElement).getByRole("combobox", {
    name: /^Select model/,
  });
}

/** The role catalog the selection stories serve: `@coding` chains Codex to
 *  Claude Sonnet, and the default names it. */
const CODEX: AvailableModel = {
  id: "system:openai:codex",
  source: "system",
  name: "Codex",
  contextWindowTokens: 400_000,
  input: ["text"],
};

const CLAUDE_SONNET: AvailableModel = {
  id: "system:anthropic:sonnet",
  source: "system",
  name: "Claude Sonnet",
  contextWindowTokens: 400_000,
  input: ["text"],
};

function serveRoleCatalog() {
  useModelsQuery.mockReturnValue({
    data: {
      defaultSelector: "@coding",
      models: [GPT_5_4_MINI, CODEX, CLAUDE_SONNET],
      roles: [
        {
          selector: "@coding",
          candidates: [
            { modelId: CODEX.id, paid: false },
            { modelId: CLAUDE_SONNET.id, paid: true },
          ],
        },
        {
          selector: "@fast",
          candidates: [{ modelId: GPT_5_4_MINI.id, paid: false }],
        },
      ],
    },
    isError: false,
    isPending: false,
    isSuccess: true,
  });
}

/**
 * Opening a chat shows the selection the Chat stores — not the model its last
 * reply happened to use, and not the catalog default.
 *
 * @summary the Chat's stored selector is shown
 */
export const ShowsStoredSelection: Story = {
  tags: ["ai-generated"],
  parameters: {
    modelSelection: { selector: GPT_5_4.id, effort: null },
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  beforeEach: () => serveTwoModelCatalog(),
  play: async ({ canvasElement }) => {
    const selector = await settledModelSelector(canvasElement);
    await expect(selector).toHaveAccessibleName("Select model, GPT-5.4");
  },
};

/**
 * A Chat that stores only a role shows the role itself: the picker is where
 * the owner sees `@coding`, while the model it resolves to is admission's
 * business.
 *
 * @summary a stored role shows the role selector
 */
export const ShowsStoredRole: Story = {
  tags: ["ai-generated"],
  parameters: {
    modelSelection: { selector: "@coding", effort: null },
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  beforeEach: serveRoleCatalog,
  play: async ({ canvasElement }) => {
    const selector = await settledModelSelector(canvasElement);
    await expect(selector).toHaveAccessibleName("Select model, @coding");
  },
};

/**
 * A stored selector the config no longer offers shows the catalog default —
 * the same fallback admission takes for a send that names nothing.
 *
 * @summary a retired stored selector shows the default
 */
export const StoredSelectionLeftCatalogShowsDefault: Story = {
  tags: ["ai-generated"],
  parameters: {
    modelSelection: { selector: "system:openai:retired-model", effort: null },
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  beforeEach: () => serveTwoModelCatalog(),
  play: async ({ canvasElement }) => {
    const selector = await settledModelSelector(canvasElement);
    await expect(selector).toHaveAccessibleName("Select model, GPT-5.4 mini");
  },
};

/**
 * Opening a chat shows the effort it stores rather than the model's default
 * effort.
 *
 * @summary the Chat's stored effort is shown
 */
export const ShowsStoredEffort: Story = {
  tags: ["ai-generated"],
  parameters: {
    modelSelection: { selector: GPT_5_4.id, effort: "high" },
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  beforeEach: () =>
    serveTwoModelCatalog({
      ...GPT_5_4,
      reasoning: {
        effortLevels: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
        defaultEffort: "low",
        cacheInvalidatedByEffortChange: false,
      },
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const selector = await settledModelSelector(canvasElement);
    await expect(selector).toHaveAccessibleName("Select model, GPT-5.4");
    await expect(
      canvas.getByRole("button", { name: "Reasoning effort, High" }),
    ).toBeVisible();
  },
};

/** A hold two hours out, so the story's `revertAt` is ahead of every run. */
const HOLD_REVERT_AT = new Date(Date.now() + 2 * 60 * 60 * 1000);

/**
 * A Chat held on a fallback model shows the role, the held model, and the
 * local time it returns to the role — the spec's "A held Chat in the
 * picker". The picker's roles and models follow.
 *
 * @summary a held Chat shows its role, held model, and revert time
 */
export const HeldChatInPicker: Story = {
  tags: ["ai-generated"],
  parameters: {
    modelSelection: {
      selector: "@coding",
      effort: null,
      hold: {
        selector: "@coding",
        modelId: CLAUDE_SONNET.id,
        effort: null,
        revertAt: HOLD_REVERT_AT.toISOString(),
      },
    },
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  beforeEach: serveRoleCatalog,
  play: async ({ canvasElement }) => {
    const until = localTimeOf(HOLD_REVERT_AT.toISOString());
    const selector = await settledModelSelector(canvasElement);

    await expect(selector).toHaveAccessibleName(
      `Select model, @coding → Claude Sonnet until ${until}`,
    );

    await userEvent.click(selector);

    const picker = await within(document.body).findByLabelText("Model picker");

    // The preview card names the held model, not the role's primary.
    await waitFor(async () => {
      await expect(
        within(picker).getByRole("heading", { name: "Claude Sonnet" }),
      ).toBeVisible();
    });
    await expect(
      within(picker).queryByRole("heading", { name: "Codex" }),
    ).toBeNull();
  },
};

const MODES_ROUTE = "GET /api/v1/permission-modes";

const BOTH_MODES: PermissionModesResponse = {
  modes: [{ value: "default" }, { value: "bypass" }],
};

const DEFAULT_ONLY: PermissionModesResponse = { modes: [{ value: "default" }] };

const BYPASS_HISTORY = historyWithUsage({
  workspacePin: null,
  modelId: GPT_5_4_MINI.id,
  status: "completed",
  permissionMode: "bypass",
});

// #232 — the bypass trigger's destructive treatment falls below WCAG AA
// color-contrast until the token fix; every other a11y rule still runs.
const BYPASS_CHAT = {
  ...contrastKnownIssue232,
  history: BYPASS_HISTORY,
} satisfies ChatPageParameters;

/** Offers both permission modes from an already-loaded listing. */
function offerBothModes() {
  usePermissionModesQuery.mockReturnValue({
    data: BOTH_MODES,
    isError: false,
    isPending: false,
  });
}

/** The real hook's query — the preview sb.mocks the module that declares it —
 *  so a story can hold, change and refetch the listing the api serves. */
function useListedPermissionModes() {
  return useQuery({
    queryKey: permissionModeQueries.permissionModesQueryKey,
    queryFn: () =>
      listPermissionModes(
        undefined,
        createAuthenticatedBrowserFetch(globalThis.fetch),
      ),
    staleTime: 60_000,
  });
}

/** Fetches the listing from the api, which answers it with `answer`. */
function listModesFromApi(answer: () => Promise<Response>) {
  usePermissionModesQuery.mockImplementation(useListedPermissionModes);
  routeAlso({ [MODES_ROUTE]: answer });
}

/** Picks bypass from the composer's permission-mode menu. */
async function selectBypass(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  await userEvent.click(
    await canvas.findByRole("button", { name: "Permission mode, Default" }),
  );
  await userEvent.click(
    await within(document.body).findByRole("menuitemradio", {
      name: /Bypass/,
    }),
  );
  await waitFor(() =>
    expect(
      canvas.getByRole("button", { name: "Permission mode, Bypass" }),
    ).toBeVisible(),
  );
}

/**
 * Opening a chat whose last reply ran in bypass restores bypass while the
 * operator still offers it.
 *
 * @summary the last reply's bypass mode is restored
 */
export const RestoresBypass: Story = {
  tags: ["ai-generated"],
  parameters: BYPASS_CHAT,
  beforeEach: offerBothModes,
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement);
    await expect(
      await within(canvasElement).findByRole("button", {
        name: "Permission mode, Bypass",
      }),
    ).toBeVisible();
  },
};

// The held permission-mode listing, answered by the story.
let answerModes: (response: Response) => void = () => {};

/**
 * When the mode listing arrives after the history and the model catalog, the
 * page shows no mode until it does, then restores bypass rather than having
 * settled on default meanwhile.
 *
 * @summary bypass is restored once a late mode listing arrives
 */
export const RestoresBypassAfterLateListing: Story = {
  tags: ["ai-generated"],
  parameters: BYPASS_CHAT,
  beforeEach: () =>
    listModesFromApi(
      () =>
        new Promise<Response>((resolve) => {
          answerModes = resolve;
        }),
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement, [MODES_ROUTE, ...OPEN_CHAT_ROUTES]);
    await expect(
      canvas.queryByRole("button", { name: /^Permission mode/ }),
    ).toBeNull();

    answerModes(jsonResponse(BOTH_MODES));

    await expect(
      await canvas.findByRole("button", { name: "Permission mode, Bypass" }),
    ).toBeVisible();
  },
};

/**
 * The bypass restore does not wait for the model catalog: while models still
 * load, the chat already shows bypass next to the loading model selector.
 *
 * @summary bypass is restored while the model catalog loads
 */
export const RestoresBypassWhileModelsLoad: Story = {
  tags: ["ai-generated"],
  parameters: BYPASS_CHAT,
  beforeEach: () => {
    offerBothModes();
    useModelsQuery.mockReturnValue({
      data: undefined,
      isError: false,
      isPending: true,
      isSuccess: false,
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: "Permission mode, Bypass" }),
    ).toBeVisible();
    await expect(canvas.getByRole("combobox")).toHaveAccessibleName(
      "Select model",
    );
  },
};

const OTHER_CHAT_ID = "b6ed346f-2ef9-4bbe-95f9-f1f358c7b246";
const OTHER_RESUME_ROUTE = `GET /api/v1/chats/${OTHER_CHAT_ID}/stream`;
const OTHER_HISTORY_ROUTE = `GET /api/v1/chats/${OTHER_CHAT_ID}/messages`;

/** The page plus a stand-in for the sidebar link to another chat, which
 *  re-renders the page under the same chat context with that chat's id. */
function ChatSwitcher(props: ComponentProps<typeof ChatPage>) {
  const [chatId, setChatId] = useState(props.chatId);

  return (
    <>
      <button type="button" onClick={() => setChatId(OTHER_CHAT_ID)}>
        Open another chat
      </button>
      <ChatPage {...props} chatId={chatId} />
    </>
  );
}

/**
 * Bypass picked in one chat stays with that chat: opening another chat shows
 * the default mode.
 *
 * @summary bypass does not follow the user into another chat
 */
export const BypassStaysWithItsChat: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  render: (args) => <ChatSwitcher {...args} />,
  beforeEach: () => {
    offerBothModes();
    seedChatMessagesQueryData(queryClient, OTHER_CHAT_ID, {
      messages: [],
      compaction: null,
      latestRun: null,
    });
    routeAlso({
      [`GET /api/v1/chats/${OTHER_CHAT_ID}/deliveries`]: () =>
        Promise.resolve(jsonResponse({ items: [] })),
      [OTHER_RESUME_ROUTE]: () => Promise.resolve(emptyResponse()),
      [OTHER_HISTORY_ROUTE]: () =>
        Promise.resolve(jsonResponse({ messages: [] })),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement);
    await selectBypass(canvasElement);

    await userEvent.click(
      canvas.getByRole("button", { name: "Open another chat" }),
    );

    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: "Permission mode, Default" }),
      ).toBeVisible(),
    );
    await waitFor(() =>
      expect(sentRoutes()).toEqual([
        ...OPEN_CHAT_ROUTES,
        OTHER_RESUME_ROUTE,
        OTHER_HISTORY_ROUTE,
      ]),
    );
  },
};

// The listing the api serves, changed by the story between refetches.
let listedModes = BOTH_MODES;

/**
 * When the operator withdraws bypass while a chat has it selected, the
 * selection resets: the control disappears with the withdrawn choice, and when
 * bypass is offered again the chat is back on default, not silently on bypass.
 *
 * @summary a withdrawn bypass selection resets to default
 */
export const WithdrawnBypassResets: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  beforeEach: () => {
    listedModes = BOTH_MODES;
    listModesFromApi(() => Promise.resolve(jsonResponse(listedModes)));
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement, [MODES_ROUTE, ...OPEN_CHAT_ROUTES]);
    await selectBypass(canvasElement);

    // A refetch (window focus, staleness) picks up the operator's change.
    listedModes = DEFAULT_ONLY;
    await queryClient.invalidateQueries({
      queryKey: permissionModeQueries.permissionModesQueryKey,
    });
    await waitFor(() =>
      expect(
        canvas.queryByRole("button", { name: /^Permission mode/ }),
      ).toBeNull(),
    );

    listedModes = BOTH_MODES;
    await queryClient.invalidateQueries({
      queryKey: permissionModeQueries.permissionModesQueryKey,
    });
    await expect(
      await canvas.findByRole("button", { name: "Permission mode, Default" }),
    ).toBeVisible();
  },
};

// The held send, answered by the story.
let answerSend: (response: Response) => void = () => {};

/**
 * A send carries the chat's bypass selection; when the api rejects it because
 * bypass is no longer available, the chat falls back to default and re-reads
 * the mode listing.
 *
 * @summary a rejected bypass send resets to default and refetches the modes
 */
export const UnavailableBypassResets: Story = {
  tags: ["ai-generated"],
  // #232 — the transcript's destructive error alert falls below WCAG AA
  // color-contrast until the token fix; every other a11y rule still runs.
  parameters: {
    ...contrastKnownIssue232,
    history: historyWithUsage({ status: "completed" }),
  } satisfies ChatPageParameters,
  beforeEach: () => {
    listModesFromApi(() => Promise.resolve(jsonResponse(BOTH_MODES)));
    routeAlso({
      [SEND_ROUTE]: () =>
        new Promise<Response>((resolve) => {
          answerSend = resolve;
        }),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const opened = [MODES_ROUTE, ...OPEN_CHAT_ROUTES];
    await settledChat(canvasElement, opened);
    await selectBypass(canvasElement);

    await userEvent.type(composer(canvasElement), "follow-up");
    const send = canvas.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);
    await waitFor(() => expect(sentRoutes()).toEqual([...opened, SEND_ROUTE]));
    await expect(await sentBody(SEND_ROUTE)).toMatchObject({
      permissionMode: "bypass",
    });

    answerSend(
      jsonResponse(
        {
          statusCode: 422,
          error: "Unprocessable Entity",
          message: "Permission mode is no longer available",
          code: "permission_mode_not_available",
        },
        422,
      ),
    );

    await expect(
      await canvas.findByRole("button", { name: "Permission mode, Default" }),
    ).toBeVisible();
    // The rejection re-reads the listing, then the history — once for the
    // error and once for the errored finish.
    await waitFor(() =>
      expect(sentRoutes()).toEqual([
        ...opened,
        SEND_ROUTE,
        MODES_ROUTE,
        HISTORY_ROUTE,
        HISTORY_ROUTE,
      ]),
    );
  },
};

const TARGET_HASH = "#msg-900";

// Query strings of the history read for a #msg-900 target and of the ordinary
// newest-page read.
const TARGET_QUERY = "?limit=100&targetSeq=900";
const LATEST_QUERY = "?limit=100";

/** Assistant replies, each `[id, seq, text]`, as the history api returns them. */
function replies(
  ...rows: Array<[id: string, seq: number, text: string]>
): Array<ChatMessageResponse> {
  return rows.map(([id, seq, text]) =>
    rawChatMessage({
      id,
      chatId: CHAT_ID,
      role: "assistant",
      seq,
      parts: [{ type: "text", text }],
    }),
  );
}

// The server seeds the chat's newest page; the window around a #msg-N target
// is a read only the browser sends, since the server never sees the fragment.
const NEWEST = replies(["newest", 990, "newest"]);

const TARGET_WINDOW = replies(
  ["older", 701, "older target context"],
  ["target", 900, "target answer"],
);

const TARGET_CHAT = {
  hash: TARGET_HASH,
  history: NEWEST,
} satisfies ChatPageParameters;

// #232 — the destructive "Message unavailable" alert falls below WCAG AA
// color-contrast until the token fix; every other a11y rule still runs.
const UNAVAILABLE_TARGET_CHAT = {
  ...contrastKnownIssue232,
  ...TARGET_CHAT,
} satisfies ChatPageParameters;

/** Answers with `messages` as one history page. */
function historyPage(messages: Array<ChatMessageResponse>) {
  return () => Promise.resolve(jsonResponse({ messages }));
}

/** Answers history reads that carry `targetSeq` with `target`, and the
 *  ordinary newest-page read with `latest`. */
function routeHistory(
  target: () => Promise<Response>,
  latest: () => Promise<Response>,
) {
  routeAlso({
    [HISTORY_ROUTE]: (input) =>
      new URL(requestOf(input).url).searchParams.has("targetSeq")
        ? target()
        : latest(),
  });
}

/** The query string of every history read sent so far, in order. */
function sentHistoryQueries() {
  return fetchMock.mock.calls.flatMap(([input]) =>
    routeOf(input) === HISTORY_ROUTE
      ? [new URL(requestOf(input).url).search]
      : [],
  );
}

/** The page's URL past the origin: path, query and fragment. */
function pageUrl() {
  const { pathname, search, hash } = window.location;

  return `${pathname}${search}${hash}`;
}

/** Waits until the transcript shows `text`. */
async function transcriptShows(canvasElement: HTMLElement, text: string) {
  await waitFor(() =>
    expect(
      within(within(canvasElement).getByRole("log")).getByText(text),
    ).toBeVisible(),
  );
}

/** Loads the markdown chunks and waits for the target window's answer. */
async function openedTarget(canvasElement: HTMLElement) {
  await readyComposer(canvasElement);
  await transcriptShows(canvasElement, "target answer");
}

/** Types a follow-up into the composer and sends it. */
async function sendFollowUp(canvasElement: HTMLElement) {
  await userEvent.type(composer(canvasElement), "follow-up");

  const send = within(canvasElement).getByRole("button", {
    name: "Send message",
  });

  await waitFor(() => expect(send).toBeEnabled());
  await userEvent.click(send);
}

/** A reply streamed the way the api streams it, as AG-UI events; the stream
 *  ends once `ended` settles. */
function streamedReply(
  ended: Promise<void> = Promise.resolve(),
  messageId = "reply-1",
) {
  const run = new AgUiRunEvents(messageId);

  return agUiStreamResponse(async (writer) => {
    writer.write([
      run.started(),
      run.textStart(),
      run.textDelta("streamed reply"),
    ]);
    await ended;
    // The api's terminal event is the run's completion marker; the client
    // reads it to tell a finished turn from a cut stream (#1284).
    writer.write([run.textEnd(), run.finished()]);
  });
}

/** The `#msg-N` link anchors in the transcript, in order. */
function messageAnchors(canvasElement: HTMLElement) {
  return [...canvasElement.querySelectorAll('[id^="msg-"]')].map(
    (element) => element.id,
  );
}

// The held #msg-900 window read, answered by the story.
let answerTarget: (response: Response) => void = () => {};

/**
 * Opening a chat at `#msg-900` mounts nothing until the window around that
 * message arrives — never the newest page the server seeded — then shows
 * that window.
 *
 * @summary a #msg-N link opens the target window, not the newest page
 */
export const OpensTargetMessage: Story = {
  tags: ["ai-generated"],
  parameters: TARGET_CHAT,
  beforeEach: () =>
    routeHistory(
      () =>
        new Promise<Response>((resolve) => {
          answerTarget = resolve;
        }),
      historyPage(NEWEST),
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(sentRoutes()).toEqual([HISTORY_ROUTE]));
    await expect(sentHistoryQueries()).toEqual([TARGET_QUERY]);
    await expect(canvas.queryByText("newest")).toBeNull();
    await expect(
      canvas.queryByPlaceholderText("Describe a task or ask a question"),
    ).toBeNull();

    answerTarget(jsonResponse({ messages: TARGET_WINDOW }));

    await openedTarget(canvasElement);
    await transcriptShows(canvasElement, "older target context");
    await expect(canvas.queryByText("newest")).toBeNull();
    await expect(sentRoutes()).toEqual([HISTORY_ROUTE]);
    // Each durable message carries its `#msg-N` link anchor.
    await expect(messageAnchors(canvasElement)).toEqual(["msg-701", "msg-900"]);
    await expect(canvasElement.querySelector("#msg-900")).toHaveTextContent(
      "target answer",
    );
  },
};

/** The closed "Message unavailable" state: no composer, no newest page, and
 *  only the one target read sent. */
async function closedTarget(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  await expect(
    within(await canvas.findByRole("alert")).getByText("Message unavailable"),
  ).toBeVisible();
  await expect(
    canvas.queryByPlaceholderText("Describe a task or ask a question"),
  ).toBeNull();
  await expect(canvas.queryByText("newest")).toBeNull();
  await expect(sentRoutes()).toEqual([HISTORY_ROUTE]);
  await expect(sentHistoryQueries()).toEqual([TARGET_QUERY]);
}

/** Answers the target read with the api's `status` error. */
function failTargetRead(status: 404 | 500) {
  routeHistory(
    () =>
      Promise.resolve(
        jsonResponse(
          {
            statusCode: status,
            error: status === 404 ? "Not Found" : "Internal Server Error",
            message: "Message not available",
          },
          status,
        ),
      ),
    historyPage(NEWEST),
  );
}

/**
 * A target the api no longer has (404) closes the page on a "Message
 * unavailable" alert, with no composer and no fallback to the newest page.
 *
 * @summary a missing target shows Message unavailable and no composer
 */
export const TargetNotFound: Story = {
  tags: ["ai-generated"],
  parameters: UNAVAILABLE_TARGET_CHAT,
  beforeEach: () => failTargetRead(404),
  play: async ({ canvasElement }) => closedTarget(canvasElement),
};

/**
 * A target read the api fails (500) closes the page the same way.
 *
 * @summary a failed target read shows Message unavailable and no composer
 */
export const TargetReadFails: Story = {
  tags: ["ai-generated"],
  parameters: UNAVAILABLE_TARGET_CHAT,
  beforeEach: () => failTargetRead(500),
  play: async ({ canvasElement }) => closedTarget(canvasElement),
};

/**
 * A `#msg-N` link into a chat that does not exist stays closed on the alert
 * rather than opening a fresh draft's composer.
 *
 * @summary a target in a missing chat does not open a fresh draft
 */
export const TargetInMissingChat: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  tags: ["ai-generated"],
  parameters: UNAVAILABLE_TARGET_CHAT,
  beforeEach: () => failTargetRead(404),
  play: async ({ canvasElement }) => closedTarget(canvasElement),
};

/**
 * Leaving an unavailable target for the chat itself (the fragment cleared)
 * replaces the alert with the chat's newest page.
 *
 * @summary clearing the target after an error opens the newest page
 */
export const ClearedTargetOpensLatest: Story = {
  tags: ["ai-generated"],
  // The alert is gone by the end, so every a11y rule runs.
  parameters: TARGET_CHAT,
  beforeEach: () => failTargetRead(404),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await closedTarget(canvasElement);

    window.history.replaceState(window.history.state, "", `/chat/${CHAT_ID}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    await readyComposer(canvasElement);
    await transcriptShows(canvasElement, "newest");
    await expect(canvas.queryByRole("alert")).toBeNull();
    await waitFor(() =>
      expect(sentRoutes()).toEqual([HISTORY_ROUTE, ...OPEN_CHAT_ROUTES]),
    );
    await expect(sentHistoryQueries()).toEqual([TARGET_QUERY, LATEST_QUERY]);
  },
};

/**
 * Without a `#msg-N` fragment the chat opens on its newest page and never
 * asks for a target window.
 *
 * @summary no fragment opens the newest page
 */
export const OpensLatestWithoutTarget: Story = {
  tags: ["ai-generated"],
  parameters: { history: NEWEST } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    await readyComposer(canvasElement);
    await transcriptShows(canvasElement, "newest");
    await waitFor(() => expect(sentRoutes()).toEqual(OPEN_CHAT_ROUTES));
    await expect(sentHistoryQueries()).toEqual([LATEST_QUERY]);
  },
};

/**
 * Sending from a target window moves the URL to the hashless sent-draft
 * route at once, while the window itself stays on screen with the follow-up
 * as long as the reply is in flight.
 *
 * @summary a target send in flight keeps the window and drops the fragment
 */
export const TargetSendInFlight: Story = {
  tags: ["ai-generated"],
  parameters: TARGET_CHAT,
  beforeEach: () =>
    routeHistory(historyPage(TARGET_WINDOW), historyPage(NEWEST)),
  play: async ({ canvasElement }) => {
    await openedTarget(canvasElement);
    await sendFollowUp(canvasElement);

    await waitFor(() =>
      expect(sentRoutes()).toEqual([HISTORY_ROUTE, SEND_ROUTE]),
    );
    await expect(await sentBody(SEND_ROUTE)).toMatchObject({
      message: { parts: [{ type: "text", text: "follow-up" }] },
    });
    await expect(pageUrl()).toBe(`/chat/${CHAT_ID}?draft=sent`);
    await transcriptShows(canvasElement, "follow-up");
    await transcriptShows(canvasElement, "older target context");
    await transcriptShows(canvasElement, "target answer");
    // The live follow-up has no seq yet, so it carries no link anchor.
    await expect(messageAnchors(canvasElement)).toEqual(["msg-701", "msg-900"]);
  },
};

/**
 * Once the reply to a target send finishes, the page leaves the target
 * window for the chat's newest page, and the URL drops the draft marker.
 *
 * @summary a finished target send opens the newest page
 */
export const TargetSendFinishOpensLatest: Story = {
  tags: ["ai-generated"],
  parameters: TARGET_CHAT,
  beforeEach: () => {
    routeHistory(
      historyPage(TARGET_WINDOW),
      historyPage(
        replies(
          ["target", 900, "target answer"],
          ["latest", 1000, "latest durable answer"],
        ),
      ),
    );
    routeAlso({
      [SEND_ROUTE]: () =>
        new Promise<Response>((resolve) => {
          answerSend = resolve;
        }),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openedTarget(canvasElement);
    await sendFollowUp(canvasElement);
    await waitFor(() => expect(pageUrl()).toBe(`/chat/${CHAT_ID}?draft=sent`));

    answerSend(streamedReply());

    await transcriptShows(canvasElement, "latest durable answer");
    await expect(canvas.queryByText("older target context")).toBeNull();
    await expect(pageUrl()).toBe(`/chat/${CHAT_ID}`);
    // The finish re-reads the target window; the newest page then opens:
    // probed for a run to resume (204: none), read, and re-read.
    await waitFor(() =>
      expect(sentRoutes()).toEqual([
        HISTORY_ROUTE,
        SEND_ROUTE,
        HISTORY_ROUTE,
        RESUME_ROUTE,
        HISTORY_ROUTE,
        HISTORY_ROUTE,
      ]),
    );
    await expect(sentHistoryQueries()).toEqual([
      TARGET_QUERY,
      TARGET_QUERY,
      LATEST_QUERY,
      LATEST_QUERY,
    ]);
  },
};

// Released by the story once the remounted page shows the pre-send snapshot.
let releaseLatestMode: () => void = () => {};

/**
 * #1084: after a target send finishes, the newest page can still be the
 * pre-send snapshot, whose last reply ran in bypass. The composer keeps the
 * permission mode the send used — the default here — over that snapshot and
 * once the post-send page arrives, instead of restoring the last turn's.
 *
 * @summary a finished target send keeps its permission mode
 */
export const TargetSendKeepsPermissionMode: Story = {
  tags: ["ai-generated"],
  parameters: {
    hash: TARGET_HASH,
    history: historyWithUsage({
      workspacePin: null,
      status: "completed",
      modelId: GPT_5_4_MINI.id,
      permissionMode: "bypass",
    }),
  } satisfies ChatPageParameters,
  beforeEach: () => {
    offerBothModes();

    const latest = new Promise<void>((resolve) => {
      releaseLatestMode = resolve;
    });

    routeHistory(historyPage(TARGET_WINDOW), () =>
      latest.then(() =>
        jsonResponse({
          messages: [
            ...replies(["target", 900, "target answer"]),
            rawChatMessage({
              id: "latest",
              chatId: CHAT_ID,
              role: "assistant",
              seq: 1000,
              parts: [{ type: "text", text: "latest durable answer" }],
              usage: {
                workspacePin: null,
                status: "completed",
                modelId: GPT_5_4_MINI.id,
                permissionMode: "bypass",
              },
            }),
          ],
        }),
      ),
    );
    routeAlso({ [SEND_ROUTE]: () => Promise.resolve(streamedReply()) });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openedTarget(canvasElement);
    await sendFollowUp(canvasElement);

    await transcriptShows(canvasElement, "Reply from history");
    await expect(
      canvas.getByRole("button", { name: "Permission mode, Default" }),
    ).toBeVisible();

    releaseLatestMode();

    await transcriptShows(canvasElement, "latest durable answer");
    await expect(
      canvas.getByRole("button", { name: "Permission mode, Default" }),
    ).toBeVisible();
  },
};

const AFTER_INTERRUPTION = replies(
  ["target", 900, "target answer"],
  ["latest", 1000, "latest after interruption"],
);

/** After an interrupted target send, the page opens the newest page on the
 *  hashless sent-draft route and probes for the run to resume. Each of the
 *  engine's `reports` of the failure first re-reads the target window. */
async function recoveredFromInterruption(
  canvasElement: HTMLElement,
  reports: number,
) {
  await transcriptShows(canvasElement, "latest after interruption");
  await expect(
    within(canvasElement).queryByText("older target context"),
  ).toBeNull();
  await expect(pageUrl()).toBe(`/chat/${CHAT_ID}?draft=sent`);
  const rereads = Array.from({ length: reports }, () => HISTORY_ROUTE);
  await waitFor(() =>
    expect(sentRoutes()).toEqual([
      HISTORY_ROUTE,
      SEND_ROUTE,
      ...rereads,
      RESUME_ROUTE,
      HISTORY_ROUTE,
      HISTORY_ROUTE,
    ]),
  );
  await expect(sentHistoryQueries()).toEqual([
    TARGET_QUERY,
    ...rereads.map(() => TARGET_QUERY),
    LATEST_QUERY,
    LATEST_QUERY,
  ]);
}

/**
 * When the api fails a target send, the page keeps the recovery route —
 * hashless and still marked sent — opens the newest page, and probes for the
 * run, which may still be running server-side.
 *
 * @summary a failed target send recovers onto the newest page
 */
export const TargetSendErrorRecovers: Story = {
  tags: ["ai-generated"],
  parameters: TARGET_CHAT,
  beforeEach: () => {
    routeHistory(historyPage(TARGET_WINDOW), historyPage(AFTER_INTERRUPTION));
    routeAlso({
      [SEND_ROUTE]: () =>
        Promise.resolve(
          jsonResponse(
            {
              statusCode: 500,
              error: "Internal Server Error",
              message: "Internal server error",
            },
            500,
          ),
        ),
    });
  },
  play: async ({ canvasElement }) => {
    await openedTarget(canvasElement);
    await sendFollowUp(canvasElement);
    // The engine reports the failure twice: as an error, then an errored finish.
    await recoveredFromInterruption(canvasElement, 2);
  },
};

/**
 * A network drop during a target send recovers the same way.
 *
 * @summary a disconnected target send recovers onto the newest page
 */
export const TargetSendDisconnectRecovers: Story = {
  tags: ["ai-generated"],
  parameters: TARGET_CHAT,
  beforeEach: () => {
    routeHistory(historyPage(TARGET_WINDOW), historyPage(AFTER_INTERRUPTION));
    routeAlso({
      [SEND_ROUTE]: () => Promise.reject(new TypeError("Failed to fetch")),
    });
  },
  play: async ({ canvasElement }) => {
    await openedTarget(canvasElement);
    await sendFollowUp(canvasElement);
    // As an error, then a disconnected finish.
    await recoveredFromInterruption(canvasElement, 2);
  },
};

/**
 * Stopping a target send's reply mid-stream recovers the same way.
 *
 * @summary a stopped target send recovers onto the newest page
 */
export const TargetSendStopRecovers: Story = {
  tags: ["ai-generated"],
  parameters: TARGET_CHAT,
  beforeEach: () => {
    routeHistory(historyPage(TARGET_WINDOW), historyPage(AFTER_INTERRUPTION));
    // The reply streams until the user stops it.
    routeAlso({
      [SEND_ROUTE]: () =>
        Promise.resolve(streamedReply(new Promise<void>(() => {}))),
    });
    // Stop cancels the reply's run, then closes the stream.
    runIdToCancel.mockReturnValue("reply-1");
    cancelRun.mockResolvedValue(undefined);
  },
  play: async ({ canvasElement }) => {
    await openedTarget(canvasElement);
    await sendFollowUp(canvasElement);
    await transcriptShows(canvasElement, "streamed reply");

    await userEvent.click(
      within(canvasElement).getByRole("button", { name: "Stop generation" }),
    );

    // A stop is no error: the engine reports only the aborted finish.
    await recoveredFromInterruption(canvasElement, 1);
  },
};

/** Conversation rows, each `[role, seq, text]`, as the history api returns
 *  them. */
function turns(
  ...rows: Array<[role: "user" | "assistant", seq: number, text: string]>
): Array<ChatMessageResponse> {
  return rows.map(([role, seq, text]) =>
    rawChatMessage({
      id: `${role}-${seq}`,
      chatId: CHAT_ID,
      role,
      seq,
      parts: [{ type: "text", text }],
    }),
  );
}

/** The checkpoint compaction leaves once it summarized `absorbedMessageCount`
 *  messages through seq `absorbedThroughSeq`. */
function compactedThrough(
  absorbedThroughSeq: number,
  absorbedMessageCount: number,
): Compaction {
  return {
    absorbedThroughSeq,
    absorbedMessageCount,
    summary: "Earlier turns summarized.",
    createdAt: "2026-07-06T00:00:00.000Z",
    stats: { beforeTokens: null, afterTokens: null, modelId: null },
  };
}

/** That checkpoint's own row at `seq` in the history api's answer. The
 *  history re-read derives the compaction boundary from this row. */
function checkpointRow(seq: number, compaction: Compaction) {
  return rawChatMessage({
    id: `checkpoint-${seq}`,
    chatId: CHAT_ID,
    role: "checkpoint",
    seq,
    ...compaction,
  });
}

/** The transcript's "Context compacted" boundary. */
function compactionBoundary(canvasElement: HTMLElement) {
  return within(canvasElement).getByRole("button", {
    name: /^Context compacted/,
  });
}

/** The transcript element showing `text`. */
function transcriptText(canvasElement: HTMLElement, text: string | RegExp) {
  return within(within(canvasElement).getByRole("log")).getByText(text);
}

/** Whether `first` comes before `second` in the page. */
function precedes(first: Node, second: Node) {
  return Boolean(
    first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
}

const THROUGH_HELLO = compactedThrough(2, 2);

/**
 * A reopened chat that compaction summarized shows a "Context compacted"
 * boundary with the summarized message count, between the last summarized
 * message and the first one after it. Its history renders through the same
 * cache the server page seeds and the history api refreshes.
 *
 * @summary a compacted chat shows its boundary after the summarized turns
 */
export const CompactedHistory: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [
      ...turns(["user", 1, "hi"], ["assistant", 2, "hello"]),
      checkpointRow(3, THROUGH_HELLO),
      ...turns(["user", 4, "more"]),
    ],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "more");
    const boundary = compactionBoundary(canvasElement);
    await expect(boundary).toHaveTextContent("2 messages");
    await expect(
      precedes(transcriptText(canvasElement, "hello"), boundary),
    ).toBe(true);
    await expect(
      precedes(boundary, transcriptText(canvasElement, "more")),
    ).toBe(true);
  },
};

const THROUGH_48 = compactedThrough(48, 1);

/**
 * When every loaded message came after the summarized span, the boundary
 * opens the transcript; a single summarized message reads in the singular.
 *
 * @summary the boundary sits on top when the window is all post-compaction
 */
export const CompactionAtTop: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [
      checkpointRow(49, THROUGH_48),
      ...turns(["user", 50, "hi"], ["assistant", 51, "hello"]),
    ],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "hello");
    const boundary = compactionBoundary(canvasElement);
    await expect(boundary).toHaveTextContent(/1 message$/);
    await expect(precedes(boundary, transcriptText(canvasElement, "hi"))).toBe(
      true,
    );
  },
};

const THROUGH_202 = compactedThrough(202, 3);

/**
 * When every loaded message is inside the summarized span, the boundary
 * closes the transcript.
 *
 * @summary the boundary sits at the bottom when the window is all summarized
 */
export const CompactionAtBottom: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [
      ...turns(
        ["user", 200, "turn 200"],
        ["assistant", 201, "turn 201"],
        ["user", 202, "turn 202"],
      ),
      checkpointRow(203, THROUGH_202),
    ],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "turn 202");
    await expect(
      precedes(
        transcriptText(canvasElement, "turn 202"),
        compactionBoundary(canvasElement),
      ),
    ).toBe(true);
  },
};

const CHAT_START = turns(["user", 1, "hi"], ["assistant", 2, "hello"]);

/** The history after the sent turn, compacted through "hello": the user turn
 *  persists under its client id, the reply carries its run's id. */
async function compactedAfterSend() {
  const { message }: { message: { id: string } } = await sentBody(SEND_ROUTE);

  return [
    ...CHAT_START,
    checkpointRow(3, THROUGH_HELLO),
    rawChatMessage({
      id: message.id,
      chatId: CHAT_ID,
      role: "user",
      seq: 4,
      parts: [{ type: "text", text: "follow-up" }],
    }),
    rawChatMessage({
      id: "assistant-5",
      chatId: CHAT_ID,
      role: "assistant",
      seq: 5,
      parts: [{ type: "text", text: "streamed reply" }],
      usage: { runId: "reply-1" },
    }),
  ];
}

/**
 * A compaction that lands during a turn shows up once the reply finishes,
 * without a reload: the finished turn re-reads the history, which now carries
 * the checkpoint.
 *
 * @summary a compaction during a turn appears once the reply finishes
 */
export const CompactionLandsMidConversation: Story = {
  tags: ["ai-generated"],
  parameters: { history: CHAT_START } satisfies ChatPageParameters,
  beforeEach: () =>
    routeAlso({
      [SEND_ROUTE]: () => Promise.resolve(streamedReply()),
      [HISTORY_ROUTE]: async () =>
        jsonResponse({
          messages: sentRoutes().includes(SEND_ROUTE)
            ? await compactedAfterSend()
            : CHAT_START,
        }),
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "hello");
    await expect(
      canvas.queryByRole("button", { name: /^Context compacted/ }),
    ).toBeNull();

    await sendFollowUp(canvasElement);

    await waitFor(() =>
      expect(compactionBoundary(canvasElement)).toHaveTextContent("2 messages"),
    );
    await expect(
      precedes(
        transcriptText(canvasElement, "hello"),
        compactionBoundary(canvasElement),
      ),
    ).toBe(true);
    await expect(
      precedes(
        compactionBoundary(canvasElement),
        transcriptText(canvasElement, "follow-up"),
      ),
    ).toBe(true);
    await expect(sentRoutes()).toEqual([
      ...OPEN_CHAT_ROUTES,
      SEND_ROUTE,
      HISTORY_ROUTE,
    ]);
  },
};

const RUN_ID = "11111111-2222-4333-8444-555555555555";

/** A server-authored context part from `producer`, as the api persists it on
 *  the user message whose run it shaped. */
function contextPart<Payload>(
  producer: string,
  payload: Payload,
  reminder: string,
) {
  return {
    type: "data-context" as const,
    data: {
      v: 1,
      producer,
      form: "notice",
      runId: RUN_ID,
      payload,
      text: `<system-reminder producer="${producer}" form="notice">${reminder}</system-reminder>`,
    },
  };
}

const MODEL_CHANGE = contextPart(
  "effective-context-change",
  { cause: "model", fromModelId: "model-a", toModelId: "model-b" },
  "model changed",
);

/**
 * A run that switched models shows a "Model changed" boundary right before
 * the user message that triggered it.
 *
 * @summary the model switch boundary precedes its triggering message
 */
export const ModelSwitchBoundary: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [
      ...turns(["assistant", 1, "Earlier answer"]),
      rawChatMessage({
        id: "user-2",
        chatId: CHAT_ID,
        role: "user",
        seq: 2,
        parts: [MODEL_CHANGE, { type: "text", text: "Triggering request" }],
      }),
    ],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "Triggering request");

    const boundary = canvas.getByRole("button", {
      name: "Model changed from model-a to model-b",
    });

    await expect(
      precedes(transcriptText(canvasElement, "Earlier answer"), boundary),
    ).toBe(true);
    await expect(
      precedes(boundary, transcriptText(canvasElement, "Triggering request")),
    ).toBe(true);
    await expect(canvas.queryByText(/unsupported part type/i)).toBeNull();
  },
};

const MODEL_FAILOVER = contextPart(
  "effective-context-change",
  {
    cause: "failover",
    fromModelId: "model-a",
    toModelId: "model-b",
    failureClass: "overloaded",
  },
  "model failed over",
);

/**
 * A reload after a switch: the history read carries the failover host message,
 * so the transcript shows the closed reply, the boundary naming the failure,
 * the host message, and the new model's reply — with no live connection
 * (model-roles "A reload after a switch").
 *
 * @summary a stored failover boundary names its failure label
 */
export const ModelFailoverBoundary: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [
      rawChatMessage({
        id: "assistant-1",
        chatId: CHAT_ID,
        role: "assistant",
        seq: 1,
        parts: [{ type: "text", text: "Earlier answer" }],
        usage: { runId: RUN_ID, modelId: "model-a" },
      }),
      rawChatMessage({
        id: "user-2",
        chatId: CHAT_ID,
        role: "user",
        seq: 2,
        host: true,
        parts: [MODEL_FAILOVER],
      }),
      rawChatMessage({
        id: "assistant-3",
        chatId: CHAT_ID,
        role: "assistant",
        seq: 3,
        parts: [{ type: "text", text: "New model answer" }],
        usage: { runId: RUN_ID, modelId: "model-b" },
      }),
    ],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "New model answer");

    const boundary = canvas.getByRole("button", {
      name: "Model changed from model-a to model-b: provider overload",
    });

    await expect(
      precedes(transcriptText(canvasElement, "Earlier answer"), boundary),
    ).toBe(true);
    await expect(
      precedes(boundary, transcriptText(canvasElement, "New model answer")),
    ).toBe(true);
  },
};

/**
 * Server-authored context parts — every producer, including one this build
 * does not know — print nothing into the transcript: no debug text, no
 * reminder markup, and none of the prompt-side content they carry.
 *
 * @summary context parts never surface as chat content
 */
export const HidesContextParts: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [
      rawChatMessage({
        id: "user-1",
        chatId: CHAT_ID,
        role: "user",
        seq: 1,
        parts: [
          MODEL_CHANGE,
          contextPart(
            "tool-availability",
            { kind: "delta", added: [], removed: [] },
            "tools changed",
          ),
          contextPart(
            "recency-digest",
            {
              entries: [
                {
                  title: "Another chat",
                  date: "2026-08-13",
                  messageCount: 2,
                  pinned: false,
                },
              ],
              pinChanges: [],
            },
            "another chat exists",
          ),
          contextPart("from-a-newer-api", { anything: true }, "future context"),
          { type: "text", text: "Owner question" },
        ],
      }),
    ],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "Owner question");
    await expect(canvas.queryByText(/unsupported part type/i)).toBeNull();
    await expect(canvas.queryByText(/Another chat/)).toBeNull();
    await expect(
      canvas.queryByText(/tools changed|another chat exists|future context/i),
    ).toBeNull();
    await expect(canvas.queryByText(/<system-reminder/)).toBeNull();
  },
};

/**
 * A reply whose run stayed on one model offers its System prompt receipt and
 * shows no model switch.
 *
 * @summary a same-model reply has a receipt and no switch boundary
 */
export const RunReceiptWithoutSwitch: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [
      ...turns(["user", 1, "Same model request"]),
      rawChatMessage({
        id: "assistant-2",
        chatId: CHAT_ID,
        role: "assistant",
        seq: 2,
        parts: [{ type: "text", text: "Same model answer" }],
        usage: { runId: RUN_ID },
      }),
    ],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "Same model answer");
    // The action row is transparent until its message is hovered or focused;
    // `toBeVisible` ignores an ancestor's opacity, so read the row's own.
    const receipt = canvas.getByRole("button", { name: "System prompt" });
    receipt.focus();
    await waitFor(() =>
      expect(getComputedStyle(receipt.parentElement!).opacity).toBe("1"),
    );
    await expect(
      canvas.queryByRole("button", { name: /model changed from/i }),
    ).toBeNull();
  },
};

const LIST_ROUTE = "GET /api/v1/chats";
const DETAIL_ROUTE = `GET /api/v1/chats/${CHAT_ID}`;
const GIT_STATE_ROUTE = `GET /api/v1/chats/${CHAT_ID}/git-state`;

// Session details read the checkout catalog and the live git state for a
// bound chat, to show its repository and branch; these stories are about the
// chat card, not that.
const CATALOG_ROUTES = ["GET /api/v1/checkouts", "GET /api/v1/repositories"];
const DETAILS_ROUTES = [...CATALOG_ROUTES, GIT_STATE_ROUTE];

/** The routes sent so far, without the session details' reads. */
function chatRoutes() {
  return sentRoutes().filter((route) => !DETAILS_ROUTES.includes(route));
}

const LLAME_ROOT = "/home/operator/projects/llame";
const NEXT_ROOT = "/home/operator/projects/next";
const DOCS_ROOT = "/home/operator/projects/docs";

// The Workspace the api reports the chat bound to, changed by the story.
let boundRoot = LLAME_ROOT;

/** The chat's card, bound to `workspaceRoot`. */
function chatCard(workspaceRoot: string): ChatListItemResponse {
  return {
    id: CHAT_ID,
    ownerUserId: "u1",
    title: "Project chat",
    visibility: "private",
    createdAt: "2026-07-06T00:00:00.000Z",
    updatedAt: "2026-07-06T00:00:00.000Z",
    archivedAt: null,
    projectId: null,
    workspaceRoot,
    workspaceGeneration: 0,
    workspacePin: null,
    modelSelection: null,
    lastMessage: null,
    runningJobs: 0,
  };
}

/** Serves the chat's card to the chat header, cached as a prior page left
 *  it (bound to LLAME_ROOT). The header finds a `listed` chat in the rail's
 *  list and an unlisted (archived) one only through GET /chats/:id. */
function serveChatCard(listed: boolean) {
  boundRoot = LLAME_ROOT;

  const rail = (pinned: string | null) =>
    listed && pinned === "exclude" ? [chatCard(boundRoot)] : [];

  for (const pinned of ["only", "exclude"] as const) {
    queryClient.setQueryData(
      chatQueryKeys.infinite(
        pinned === "only" ? { pinned, archived: "with" } : { pinned },
      ),
      { pages: [rail(pinned)], pageParams: [undefined] },
    );
  }

  if (!listed) {
    queryClient.setQueryData(
      chatQueryKeys.detail(CHAT_ID),
      chatCard(boundRoot),
    );
  }

  routeAlso({
    ...Object.fromEntries(
      CATALOG_ROUTES.map((route) => [
        route,
        () => Promise.resolve(jsonResponse([])),
      ]),
    ),
    [GIT_STATE_ROUTE]: () =>
      Promise.resolve(jsonResponse({ status: "unbound" })),
    [LIST_ROUTE]: (input) =>
      Promise.resolve(
        jsonResponse(
          rail(new URL(requestOf(input).url).searchParams.get("pinned")),
        ),
      ),
    [DETAIL_ROUTE]: () => Promise.resolve(jsonResponse(chatCard(boundRoot))),
  });
}

/** The page under the chat header with session details beside it, stacked
 *  as the chat layout stacks them. */
function ChatUnderHeader(props: ComponentProps<typeof ChatPage>) {
  return (
    <SidebarProvider className="min-h-0 flex-1">
      <SessionDetailsProvider defaultOpen>
        <SidebarInset className="flex flex-col overflow-hidden">
          <ChatHeader />
          <ChatPage {...props} />
        </SidebarInset>
        <SessionDetails layout={parseSessionDetailsLayout(undefined)} />
      </SessionDetailsProvider>
    </SidebarProvider>
  );
}

// The chat header reads the open chat from the route.
const HEADED_CHAT = {
  // Session details dock beside the chat only from 80rem.
  wide: true,
  history: historyWithUsage({ status: "completed" }),
  nextjs: { navigation: { pathname: `/chat/${CHAT_ID}` } },
};

/**
 * Waits until session details show the chat bound to `root`. The transcript's
 * workspace tool row can show the same path, so the query stays in the panel.
 */
async function panelShows(canvasElement: HTMLElement, root: string) {
  await waitFor(() =>
    expect(
      within(within(canvasElement).getByLabelText("Session details")).getByText(
        root,
      ),
    ).toBeVisible(),
  );
}

/** Opens a bound chat whose git-state route answers `respond`. */
function serveGitState(respond: () => Response) {
  serveChatCard(true);
  routeAlso({ [GIT_STATE_ROUTE]: () => Promise.resolve(respond()) });
}

/**
 * The panel reads the git-state route for the bound chat and shows the live
 * branch it answers.
 *
 * @summary an ok git-state answer shows the live branch in session details
 */
export const GitStateShowsLiveBranch: Story = {
  tags: ["ai-generated"],
  parameters: HEADED_CHAT,
  render: (args) => <ChatUnderHeader {...args} />,
  beforeEach: () =>
    serveGitState(() =>
      jsonResponse({
        status: "ok",
        toplevel: LLAME_ROOT,
        rootRelative: "",
        branch: "feature/live-state",
        detached: false,
        head: { short: "abc1234", oid: "abc1234".padEnd(40, "0") },
        upstream: null,
        operation: null,
        counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
        entries: [],
        omitted: 0,
        submodules: [],
        commits: [],
        remotes: [],
        remotesOmitted: 0,
      } satisfies GitStateOkResponse),
    ),
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement);

    const panel = within(
      within(canvasElement).getByLabelText("Session details"),
    );

    await waitFor(() =>
      expect(panel.getByText("feature/live-state")).toBeVisible(),
    );
    await expect(
      canvasElement.querySelector("[data-sidebar=menu-skeleton]"),
    ).toBeNull();
  },
};

/**
 * A git-state read the api fails (500) says so instead of staying a skeleton.
 *
 * @summary a failed git-state read shows the read-failed line
 */
export const GitStateReadFails: Story = {
  tags: ["ai-generated"],
  parameters: HEADED_CHAT,
  render: (args) => <ChatUnderHeader {...args} />,
  beforeEach: () =>
    serveGitState(() =>
      jsonResponse(
        {
          statusCode: 500,
          error: "Internal Server Error",
          message: "Git state unavailable",
        },
        500,
      ),
    ),
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement);

    const panel = within(
      within(canvasElement).getByLabelText("Session details"),
    );

    await waitFor(() =>
      expect(panel.getByText("Git state could not be read")).toBeVisible(),
    );
  },
};

// Released by the story to end the first reply.
let endFirstReply: () => void = () => {};

/**
 * The start of every streamed reply refreshes the chat's card, so session
 * details show the Workspace the api prepared for that run while it still
 * streams — here for an archived chat the card reads only through
 * GET /chats/:id.
 *
 * @summary each reply's start refreshes the session details' Workspace
 */
export const WorkspaceRefreshesEachRun: Story = {
  tags: ["ai-generated"],
  parameters: HEADED_CHAT,
  render: (args) => <ChatUnderHeader {...args} />,
  beforeEach: () => {
    serveChatCard(false);

    const firstEnded = new Promise<void>((resolve) => {
      endFirstReply = resolve;
    });

    let sends = 0;
    routeAlso({
      [SEND_ROUTE]: () => {
        sends += 1;

        return Promise.resolve(
          sends === 1
            ? streamedReply(firstEnded)
            : streamedReply(new Promise<void>(() => {}), "reply-2"),
        );
      },
    });
  },
  play: async ({ canvasElement }) => {
    const stop = () =>
      within(canvasElement).getByRole("button", { name: "Stop generation" });

    const refresh = [LIST_ROUTE, LIST_ROUTE, DETAIL_ROUTE];
    await settledChat(canvasElement);
    await panelShows(canvasElement, LLAME_ROOT);

    boundRoot = NEXT_ROOT;
    await sendFollowUp(canvasElement);
    await panelShows(canvasElement, NEXT_ROOT);
    await expect(stop()).toBeVisible();
    await expect(chatRoutes()).toEqual([
      ...OPEN_CHAT_ROUTES,
      SEND_ROUTE,
      ...refresh,
    ]);

    // The finished reply refreshes the card again and re-reads the history.
    endFirstReply();

    const firstRun = [
      ...OPEN_CHAT_ROUTES,
      SEND_ROUTE,
      ...refresh,
      ...refresh,
      HISTORY_ROUTE,
    ];

    await waitFor(() => expect(chatRoutes()).toEqual(firstRun));

    boundRoot = DOCS_ROOT;
    await sendFollowUp(canvasElement);
    await panelShows(canvasElement, DOCS_ROOT);
    await expect(stop()).toBeVisible();
    await expect(chatRoutes()).toEqual([...firstRun, SEND_ROUTE, ...refresh]);
  },
};

/** A reply that enters `root` mid-stream: the tool call streams at once, its
 *  successful result once `entered` settles, then a line of text; the reply
 *  never finishes. */
function workspaceEntryReply(root: string, entered: Promise<void>) {
  const run = new AgUiRunEvents("reply-1");

  return agUiStreamResponse(async (writer) => {
    writer.write([
      run.started(),
      ...run.toolCall("enter-1", "enter_workspace", { path: root }),
    ]);
    await entered;
    writer.write([
      run.toolResult("enter-1", { status: "success", root }),
      run.textStart(),
      run.textDelta("Workspace is ready."),
    ]);
    await new Promise<void>(() => {});
  });
}

// Released by the story once the reply's start has refreshed the card.
let enterWorkspace: () => void = () => {};

/**
 * When the agent enters a Workspace mid-reply, session details pick up the
 * new binding as soon as the entry succeeds — once, not again for the text
 * that follows it.
 *
 * @summary a live Workspace entry refreshes session details once
 */
export const WorkspaceRefreshesOnEntry: Story = {
  tags: ["ai-generated"],
  parameters: HEADED_CHAT,
  render: (args) => <ChatUnderHeader {...args} />,
  beforeEach: () => {
    serveChatCard(true);

    const entered = new Promise<void>((resolve) => {
      enterWorkspace = resolve;
    });

    routeAlso({
      [SEND_ROUTE]: () =>
        Promise.resolve(workspaceEntryReply(NEXT_ROOT, entered)),
    });
  },
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement);
    await sendFollowUp(canvasElement);
    // The reply's start refreshes the card before the entry rebinds the chat.
    const started = [...OPEN_CHAT_ROUTES, SEND_ROUTE, LIST_ROUTE, LIST_ROUTE];
    await waitFor(() => expect(chatRoutes()).toEqual(started));
    await panelShows(canvasElement, LLAME_ROOT);

    boundRoot = NEXT_ROOT;
    enterWorkspace();

    await panelShows(canvasElement, NEXT_ROOT);
    await transcriptShows(canvasElement, "Workspace is ready.");
    await expect(chatRoutes()).toEqual([...started, LIST_ROUTE, LIST_ROUTE]);
  },
};

/**
 * Reopening a chat whose history already entered a Workspace leaves the
 * session details on the cached card: a past entry refreshes nothing.
 *
 * @summary a past Workspace entry does not refresh the card on open
 */
export const PastWorkspaceEntryKeepsCard: Story = {
  tags: ["ai-generated"],
  parameters: {
    ...HEADED_CHAT,
    history: [
      rawChatMessage({
        id: "assistant-1",
        chatId: CHAT_ID,
        role: "assistant",
        seq: 1,
        parts: [
          {
            type: "tool-enter_workspace",
            toolCallId: "enter-1",
            state: "output-available",
            input: { path: LLAME_ROOT },
            output: { status: "success", root: LLAME_ROOT },
          },
          { type: "text", text: "Entered the project." },
        ],
      }),
    ],
  },
  render: (args) => <ChatUnderHeader {...args} />,
  beforeEach: () => {
    serveChatCard(true);
    // A refresh would pick up this later binding.
    boundRoot = NEXT_ROOT;
  },
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "Entered the project.");
    await panelShows(canvasElement, LLAME_ROOT);
    await expect(chatRoutes()).toEqual(OPEN_CHAT_ROUTES);
  },
};

const TURN_RUN_ID = "11111111-1111-4111-8111-111111111111";
const NEXT_TURN_RUN_ID = "22222222-2222-4222-8222-222222222222";
const QUOTA_STORY_NOW = Date.parse("2026-11-19T09:00:00.000Z");
const FAILED_QUOTA_RESET_AT = QUOTA_STORY_NOW + 20 * 86_400_000;

const COMPACTION_RUN_ID = "44444444-4444-4444-8444-444444444444";

function compactionRun(
  overrides: Partial<ChatLatestRunResponse> = {},
): ChatLatestRunResponse {
  return latestTurnRun({
    id: COMPACTION_RUN_ID,
    kind: "compaction",
    messageId: null,
    ...overrides,
  });
}

/** The latest Run the turn-level actions judge. */
function latestTurnRun(
  overrides: Partial<ChatLatestRunResponse> = {},
): ChatLatestRunResponse {
  return {
    workspacePin: null,
    kind: "turn",
    id: TURN_RUN_ID,
    messageId: "user-turn",
    status: "failed",
    followUpAction: null,
    selector: GPT_5_4_MINI.id,
    modelId: GPT_5_4_MINI.id,
    effort: null,
    permissionMode: "default",
    error: null,
    errorCode: null,
    errorResetsAt: null,
    quotaWait: null,
    ...overrides,
  };
}

const TURN_USER_ROW = rawChatMessage({
  id: "user-turn",
  chatId: CHAT_ID,
  role: "user",
  seq: 1,
  parts: [{ type: "text", text: "Search my conversations for budget notes." }],
});

const TURN_REPLY_ROW = rawChatMessage({
  id: "assistant-turn",
  chatId: CHAT_ID,
  role: "assistant",
  seq: 2,
  inReplyTo: "user-turn",
  parts: [
    {
      type: "dynamic-tool",
      toolCallId: "call-search",
      toolName: "search_conversations",
      state: "output-available",
      input: { query: "budget" },
      output: { status: "success", results: [] },
    },
    { type: "text", text: "I found the budget notes." },
  ],
  usage: { runId: TURN_RUN_ID, status: "error" },
});

/** Opens the story's chat at the markdown-loaded state and leaves it. */
async function settledTurnChat(
  canvasElement: HTMLElement,
  expectedRouteCount: number,
  text: string,
) {
  const canvas = within(canvasElement);
  (await chunkLoad(1)).resolve(RENDERERS);
  await settledChat(canvasElement, OPEN_CHAT_ROUTES, text);
  await waitFor(() => expect(sentRoutes()).toHaveLength(expectedRouteCount));

  return canvas;
}

/**
 * A latest Run that ended before it left any reply still offers Regenerate:
 * the turn gets a minimal row, because there is no answer row to carry the
 * action.
 *
 * @summary a turn with no reply gets a minimal failed-turn row
 */
export const FailedTurnWithoutReply: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW],
    latestRun: latestTurnRun(),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    expect(canvas.getByText("This turn ended without an answer")).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Regenerate" }),
    ).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
  },
};

/**
 * A turn the owner stopped before any output reads as stopped, not failed:
 * a cancelled Run reports no error, so the row names no cause.
 *
 * @summary a stopped turn with no reply reads as stopped
 */
export const StoppedTurnWithoutReply: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW],
    latestRun: latestTurnRun({ status: "cancelled" }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    expect(canvas.getByText("This turn was stopped")).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Regenerate" }),
    ).toBeVisible();
  },
};

/** The reply a Run persists when its provider call fails: it carries a durable
 *  `seq` (so it renders as a row with its own footer) but no part that paints
 *  anything. */
const EMPTY_TURN_REPLY_ROW = rawChatMessage({
  id: "assistant-turn",
  chatId: CHAT_ID,
  role: "assistant",
  seq: 2,
  inReplyTo: "user-turn",
  parts: [],
  usage: { runId: TURN_RUN_ID, status: "error" },
});

/**
 * A provider failure that stored an empty reply still names its cause and
 * offers Regenerate: the turn's failed-turn row shows the Run's error, stays
 * opaque without hover, and the empty reply row does not carry a second
 * Regenerate in its hover-revealed footer.
 *
 * @summary an empty stored reply shows the Run's error and one Regenerate
 */
export const FailedTurnWithEmptyReply: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, EMPTY_TURN_REPLY_ROW],
    latestRun: latestTurnRun({
      error: "This model is unavailable for free.",
    }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    expect(canvas.getByText("This turn failed")).toBeVisible();
    expect(
      canvas.getByText("This model is unavailable for free."),
    ).toBeVisible();
    const regenerate = canvas.getByRole("button", { name: "Regenerate" });
    await expect(regenerate).toBeVisible();
    // The failed-turn row is not the hover-revealed action row: it must paint
    // without a hover or a focus.
    const row = regenerate.closest<HTMLElement>('[data-slot="alert"]');
    expect(row).not.toBeNull();
    expect(getComputedStyle(row!).opacity).toBe("1");
    expect(canvas.getAllByRole("button", { name: "Regenerate" })).toHaveLength(
      1,
    );
    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
  },
};

/** The resumed stream of a queued follow-up Run: it starts under the Run's own
 *  id, streams one token, and never finishes, so the reply stays live. */
function resumedFollowUpStream(messageId = NEXT_TURN_RUN_ID) {
  const run = new AgUiRunEvents(messageId);

  return agUiStreamResponse(async (writer) => {
    writer.write([
      run.started(),
      run.textStart(),
      run.textDelta("resumed stream"),
    ]);
    await new Promise<void>(() => {});
  });
}

export const NewSendHidesPreviousQuotaFailure: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: latestTurnRun({
      error: "The previous request exhausted its quota.",
      errorCode: "quota_exhausted",
      errorResetsAt: FAILED_QUOTA_RESET_AT,
    }),
  } satisfies ChatPageParameters,
  beforeEach: () => {
    routeAlso({
      [SEND_ROUTE]: () => Promise.resolve(resumedFollowUpStream()),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    expect(
      canvas.getByText("The previous request exhausted its quota."),
    ).toBeVisible();
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, "Try a new request.");
    const send = canvas.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);
    await waitFor(() =>
      expect(canvas.getByText("resumed stream")).toBeVisible(),
    );
    expect(
      canvas.queryByText("The previous request exhausted its quota."),
    ).toBeNull();
    expect(canvas.queryByText(/Resets at/)).toBeNull();
  },
};

/**
 * A reload while a follow-up Run of the latest turn is still queued shows one
 * reply: the replaced answer stays hidden once the resumed stream attaches as
 * a new message after it, because the hide is keyed on the turn rather than on
 * the last row.
 *
 * @summary a queued follow-up Run hides the reply it replaces
 */
export const QueuedFollowUpHidesTheReplacedReply: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: latestTurnRun({
      id: NEXT_TURN_RUN_ID,
      status: "queued",
      followUpAction: "regenerate",
      permissionMode: "default",
    }),
  } satisfies ChatPageParameters,
  beforeEach: () => {
    routeAlso({
      [RESUME_ROUTE]: () => Promise.resolve(resumedFollowUpStream()),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    (await chunkLoad(1)).resolve(RENDERERS);
    // The held resume stream keeps the turn live, so the post-probe history
    // re-read never runs: wait on the transcript, not the settled route list.
    await waitFor(() =>
      expect(canvas.getByText("resumed stream")).toBeVisible(),
    );
    // The resumed stream is the only reply on screen: the replaced answer is
    // gone even though it sits before the new message.
    await expect(canvas.queryByText("I found the budget notes.")).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
    await expect(
      canvas.queryByRole("button", { name: "Regenerate" }),
    ).toBeNull();
  },
};

/** A completed compaction changes the history boundary, not turn actions. */
export const CompactedTurnShowsNoAction: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: compactionRun({ status: "completed" }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
    await expect(
      canvas.queryByRole("button", { name: "Regenerate" }),
    ).toBeNull();
    await expect(canvas.queryByText("Compacting context…")).toBeNull();
  },
};

/** A turn a checkpoint absorbed at its final answer offers no follow-up: the
 *  api refuses Continue and Regenerate on a compacted turn. */
export const TurnAbsorbedByItsCompactionShowsNoAction: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW, checkpointRow(3, THROUGH_HELLO)],
    latestRun: latestTurnRun({ status: "completed" }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    await expect(compactionBoundary(canvasElement)).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
    await expect(
      canvas.queryByRole("button", { name: "Regenerate" }),
    ).toBeNull();
  },
};

/** Failed compaction runs report their error without turn-level actions. */
export const FailedCompactionShowsItsError: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: compactionRun({
      status: "failed",
      error: "The summary provider failed.",
    }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    await expect(canvas.getByText("Compaction failed")).toBeVisible();
    await expect(
      canvas.getByText("The summary provider failed."),
    ).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Continue" })).toBeNull();
    await expect(
      canvas.queryByRole("button", { name: "Regenerate" }),
    ).toBeNull();
  },
};

/** On reload the Run-id assistant placeholder is stream transport, not a reply. */
export const ReloadDuringCompaction: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: compactionRun({ status: "running_model" }),
  } satisfies ChatPageParameters,
  beforeEach: () => {
    routeAlso({
      [RESUME_ROUTE]: () =>
        Promise.resolve(resumedFollowUpStream(COMPACTION_RUN_ID)),
    });
    cancelRun.mockResolvedValue(undefined);
  },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    (await chunkLoad(1)).resolve(RENDERERS);
    await waitFor(() =>
      expect(canvas.getByText("Compacting context…")).toBeVisible(),
    );
    await expect(canvas.queryByText("resumed stream")).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Stop" }));
    await expect(cancelRun).toHaveBeenCalledWith(COMPACTION_RUN_ID);
  },
};

// Run steering (run-steering D9, D11): a Run that is live when the story opens.

const LIVE_RUN_ID = "33333333-3333-4333-8333-333333333333";

const DELIVERY_ROUTE = (deliveryId: string) =>
  `/api/v1/chats/${CHAT_ID}/deliveries/${deliveryId}`;

const PENDING_REGION = { name: "Pending messages" };

/** The Run the Chat's newest history read reports while it executes. */
function liveRun(messageId = "m1"): ChatLatestRunResponse {
  return latestTurnRun({ id: LIVE_RUN_ID, messageId, status: "running_model" });
}

/** Parameters of a story that opens on a live Run and then opens the Send
 *  menu. An open Base UI menu leaves aria-hidden focus guards that axe's
 *  aria-hidden-focus rule misreads (as in chat-composer.stories.tsx). */
const liveRunParameters = {
  latestRun: liveRun(),
  a11y: { config: { rules: [{ id: "aria-hidden-focus", enabled: false }] } },
} satisfies ChatPageParameters & { a11y: object };

/** A pending item as `GET /deliveries` reports it. */
function pendingItem(
  id: string,
  mode: ChatDeliveryResponse["mode"],
  text: string,
): ChatDeliveryResponse {
  return {
    id,
    chatId: CHAT_ID,
    producer: "owner",
    mode,
    command: null,
    state: "pending",
    parts: [{ type: "text", text }],
    selector: GPT_5_4_MINI.id,
    permissionMode: "default",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const EDITABLE_MEDIA_ID = "0192f4a8-7c1e-7d3a-9b2f-3c4d5e6f7a0b";

/** A pending item with text and one stored image. */
const EDITABLE_ITEM: ChatDeliveryResponse = {
  ...pendingItem("q1", "queue", "check the docs later"),
  parts: [
    { type: "text", text: "check the docs later" },
    {
      type: "file",
      url: `media://${EDITABLE_MEDIA_ID}`,
      mediaType: "image/png",
      filename: "notes.png",
    },
  ],
};

/** The history read of a Chat whose Run is live, with `rows`. */
function liveHistory(rows: Array<ChatMessageResponse>, messageId = "m1") {
  return Promise.resolve(
    jsonResponse({ messages: rows, latestRun: liveRun(messageId) }),
  );
}

/** The history after the Run's first segment delivered the steer message
 *  `m2`: the segment's reply and the message are durable rows. */
function historyAfterDelivery(steerText: string) {
  return [
    ...HISTORY,
    rawChatMessage({
      id: "a1",
      chatId: CHAT_ID,
      role: "assistant",
      seq: 2,
      inReplyTo: "m1",
      parts: [{ type: "text", text: "first segment reply" }],
      usage: { runId: LIVE_RUN_ID, status: "completed" },
    }),
    rawChatMessage({
      id: "m2",
      chatId: CHAT_ID,
      role: "user",
      seq: 3,
      parts: [{ type: "text", text: steerText }],
    }),
  ];
}

/** What a delivery send carries, read from the request. */
async function deliverySent() {
  const body: {
    delivery: string;
    message: { id: string; parts: Array<{ type: string; text?: string }> };
  } = await sentBody(SEND_ROUTE);

  return body;
}

/** The api's routes while a Run is live: a delivery is answered 202 with its
 *  item, and the pending list then holds it. */
function acceptingDeliveries() {
  const accepted: Array<ChatDeliveryResponse> = [];

  return {
    [SEND_ROUTE]: async (input: RequestInfo | URL) => {
      const body = await requestOf(input).clone().json();

      const item = pendingItem(
        body.message.id,
        body.delivery,
        body.message.parts[0]?.text ?? "",
      );

      accepted.push(item);

      return jsonResponse(item, 202);
    },
    [DELIVERIES_ROUTE]: () =>
      Promise.resolve(jsonResponse({ items: accepted })),
  };
}

/** Opens the story's chat with the composer ready and the Run live. */
async function openedLiveRun(canvasElement: HTMLElement) {
  const input = await readyComposer(canvasElement);
  await expect(
    await within(canvasElement).findByRole("button", { name: "Steer" }),
  ).toBeVisible();

  return input;
}

/** A stream of one Run segment: `text`, then nothing more. With `delivered` it
 *  ends at that message instead, after `before` ran: the delivery of a steer,
 *  which closes the segment's stream. */
function segmentStream(
  text: string,
  delivered?: { messageId: string; before?: () => Promise<void> | void },
) {
  const run = new AgUiRunEvents(LIVE_RUN_ID);

  return agUiStreamResponse(async (writer) => {
    writer.write([
      run.started(),
      run.textStart(),
      run.textDelta(text),
      run.textEnd(),
    ]);

    if (delivered === undefined) {
      await new Promise<void>(() => {});

      return;
    }

    await delivered.before?.();
    writer.write([run.delivered(delivered.messageId), run.finished()]);
  });
}

/**
 * While a Run is active, Enter does not start another Run: it sends the
 * message as a steer, and the message waits in the stack above the composer.
 *
 * @summary Enter steers during a Run
 */
export const EnterSteersDuringARun: Story = {
  tags: ["ai-generated"],
  parameters: { latestRun: liveRun() } satisfies ChatPageParameters,
  beforeEach: () => {
    routeAlso(acceptingDeliveries());
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await openedLiveRun(canvasElement);
    await userEvent.type(input, "also check the logs{Enter}");

    const stack = await canvas.findByRole("region", PENDING_REGION);
    await expect(within(stack).getByText("also check the logs")).toBeVisible();
    const sent = await deliverySent();
    await expect(sent.delivery).toBe("steer");
    await expect(sent.message.parts).toEqual([
      { type: "text", text: "also check the logs" },
    ]);
    await expect(composer(canvasElement)).toHaveValue("");
  },
};

/**
 * Queue is a choice in the Send menu, never the default: only that choice
 * holds the message until the Run ends.
 *
 * @summary Queue is an explicit choice
 */
export const QueueIsAnExplicitChoice: Story = {
  tags: ["ai-generated"],
  parameters: liveRunParameters,
  beforeEach: () => {
    routeAlso(acceptingDeliveries());
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await openedLiveRun(canvasElement);
    await userEvent.type(input, "after this, summarise it");
    await userEvent.click(
      canvas.getByRole("button", { name: "More ways to send" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: /Queue/ }),
    );

    const stack = await canvas.findByRole("region", PENDING_REGION);
    await expect(within(stack).getByText("Queued")).toBeVisible();
    await expect((await deliverySent()).delivery).toBe("queue");
  },
};

/**
 * Interrupt is the Send menu's other choice: it sends the message as an
 * interrupt of the current step.
 *
 * @summary Interrupt from the Send menu
 */
export const InterruptFromTheSendMenu: Story = {
  tags: ["ai-generated"],
  parameters: liveRunParameters,
  beforeEach: () => {
    routeAlso(acceptingDeliveries());
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await openedLiveRun(canvasElement);
    await userEvent.type(input, "stop, do this instead");
    await userEvent.click(
      canvas.getByRole("button", { name: "More ways to send" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: /Interrupt/ }),
    );

    await canvas.findByRole("region", PENDING_REGION);
    await expect((await deliverySent()).delivery).toBe("interrupt");
  },
};

/**
 * A delivery that arrives after the Run ended is answered with the stream of
 * the Run it started. The page releases that body, adopts history, and attaches
 * to the new Run through the resume path.
 *
 * @summary a delivery send after the Run ended attaches to the new Run
 */
export const DeliveryAfterTheRunEndedAttaches: Story = {
  tags: ["ai-generated"],
  parameters: { latestRun: liveRun() } satisfies ChatPageParameters,
  beforeEach: () => {
    let sentId: string | null = null;
    let resumes = 0;
    routeAlso({
      [SEND_ROUTE]: async (input) => {
        sentId = (await requestOf(input).clone().json()).message.id;

        return new Response(null, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      [HISTORY_ROUTE]: () =>
        liveHistory(
          sentId === null
            ? HISTORY
            : [
                ...HISTORY,
                rawChatMessage({
                  id: sentId,
                  chatId: CHAT_ID,
                  role: "user",
                  seq: 2,
                  parts: [{ type: "text", text: "/etc/hosts" }],
                }),
              ],
          sentId ?? "m1",
        ),
      [RESUME_ROUTE]: () => {
        resumes += 1;

        return Promise.resolve(
          resumes === 1 ? emptyResponse() : segmentStream("new run reply"),
        );
      },
    });
  },
  play: async ({ canvasElement }) => {
    const input = await openedLiveRun(canvasElement);
    await userEvent.type(input, "/etc/hosts{Enter}");

    await transcriptShows(canvasElement, "/etc/hosts");
    await transcriptShows(canvasElement, "new run reply");
    await expect((await deliverySent()).delivery).toBe("steer");
    await expect(
      sentRoutes().filter((route) => route === RESUME_ROUTE),
    ).toHaveLength(2);
  },
};

/**
 * An idle existing Chat sends an unknown slash-prefixed path through the
 * direct send path, then attaches to the Run started by its stream response.
 *
 * @summary an idle slash path attaches to its new Run
 */
export const IdleSlashPathAttachesToNewRun: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    let sentId: string | null = null;
    let resumes = 0;
    routeAlso({
      [SEND_ROUTE]: async (input) => {
        sentId = (await requestOf(input).clone().json()).message.id;

        return new Response(null, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      [HISTORY_ROUTE]: () =>
        sentId === null
          ? Promise.resolve(
              jsonResponse({ messages: HISTORY, latestRun: null }),
            )
          : liveHistory(
              [
                ...HISTORY,
                rawChatMessage({
                  id: sentId,
                  chatId: CHAT_ID,
                  role: "user",
                  seq: 2,
                  parts: [{ type: "text", text: "/etc/hosts is broken" }],
                }),
              ],
              sentId,
            ),
      [RESUME_ROUTE]: () => {
        resumes += 1;

        return Promise.resolve(
          resumes === 1 ? emptyResponse() : segmentStream("new run reply"),
        );
      },
    });
  },
  play: async ({ canvasElement }) => {
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, "/etc/hosts is broken{Enter}");

    await transcriptShows(canvasElement, "/etc/hosts is broken");
    await transcriptShows(canvasElement, "new run reply");
    await expect(await sentBody(SEND_ROUTE)).not.toHaveProperty("delivery");
    await expect(
      sentRoutes().filter((route) => route === RESUME_ROUTE),
    ).toHaveLength(2);
  },
};

/**
 * A space before the slash keeps the text a message: the composer sends it
 * with the space, so the API stores it instead of renaming the Chat.
 *
 * @summary a space before the slash sends a message
 */
export const SpaceBeforeSlashSendsAMessage: Story = {
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, " /rename Foo{Enter}");

    await waitFor(() => expect(sentRoutes()).toContain(SEND_ROUTE));
    await expect(await sentBody(SEND_ROUTE)).toMatchObject({
      message: { parts: [{ type: "text", text: " /rename Foo" }] },
    });
  },
};

/**
 * An existing Chat sends a recognized command over the direct path; the
 * command result appears beside the composer without a transcript message.
 *
 * @summary a rename command shows its result and adds no message
 */
export const RenameCommandShowsInline: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    routeAlso({
      [SEND_ROUTE]: () =>
        Promise.resolve(
          jsonResponse({ type: "command", command: "rename", title: "Foo" }),
        ),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, "/rename Foo{Enter}");

    const status = await canvas.findByText("Renamed to “Foo”");
    await expect(status).toBeVisible();
    await expect(
      within(canvas.getByRole("log")).queryByText("/rename Foo"),
    ).toBeNull();
    await expect(canvas.getByText("Hello from history")).toBeVisible();
    await waitFor(() =>
      expect(
        sentRoutes().filter((route) => route === HISTORY_ROUTE).length,
      ).toBeGreaterThan(1),
    );
  },
};

/**
 * `/compact` on an idle Chat adds no message: the history read that follows
 * names the compaction Run, and its row shows with Stop.
 *
 * @summary a compact command shows the compaction row
 */
export const CompactCommandShowsTheCompactionRow: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    let sent = false;
    routeAlso({
      [SEND_ROUTE]: () => {
        sent = true;

        return Promise.resolve(
          jsonResponse({
            type: "command",
            command: "compact",
            runId: COMPACTION_RUN_ID,
          }),
        );
      },
      [HISTORY_ROUTE]: () =>
        Promise.resolve(
          jsonResponse({
            messages: HISTORY,
            latestRun: sent ? compactionRun({ status: "running_model" }) : null,
          }),
        ),
      [RESUME_ROUTE]: () => Promise.resolve(emptyResponse()),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, "/compact{Enter}");

    await expect(await canvas.findByText("Compacting context…")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Stop" })).toBeVisible();
    await expect(
      within(canvas.getByRole("log")).queryByText("/compact"),
    ).toBeNull();
    await expect(canvas.queryByText("Command completed.")).toBeNull();
  },
};

/**
 * A failed slash-prefixed send restores its draft and shows the server's
 * message inline rather than the generic delivery toast.
 *
 * @summary a failed command restores the draft and shows the server error
 */
export const FailedCommandShowsServerMessage: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    routeAlso({
      [SEND_ROUTE]: () =>
        Promise.resolve(
          jsonResponse(
            { statusCode: 422, message: "Title generation is not configured." },
            422,
          ),
        ),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, "/rename{Enter}");

    const alert = await canvas.findByRole("alert");
    await expect(alert).toHaveTextContent(
      "Title generation is not configured.",
    );
    await expect(composer(canvasElement)).toHaveValue("/rename");
  },
};

let failCommand: (() => void) | null = null;

/**
 * A command typed while another command is in flight stays alone when the
 * first one fails: joined to it, the failed text would become its argument.
 *
 * @summary a failed command leaves a newer command alone
 */
export const FailedCommandLeavesNewerCommandAlone: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    failCommand = null;
    routeAlso({
      [SEND_ROUTE]: () =>
        new Promise<Response>((resolve) => {
          failCommand = () =>
            resolve(
              jsonResponse(
                { statusCode: 502, message: "Title generation failed." },
                502,
              ),
            );
        }),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, "/rename{Enter}");
    await waitFor(() => expect(failCommand).not.toBeNull());
    await userEvent.type(input, "/rename Foo");
    failCommand?.();

    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "Title generation failed.",
    );
    await expect(composer(canvasElement)).toHaveValue("/rename Foo");
  },
};

/**
 * Text typed while a command is in flight stays first in the composer when
 * the command fails, and the command follows it: placed after the command it
 * would become its argument.
 *
 * @summary a failed command keeps a newer draft apart
 */
export const FailedCommandKeepsNewerDraftApart: Story = {
  tags: ["ai-generated"],
  beforeEach: () => {
    failCommand = null;
    routeAlso({
      [SEND_ROUTE]: () =>
        new Promise<Response>((resolve) => {
          failCommand = () =>
            resolve(
              jsonResponse(
                { statusCode: 502, message: "Title generation failed." },
                502,
              ),
            );
        }),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, "/rename{Enter}");
    await waitFor(() => expect(failCommand).not.toBeNull());
    await userEvent.type(input, "Explain the failure");
    failCommand?.();

    const alert = await canvas.findByRole("alert");
    await expect(alert).toHaveTextContent("Title generation failed.");
    await expect(composer(canvasElement)).toHaveValue(
      "Explain the failure\n\n/rename",
    );
  },
};

/**
 * A slash-prefixed first message on the new-Chat page still uses the
 * optimistic create-and-stream path instead of command dispatch.
 *
 * @summary a first slash-prefixed message follows chat creation
 */
export const FirstSlashMessageCreatesChat: Story = {
  args: { initialChatExists: false, initialDraftPhase: "fresh" },
  tags: ["ai-generated"],
  play: async ({ canvasElement }) => {
    const input = await readyComposer(canvasElement);
    await userEvent.type(input, "/etc/hosts");
    await userEvent.click(
      within(canvasElement).getByRole("button", { name: "Send message" }),
    );

    await transcriptShows(canvasElement, "/etc/hosts");
    await waitFor(() => expect(sentRoutes()).toEqual([SEND_ROUTE]));
    const body = await sentBody(SEND_ROUTE);
    await expect(body).toMatchObject({
      message: { parts: [{ type: "text", text: "/etc/hosts" }] },
    });
    await expect(body).not.toHaveProperty("delivery");
  },
};

/**
 * Edit withdraws a pending item and puts its text and attachments back in the
 * composer; the row leaves the stack.
 *
 * @summary Edit puts the text and attachments back
 */
export const EditPutsTheTextBack: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [EDITABLE_ITEM],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    mocked(uploads.fetchMediaDescriptor).mockResolvedValue(
      uploaded(EDITABLE_MEDIA_ID, "notes.png"),
    );
    routeAlso({
      [`DELETE ${DELIVERY_ROUTE("q1")}`]: () =>
        Promise.resolve(jsonResponse({ ...EDITABLE_ITEM, state: "withdrawn" })),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openedLiveRun(canvasElement);
    const stack = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.click(within(stack).getByRole("button", { name: /^Edit/ }));

    await waitFor(() =>
      expect(canvas.queryByRole("region", PENDING_REGION)).toBeNull(),
    );
    await expect(composer(canvasElement)).toHaveValue("check the docs later");
    const list = await canvas.findByRole("list", { name: "Attachments" });
    await expect(
      within(list).getByRole("img", { name: "notes.png" }),
    ).toBeVisible();
  },
};

/** Gate the mocked reply until the play function has finished typing. */
let typingDone: Promise<void> = Promise.resolve();
let releaseTyping = () => {};

/**
 * Text typed while the Edit's withdrawal is in flight stays in the composer,
 * below the withdrawn text.
 *
 * @summary Edit keeps text typed during the withdrawal
 */
export const EditKeepsTextTypedMeanwhile: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [pendingItem("q1", "queue", "check the docs later")],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    typingDone = new Promise<void>((resolve) => {
      releaseTyping = resolve;
    });
    routeAlso({
      [`DELETE ${DELIVERY_ROUTE("q1")}`]: async () => {
        await typingDone;

        return jsonResponse({
          ...pendingItem("q1", "queue", "check the docs later"),
          state: "withdrawn",
        });
      },
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await openedLiveRun(canvasElement);
    const stack = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.click(within(stack).getByRole("button", { name: /^Edit/ }));
    await userEvent.type(input, "typed meanwhile");
    releaseTyping();

    await waitFor(() =>
      expect(composer(canvasElement)).toHaveValue(
        "check the docs later\n\ntyped meanwhile",
      ),
    );
  },
};

/**
 * An action on an item the Run delivered meanwhile gets 409: the stack drops
 * the row, and the transcript shows the delivered message.
 *
 * @summary a delivered item leaves the stack
 */
export const DeliveredItemLeavesTheStack: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [pendingItem("s1", "steer", "use the other table")],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    let delivered = false;
    routeAlso({
      [`PATCH ${DELIVERY_ROUTE("s1")}`]: () => {
        delivered = true;

        return Promise.resolve(
          jsonResponse({ statusCode: 409, message: "Already delivered" }, 409),
        );
      },
      // The delivered message has a new id, not the item's.
      [HISTORY_ROUTE]: () =>
        liveHistory(
          delivered ? historyAfterDelivery("use the other table") : HISTORY,
          delivered ? "m2" : "m1",
        ),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openedLiveRun(canvasElement);
    const stack = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.click(
      within(stack).getByRole("button", { name: /^Interrupt now/ }),
    );

    await waitFor(() =>
      expect(canvas.queryByRole("region", PENDING_REGION)).toBeNull(),
    );
    await transcriptShows(canvasElement, "use the other table");
  },
};

const COMPACT_ITEM: ChatDeliveryResponse = {
  ...pendingItem("c1", "queue", "/compact the migration plan"),
  command: "compact",
};

/**
 * A queued `/compact` row is labelled Compact, offers Steer now and Interrupt
 * now during a live turn Run, and Edit puts the command back in the composer.
 *
 * @summary a compact row edits back into the composer
 */
export const CompactItemEditPutsTheTextBack: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [COMPACT_ITEM],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    routeAlso({
      [`DELETE ${DELIVERY_ROUTE("c1")}`]: () =>
        Promise.resolve(jsonResponse({ ...COMPACT_ITEM, state: "withdrawn" })),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openedLiveRun(canvasElement);
    const stack = within(await canvas.findByRole("region", PENDING_REGION));
    await expect(stack.getByText("Compact")).toBeVisible();
    await expect(
      stack.getByRole("button", { name: /^Steer now/ }),
    ).toBeVisible();
    await expect(
      stack.getByRole("button", { name: /^Interrupt now/ }),
    ).toBeVisible();
    await userEvent.click(stack.getByRole("button", { name: /^Edit/ }));

    await waitFor(() =>
      expect(canvas.queryByRole("region", PENDING_REGION)).toBeNull(),
    );
    await expect(composer(canvasElement)).toHaveValue(
      "/compact the migration plan",
    );
  },
};

/**
 * A slash command typed while a `/compact` edit is withdrawing stays alone:
 * joined, one command would become the other's argument.
 *
 * @summary a newer slash draft survives a compact edit
 */
export const CompactEditKeepsANewerSlashDraft: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [COMPACT_ITEM],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    typingDone = new Promise<void>((resolve) => {
      releaseTyping = resolve;
    });
    routeAlso({
      [`DELETE ${DELIVERY_ROUTE("c1")}`]: async () => {
        await typingDone;

        return jsonResponse({ ...COMPACT_ITEM, state: "withdrawn" });
      },
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await openedLiveRun(canvasElement);
    const stack = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.click(within(stack).getByRole("button", { name: /^Edit/ }));
    await userEvent.type(input, "/rename Release");
    releaseTyping();

    await waitFor(() =>
      expect(canvas.queryByRole("region", PENDING_REGION)).toBeNull(),
    );
    await expect(composer(canvasElement)).toHaveValue("/rename Release");
  },
};

/**
 * Edit on a `/compact` row with a draft in the composer withdraws nothing:
 * joined to the draft, one command would become the other's argument.
 *
 * @summary editing a compact row needs an empty composer
 */
export const CompactItemEditNeedsAnEmptyComposer: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [COMPACT_ITEM],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await openedLiveRun(canvasElement);
    await userEvent.type(input, "/rename Release");

    const stack = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.click(within(stack).getByRole("button", { name: /^Edit/ }));

    await expect(composer(canvasElement)).toHaveValue("/rename Release");
    await expect(within(stack).getByText("Compact")).toBeVisible();
    await expect(sentRoutes().some((route) => route.startsWith("DELETE"))).toBe(
      false,
    );
  },
};

/**
 * Steer now on a paused `/compact` item starts its compaction Run: the row
 * leaves the stack and the compaction row shows once history names the Run.
 *
 * @summary a paused compact item starts the compaction
 */
export const PausedCompactItemStartsTheCompaction: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: latestTurnRun({ status: "completed" }),
    pending: [COMPACT_ITEM],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    let started = false;
    routeAlso({
      [`PATCH ${DELIVERY_ROUTE("c1")}`]: () => {
        started = true;

        return Promise.resolve(
          jsonResponse({ ...COMPACT_ITEM, state: "delivered" }),
        );
      },
      [HISTORY_ROUTE]: () =>
        Promise.resolve(
          jsonResponse({
            messages: [TURN_USER_ROW, TURN_REPLY_ROW],
            latestRun: started
              ? compactionRun({ status: "running_model" })
              : latestTurnRun({ status: "completed" }),
          }),
        ),
      [RESUME_ROUTE]: () => Promise.resolve(emptyResponse()),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "I found the budget notes.",
    );

    const stack = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.click(
      within(stack).getByRole("button", { name: /^Steer now/ }),
    );

    await expect(await canvas.findByText("Compacting context…")).toBeVisible();
    await expect(canvas.queryByRole("region", PENDING_REGION)).toBeNull();
  },
};

/**
 * A `/compact` item the Run delivered meanwhile leaves the stack; it started
 * a compaction Run, which has no message, so no stream hand-off waits for it.
 *
 * @summary a delivered compact item leaves the stack without a hand-off
 */
export const DeliveredCompactItemLeavesTheStack: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [COMPACT_ITEM],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    routeAlso({
      [`DELETE ${DELIVERY_ROUTE("c1")}`]: () =>
        Promise.resolve(
          jsonResponse({ statusCode: 409, message: "Already delivered" }, 409),
        ),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openedLiveRun(canvasElement);
    const resumes = sentRoutes().filter((r) => r === RESUME_ROUTE).length;
    const stack = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.click(within(stack).getByRole("button", { name: /^Edit/ }));

    await waitFor(() =>
      expect(canvas.queryByRole("region", PENDING_REGION)).toBeNull(),
    );
    await expect(composer(canvasElement)).toHaveValue("");
    await expect(sentRoutes().filter((r) => r === RESUME_ROUTE).length).toBe(
      resumes,
    );
  },
};

/**
 * A failed action that is neither 404 nor 409 leaves the item pending on the
 * server: the stack keeps the row, and no handoff starts for it.
 *
 * @summary a failed Steer now keeps the item
 */
export const FailedSteerNowKeepsTheItem: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [pendingItem("q1", "queue", "check the docs later")],
    a11y: { config: { rules: [{ id: "aria-hidden-focus", enabled: false }] } },
  } satisfies ChatPageParameters & { a11y: object },
  beforeEach: () => {
    routeAlso({
      [`PATCH ${DELIVERY_ROUTE("q1")}`]: () =>
        Promise.resolve(
          jsonResponse({ statusCode: 500, message: "Server error" }, 500),
        ),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openedLiveRun(canvasElement);
    const stack = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.click(
      within(stack).getByRole("button", { name: /^Steer now/ }),
    );

    // The failed PATCH is read back against the list: the row stays.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(
      within(await canvas.findByRole("region", PENDING_REGION)).getByText(
        "check the docs later",
      ),
    ).toBeVisible();
  },
};

/**
 * Queue rows cannot be hurried while a compaction Run is live.
 *
 * @summary a queue item during compaction offers no Steer now
 */
export const QueueItemDuringCompactionOffersNoHurryActions: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: compactionRun({ status: "running_model" }),
    pending: [pendingItem("compact-q1", "queue", "check the docs later")],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openedLiveRun(canvasElement);
    const row = await canvas.findByRole("region", PENDING_REGION);

    await expect(
      within(row).queryByRole("button", { name: /^Steer now/ }),
    ).toBeNull();
    await expect(
      within(row).queryByRole("button", { name: /^Interrupt now/ }),
    ).toBeNull();
    await expect(
      within(row).getByRole("button", { name: /^Edit/ }),
    ).toBeVisible();
  },
};

/**
 * Text typed while a delivery send is in flight stays in the composer when
 * that send fails, below the restored text.
 *
 * @summary a failed send keeps text typed meanwhile
 */
export const FailedSendKeepsTextTypedMeanwhile: Story = {
  tags: ["ai-generated"],
  parameters: { latestRun: liveRun() } satisfies ChatPageParameters,
  beforeEach: () => {
    typingDone = new Promise<void>((resolve) => {
      releaseTyping = resolve;
    });
    routeAlso({
      [SEND_ROUTE]: async () => {
        await typingDone;

        return jsonResponse({ statusCode: 500, message: "Server error" }, 500);
      },
    });
  },
  play: async ({ canvasElement }) => {
    const input = await openedLiveRun(canvasElement);
    await userEvent.type(input, "first try{Enter}");
    await userEvent.type(input, "typed meanwhile");
    releaseTyping();

    await waitFor(() =>
      expect(composer(canvasElement)).toHaveValue(
        "first try\n\ntyped meanwhile",
      ),
    );
  },
};

/**
 * Esc interrupts while a steer is pending: the first press turns the steer
 * into an interrupt. After that delivery, between two segments, the second
 * press cancels the Run through the Chat's newest Run, the queue item stays
 * pending, and the draft in the composer never changes.
 *
 * @summary Esc twice stops everything
 */
export const EscTwiceStopsEverything: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [
      pendingItem("s1", "steer", "switch to the other branch"),
      pendingItem("q1", "queue", "then run the tests"),
    ],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    let interruptApplied = () => {};

    const applied = new Promise<void>((resolve) => {
      interruptApplied = resolve;
    });

    let delivered = false;
    let resumes = 0;
    routeAlso({
      [`PATCH ${DELIVERY_ROUTE("s1")}`]: () => {
        interruptApplied();

        return Promise.resolve(
          jsonResponse(
            pendingItem("s1", "interrupt", "switch to the other branch"),
          ),
        );
      },
      // The first segment streams until the interrupt applies and delivers its
      // message; the next segment has no stream yet.
      [RESUME_ROUTE]: () => {
        resumes += 1;

        return Promise.resolve(
          resumes === 1
            ? segmentStream("working on it", {
                messageId: "m2",
                before: async () => {
                  await applied;
                  delivered = true;
                },
              })
            : emptyResponse(),
        );
      },
      [HISTORY_ROUTE]: () =>
        liveHistory(
          delivered
            ? historyAfterDelivery("switch to the other branch")
            : HISTORY,
          delivered ? "m2" : "m1",
        ),
    });
    // Between segments no stream message names the Run.
    runIdToCancel.mockReturnValue(null);
    cancelRun.mockResolvedValue(undefined);
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await openedLiveRun(canvasElement);
    await canvas.findByText("switch to the other branch");
    await userEvent.type(input, "my unsent draft");

    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(sentRoutes()).toContain(`PATCH ${DELIVERY_ROUTE("s1")}`),
    );
    await expect(await sentBody(`PATCH ${DELIVERY_ROUTE("s1")}`)).toEqual({
      mode: "interrupt",
    });
    await expect(cancelRun).not.toHaveBeenCalled();

    // The Run delivers the interrupt: the live list no longer holds it, and
    // history shows its message while the next segment is not attached.
    applyLiveMessage(queryClient, {
      type: "chat.deliveries",
      chatId: CHAT_ID,
      items: [pendingItem("q1", "queue", "then run the tests")],
    });
    await transcriptShows(canvasElement, "switch to the other branch");
    await waitFor(() =>
      expect(
        sentRoutes().filter((route) => route === RESUME_ROUTE),
      ).toHaveLength(2),
    );

    await waitFor(async () => {
      await userEvent.keyboard("{Escape}");
      expect(cancelRun).toHaveBeenCalledWith(LIVE_RUN_ID);
    });
    await expect(canvas.getByText("then run the tests")).toBeVisible();
    await expect(composer(canvasElement)).toHaveValue("my unsent draft");
    await expect(
      sentRoutes().filter((route) => route.startsWith("PATCH ")),
    ).toHaveLength(1);
  },
};

/**
 * Both Stop controls belong to the live Run, not to independently running
 * background jobs in session details.
 *
 * @summary composer Stop and Esc leave background jobs running
 */
export const ComposerStopAndEscapeLeaveJobsRunning: Story = {
  tags: ["ai-generated"],
  parameters: {
    ...HEADED_CHAT,
    latestRun: liveRun(),
  } satisfies ChatPageParameters & typeof HEADED_CHAT,
  render: (args) => <ChatUnderHeader {...args} />,
  beforeEach: () => {
    serveChatCard(false);

    const job: ChatJobResponse = {
      id: "job-1",
      chatId: CHAT_ID,
      locator: "job://bash-1",
      intent: "Watching the web dev server",
      command: "pnpm --filter web dev",
      executor: "bash",
      state: "running",
      stoppedBy: null,
      startedAt: "2026-11-12T09:00:00.000Z",
      settledAt: null,
      stopRequestedAt: null,
      stopRequestedBy: null,
      outputs: [],
      truncated: [],
      exitCode: null,
      signal: null,
      outcomeUnknown: false,
      artifact: null,
    };

    let state = job.state;
    const stopRoute = `PATCH /api/v1/chats/${CHAT_ID}/jobs/${job.id}`;

    routeAlso({
      [JOBS_ROUTE]: () =>
        Promise.resolve(jsonResponse({ items: [{ ...job, state }] })),
      [stopRoute]: () => {
        state = "cancelled";

        return Promise.resolve(jsonResponse({ ...job, state }));
      },
    });
    runIdToCancel.mockReturnValue(null);
    cancelRun.mockResolvedValue(undefined);
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await openedLiveRun(canvasElement);
    const details = within(canvas.getByLabelText("Session details"));

    const jobStop = await details.findByRole("button", {
      name: "Stop Watching the web dev server",
    });

    await expect(jobStop).toBeEnabled();
    await userEvent.click(
      canvas.getByRole("button", { name: "Stop generation" }),
    );
    await userEvent.click(input);
    await userEvent.keyboard("{Escape}");

    await expect(cancelRun).toHaveBeenCalledTimes(2);
    await expect(
      everyRoute().filter((route) => route.includes("/jobs/")),
    ).toEqual([]);
    await expect(jobStop).toBeEnabled();
    await expect(details.queryByText("Stopping")).toBeNull();
  },
};

/** A background job of the Chat, running unless `overrides` settle it. */
function chatJob(
  overrides: Partial<ChatJobResponse> & Pick<ChatJobResponse, "id">,
): ChatJobResponse {
  return {
    chatId: CHAT_ID,
    locator: `job://${overrides.id}`,
    intent: null,
    command: null,
    executor: "bash",
    state: "running",
    stoppedBy: null,
    startedAt: new Date(Date.now() - 95_000).toISOString(),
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
  };
}

/**
 * The whole page with several background jobs running: session details head
 * the Jobs section with Stop all, above each job and its own stop.
 *
 * @summary session details with several running jobs
 */
export const SessionDetailsWithRunningJobs: Story = {
  tags: ["ai-generated"],
  // #232: Stop all's destructive pairing (`bg-destructive/10
  // text-destructive`, ~3.82:1) is the tracked low-contrast token defect.
  // Suppress only color-contrast until the token fix lands.
  parameters: { ...HEADED_CHAT, ...contrastKnownIssue232 },
  render: (args) => <ChatUnderHeader {...args} />,
  beforeEach: () => {
    serveChatCard(false);

    const jobs = [
      chatJob({ id: "bash-1", intent: "Serving verified Markdown previews" }),
      chatJob({ id: "bash-2", intent: "Watching the web dev server" }),
      chatJob({ id: "bash-3" }),
      chatJob({
        id: "bash-4",
        intent: "Running the API integration suite",
        state: "succeeded",
        settledAt: new Date().toISOString(),
        exitCode: 0,
      }),
    ];

    routeAlso({
      [JOBS_ROUTE]: () => Promise.resolve(jsonResponse({ items: jobs })),
    });
  },
  play: async ({ canvasElement }) => {
    const details = within(
      within(canvasElement).getByLabelText("Session details"),
    );

    await expect(
      await details.findByRole("button", { name: "Stop all 3 jobs" }),
    ).toBeVisible();
  },
};

/** The interrupted notice of an interrupt's delivered message, as the api
 *  stores it ahead of the owner text. */
const INTERRUPTED_NOTICE = contextPart(
  "interrupted",
  { stoppedCalls: [] },
  "The owner interrupted your previous step.",
);

/**
 * A reload of a Chat whose Run delivered an interrupt shows the segments in
 * order: the first reply, the interrupted notice, the delivered message, and
 * the second reply. The turn's actions follow the Run's message, which moved to
 * the delivered one.
 *
 * @summary a reload shows the segments
 */
export const ReloadShowsTheSegments: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [
      ...turns(["user", 1, "First question"]),
      rawChatMessage({
        id: "assistant-2",
        chatId: CHAT_ID,
        role: "assistant",
        seq: 2,
        inReplyTo: "user-1",
        parts: [{ type: "text", text: "First reply, cut short" }],
        usage: { runId: LIVE_RUN_ID, status: "aborted" },
      }),
      rawChatMessage({
        id: "user-3",
        chatId: CHAT_ID,
        role: "user",
        seq: 3,
        parts: [INTERRUPTED_NOTICE, { type: "text", text: "Change of plan" }],
      }),
      rawChatMessage({
        id: "assistant-4",
        chatId: CHAT_ID,
        role: "assistant",
        seq: 4,
        inReplyTo: "user-3",
        parts: [{ type: "text", text: "Second reply" }],
        usage: { runId: LIVE_RUN_ID, status: "completed" },
      }),
    ],
    latestRun: latestTurnRun({
      id: LIVE_RUN_ID,
      messageId: "user-3",
      status: "completed",
    }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    await settledChat(canvasElement, OPEN_CHAT_ROUTES, "Second reply");
    const first = transcriptText(canvasElement, "First reply, cut short");

    const notice = transcriptText(
      canvasElement,
      /You interrupted the previous step/,
    );

    const delivered = transcriptText(canvasElement, "Change of plan");
    const second = transcriptText(canvasElement, "Second reply");
    await expect(precedes(first, notice)).toBe(true);
    await expect(precedes(notice, delivered)).toBe(true);
    await expect(precedes(delivered, second)).toBe(true);
    // Only the latest reply carries the turn's actions.
    await expect(
      within(canvasElement).getAllByRole("button", { name: "Regenerate" }),
    ).toHaveLength(1);
  },
};

/**
 * A Run that failed with items pending leaves the queue paused: the stack says
 * nothing runs until the owner acts, and Continue stays available on the turn.
 *
 * @summary a failed Run shows a paused queue
 */
export const FailedRunShowsAPausedQueue: Story = {
  tags: ["ai-generated"],
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: latestTurnRun(),
    pending: [
      pendingItem("q1", "queue", "first queued thought"),
      pendingItem("q2", "queue", "second queued thought"),
    ],
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "I found the budget notes.",
    );

    const stack = await canvas.findByRole("region", PENDING_REGION);
    await expect(
      within(stack).getByText(/Paused — nothing runs until you send or steer/),
    ).toBeVisible();
    await expect(within(stack).getAllByRole("listitem")).toHaveLength(2);
    // The turn's actions reveal on hover, as for any settled turn.
    await expect(
      canvas.getByRole("button", { name: "Continue" }),
    ).toBeEnabled();
  },
};

/**
 * A stream that ends at a delivered message carries one segment: the page
 * adopts history, so the first reply and the delivered message are durable
 * rows, then attaches for the next segment, which streams into a new reply.
 *
 * @summary the next segment attaches after run.delivered
 */
export const NextSegmentAttachesAfterDelivery: Story = {
  tags: ["ai-generated"],
  parameters: { latestRun: liveRun() } satisfies ChatPageParameters,
  beforeEach: () => {
    let delivered = false;
    let resumes = 0;
    routeAlso({
      [RESUME_ROUTE]: () => {
        resumes += 1;

        return Promise.resolve(
          resumes === 1
            ? segmentStream("first segment reply", {
                messageId: "m2",
                before: () => {
                  delivered = true;
                },
              })
            : segmentStream("second segment reply"),
        );
      },
      [HISTORY_ROUTE]: () =>
        liveHistory(
          delivered ? historyAfterDelivery("steer message") : HISTORY,
          delivered ? "m2" : "m1",
        ),
    });
  },
  play: async ({ canvasElement }) => {
    await readyComposer(canvasElement);
    await transcriptShows(canvasElement, "second segment reply");
    const first = transcriptText(canvasElement, "first segment reply");
    const steer = transcriptText(canvasElement, "steer message");
    const second = transcriptText(canvasElement, "second segment reply");
    await expect(precedes(first, steer)).toBe(true);
    await expect(precedes(steer, second)).toBe(true);
    await expect(
      sentRoutes().filter((route) => route === RESUME_ROUTE),
    ).toHaveLength(2);
  },
};

const LIVE_FAILOVER = contextPart(
  "effective-context-change",
  {
    cause: "failover",
    fromModelId: CODEX.id,
    toModelId: CLAUDE_SONNET.id,
    failureClass: "overloaded",
  },
  "model failed over",
);

/** The history after a live switch: the closed codex reply, then the switch
 *  host message the segment delivery named. */
function historyAfterSwitch() {
  return [
    ...HISTORY,
    rawChatMessage({
      id: "a1",
      chatId: CHAT_ID,
      role: "assistant",
      seq: 2,
      inReplyTo: "m1",
      parts: [{ type: "text", text: "first segment reply" }],
      usage: { runId: LIVE_RUN_ID, modelId: CODEX.id, status: "error" },
    }),
    rawChatMessage({
      id: "m2",
      chatId: CHAT_ID,
      role: "user",
      seq: 3,
      host: true,
      parts: [LIVE_FAILOVER],
    }),
  ];
}

/**
 * A switch inside a live Run shows the boundary before any reload: the stream
 * ends at the switch host message, the page adopts history, and the next
 * segment streams on the new model, leaving two replies with the boundary
 * between them (model-roles "The live view shows the switch").
 *
 * @summary a live switch shows the boundary between two replies
 */
export const LiveViewShowsTheSwitch: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: {
      ...liveRun(),
      selector: "@coding",
      modelId: CODEX.id,
    },
  } satisfies ChatPageParameters,
  beforeEach: () => {
    let delivered = false;
    let resumes = 0;
    serveRoleCatalog();
    routeAlso({
      [RESUME_ROUTE]: () => {
        resumes += 1;

        return Promise.resolve(
          resumes === 1
            ? segmentStream("first segment reply", {
                messageId: "m2",
                before: () => {
                  delivered = true;
                },
              })
            : segmentStream("second segment reply"),
        );
      },
      [HISTORY_ROUTE]: () =>
        liveHistory(
          delivered ? historyAfterSwitch() : HISTORY,
          delivered ? "m2" : "m1",
        ),
    });
  },
  play: async ({ canvasElement }) => {
    await readyComposer(canvasElement);
    await transcriptShows(canvasElement, "second segment reply");
    const first = transcriptText(canvasElement, "first segment reply");

    const boundary = within(canvasElement).getByRole("button", {
      name: `Model changed from ${CODEX.id} to ${CLAUDE_SONNET.id}: provider overload`,
    });

    const second = transcriptText(canvasElement, "second segment reply");
    await expect(precedes(first, boundary)).toBe(true);
    await expect(precedes(boundary, second)).toBe(true);
  },
};

/**
 * A role Run parked in a quota wait offers its next candidate in the box: the
 * action names the model and marks it paid, moves the same Run server-side,
 * and re-reads the Chat (model-roles "A role Run in a quota wait offers the
 * next candidate").
 *
 * @summary the quota box offers the role's next candidate
 */
export const QuotaWaitOffersNextCandidate: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: {
      ...liveRun(),
      status: "awaiting_quota",
      selector: "@coding",
      modelId: CODEX.id,
      quotaWait: {
        failureClass: "quota_exhausted",
        resetsAt: new Date(QUOTA_STORY_NOW + 183_600_000).toISOString(),
        wakeAt: new Date(QUOTA_STORY_NOW + 183_675_000).toISOString(),
      },
    },
  } satisfies ChatPageParameters,
  beforeEach: () => {
    setChatMarkdownLoadForTests(() => Promise.resolve(RENDERERS));
    serveRoleCatalog();
    nextCandidateRun.mockClear();
    nextCandidateRun.mockResolvedValue(true);
    const original = Date.now;
    Date.now = () => QUOTA_STORY_NOW;

    return () => {
      Date.now = original;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(composer(canvasElement)).toBeEnabled());
    await userEvent.click(
      await canvas.findByRole("button", {
        name: "Continue on next candidate → Claude Sonnet (paid)",
      }),
    );

    await expect(nextCandidateRun).toHaveBeenCalledWith(LIVE_RUN_ID);
    // The action re-reads the Chat, so the moved Run's segment replaces the
    // box's state.
    await waitFor(() =>
      expect(
        chatRoutes().filter((route) => route === HISTORY_ROUTE).length,
      ).toBeGreaterThan(1),
    );
  },
};

let releaseFirstDelivery!: () => void;
let firstDelivery: Promise<void>;
let releaseDeliveredHistory!: () => void;
let deliveredHistory: Promise<void>;
let deliveredHistoryStarted: Promise<void>;
let currentDeliveries: Array<ChatDeliveryResponse>;
/**
 * The steer item's id is not its delivered message's id. When the live list
 * drops the item after the stream named the message but before history is
 * adopted, the next segment still attaches.
 *
 * @summary the next segment attaches when the live update comes first
 */

export const LiveUpdateBeforeHistoryStillAttaches: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: liveRun(),
    pending: [pendingItem("s1", "steer", "steer message")],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    let resumes = 0;
    let delivered = false;
    let announceHistoryStarted!: () => void;

    firstDelivery = new Promise<void>((resolve) => {
      releaseFirstDelivery = resolve;
    });
    deliveredHistory = new Promise<void>((resolve) => {
      releaseDeliveredHistory = resolve;
    });
    deliveredHistoryStarted = new Promise<void>((resolve) => {
      announceHistoryStarted = resolve;
    });
    currentDeliveries = [pendingItem("s1", "steer", "steer message")];

    routeAlso({
      [RESUME_ROUTE]: () => {
        resumes += 1;

        return Promise.resolve(
          resumes === 1
            ? segmentStream("first segment reply", {
                messageId: "m2",
                before: async () => {
                  await firstDelivery;
                  delivered = true;
                },
              })
            : segmentStream("second segment reply"),
        );
      },
      [HISTORY_ROUTE]: async () => {
        if (!delivered) return liveHistory(HISTORY);

        announceHistoryStarted();

        await deliveredHistory;

        return liveHistory(historyAfterDelivery("steer message"), "m2");
      },
      [DELIVERIES_ROUTE]: () =>
        Promise.resolve(jsonResponse({ items: currentDeliveries })),
    });
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    try {
      await openedLiveRun(canvasElement);
      await transcriptShows(canvasElement, "first segment reply");

      const initialPending = await canvas.findByRole("region", PENDING_REGION);
      await expect(
        within(initialPending).getByText("steer message"),
      ).toBeVisible();

      releaseFirstDelivery();
      await deliveredHistoryStarted;

      currentDeliveries = [];
      applyLiveMessage(queryClient, {
        type: "chat.deliveries",
        chatId: CHAT_ID,
        items: [],
      });
      await waitFor(() => {
        const pending = canvas.queryByRole("region", PENDING_REGION);
        expect(
          pending ? within(pending).queryByText("steer message") : null,
        ).toBeNull();
      });
      await expect(
        sentRoutes().filter((route) => route === RESUME_ROUTE),
      ).toHaveLength(1);

      releaseDeliveredHistory();
      await transcriptShows(canvasElement, "second segment reply");
      await expect(
        precedes(
          transcriptText(canvasElement, "steer message"),
          transcriptText(canvasElement, "second segment reply"),
        ),
      ).toBe(true);
      await expect(
        sentRoutes().filter((route) => route === RESUME_ROUTE),
      ).toHaveLength(2);
    } finally {
      releaseFirstDelivery();
      releaseDeliveredHistory();
    }
  },
};

let releaseBrokenSend = () => {};
let finishRecoveredSend = () => {};

function supersededReply(retry: Promise<void>, finished: Promise<void>) {
  const run = new AgUiRunEvents(LIVE_RUN_ID);
  const earlierMessageId = `${LIVE_RUN_ID}:earlier`;
  const discardedReasoningId = `${LIVE_RUN_ID}:reasoning`;
  const discardedTextId = `${LIVE_RUN_ID}:discarded`;
  const recoveredMessageId = `${LIVE_RUN_ID}:recovered`;

  return agUiStreamResponse(async (writer) => {
    writer.write([
      run.started(),
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: earlierMessageId,
        role: "assistant",
      },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: earlierMessageId,
        delta: "Completed earlier step.",
      },
      { type: EventType.TEXT_MESSAGE_END, messageId: earlierMessageId },
      { type: EventType.REASONING_START, messageId: discardedReasoningId },
      {
        type: EventType.REASONING_MESSAGE_START,
        messageId: discardedReasoningId,
        role: "reasoning",
      },
      {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: discardedReasoningId,
        delta: "Discarded unfinished reasoning",
      },
      {
        type: EventType.REASONING_MESSAGE_END,
        messageId: discardedReasoningId,
      },
      { type: EventType.REASONING_END, messageId: discardedReasoningId },
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: discardedTextId,
        role: "assistant",
      },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: discardedTextId,
        delta: "Discarded partial answer",
      },
    ]);
    await retry;
    writer.write([
      { type: EventType.TEXT_MESSAGE_END, messageId: discardedTextId },
      {
        type: EventType.CUSTOM,
        name: "llame.model-superseded",
        value: { messageIds: [discardedReasoningId, discardedTextId] },
      },
      {
        type: EventType.CUSTOM,
        name: "llame.model-retrying",
        value: { code: "stream_broken", retry: 1, delayMs: 0 },
      },
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: recoveredMessageId,
        role: "assistant",
      },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: recoveredMessageId,
        delta: "Recovered complete answer.",
      },
    ]);
    await finished;
    writer.write([
      { type: EventType.TEXT_MESSAGE_END, messageId: recoveredMessageId },
      run.finished(),
    ]);
  });
}

/**
 * Exercise supersession during streaming without reloading the Chat.
 * @summary Removes discarded output from a live reply.
 */
export const SupersededSendLeavesLiveReply: Story = {
  tags: ["ai-generated"],
  parameters: { latestRun: liveRun() } satisfies ChatPageParameters,
  beforeEach: () => {
    setChatMarkdownLoadForTests(() => Promise.resolve(RENDERERS));

    const retry = new Promise<void>((resolve) => {
      releaseBrokenSend = resolve;
    });

    const finished = new Promise<void>((resolve) => {
      finishRecoveredSend = resolve;
    });

    routeAlso({
      [RESUME_ROUTE]: () => Promise.resolve(supersededReply(retry, finished)),
    });

    return () => {
      releaseBrokenSend();
      finishRecoveredSend();
    };
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(composer(canvasElement)).toBeEnabled());
    await transcriptShows(canvasElement, "Discarded partial answer");
    releaseBrokenSend();
    await transcriptShows(canvasElement, "Recovered complete answer.");
    const transcript = within(within(canvasElement).getByRole("log"));
    await expect(transcript.getByText("Completed earlier step.")).toBeVisible();
    await expect(transcript.queryByText("Discarded partial answer")).toBeNull();
    await expect(
      transcript.queryByText("Discarded unfinished reasoning"),
    ).toBeNull();
  },
};

/**
 * Exercise reconstruction after reloading a Chat with a superseded send.
 * @summary Keeps discarded output absent from replay.
 */
export const SupersededSendStaysAbsentOnReplay: Story = {
  tags: ["ai-generated"],
  parameters: { latestRun: liveRun() } satisfies ChatPageParameters,
  beforeEach: () => {
    setChatMarkdownLoadForTests(() => Promise.resolve(RENDERERS));

    const finished = new Promise<void>((resolve) => {
      finishRecoveredSend = resolve;
    });

    routeAlso({
      [RESUME_ROUTE]: () =>
        Promise.resolve(supersededReply(Promise.resolve(), finished)),
    });

    return () => finishRecoveredSend();
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(composer(canvasElement)).toBeEnabled());
    await transcriptShows(canvasElement, "Recovered complete answer.");
    const transcript = within(within(canvasElement).getByRole("log"));
    await expect(transcript.getByText("Completed earlier step.")).toBeVisible();
    await expect(transcript.queryByText("Discarded partial answer")).toBeNull();
    await expect(
      transcript.queryByText("Discarded unfinished reasoning"),
    ).toBeNull();
  },
};

export const QuotaWaitStopPreservesPendingSteer: Story = {
  tags: ["ai-generated"],
  parameters: {
    latestRun: {
      ...liveRun(),
      status: "awaiting_quota",
      quotaWait: {
        failureClass: "quota_exhausted",
        resetsAt: new Date(QUOTA_STORY_NOW + 183_600_000).toISOString(),
        wakeAt: new Date(QUOTA_STORY_NOW + 183_675_000).toISOString(),
      },
    },
    pending: [
      pendingItem("quota-steer", "steer", "check the restored provider"),
    ],
  } satisfies ChatPageParameters,
  beforeEach: () => {
    setChatMarkdownLoadForTests(() => Promise.resolve(RENDERERS));
    cancelRun.mockResolvedValue(undefined);
    const original = Date.now;
    Date.now = () => QUOTA_STORY_NOW;

    return () => {
      Date.now = original;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(composer(canvasElement)).toBeEnabled());
    const pending = await canvas.findByRole("region", PENDING_REGION);
    await userEvent.type(composer(canvasElement), "draft for later");
    await userEvent.click(
      canvas.getByRole("button", { name: "Stop waiting for quota reset" }),
    );
    await expect(cancelRun).toHaveBeenCalledWith(LIVE_RUN_ID);
    await expect(
      within(pending).getByText("check the restored provider"),
    ).toBeVisible();
    await expect(composer(canvasElement)).toHaveValue("draft for later");
    await expect(chatRoutes()).not.toContain(
      `PATCH ${DELIVERY_ROUTE("quota-steer")}`,
    );
  },
};

export const FailedTurnWithQuotaReset: Story = {
  parameters: {
    history: [TURN_USER_ROW],
    latestRun: latestTurnRun({
      error: "The provider quota is exhausted.",
      errorCode: "quota_exhausted",
      errorResetsAt: FAILED_QUOTA_RESET_AT,
    }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    await expect(
      canvas.getByText("The provider quota is exhausted."),
    ).toBeVisible();
    await expect(
      canvas.getByText(new Date(FAILED_QUOTA_RESET_AT).toLocaleString()),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Regenerate" }),
    ).toBeVisible();
  },
};

export const FailedCompactionWithQuotaReset: Story = {
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: compactionRun({
      status: "failed",
      error: "The summary provider quota is exhausted.",
      errorCode: "quota_exhausted",
      errorResetsAt: FAILED_QUOTA_RESET_AT,
    }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    await expect(canvas.getByText("Compaction failed")).toBeVisible();
    await expect(
      canvas.getByText("The summary provider quota is exhausted."),
    ).toBeVisible();
    await expect(
      canvas.getByText(new Date(FAILED_QUOTA_RESET_AT).toLocaleString()),
    ).toBeVisible();
    await expect(
      canvas.queryByRole("button", { name: "Regenerate" }),
    ).toBeNull();
  },
};

export const FailedPartialReplyWithQuotaReset: Story = {
  parameters: {
    history: [TURN_USER_ROW, TURN_REPLY_ROW],
    latestRun: latestTurnRun({
      error: "The provider quota is exhausted.",
      errorCode: "quota_exhausted",
      errorResetsAt: FAILED_QUOTA_RESET_AT,
    }),
  } satisfies ChatPageParameters,
  play: async ({ canvasElement }) => {
    const canvas = await settledTurnChat(
      canvasElement,
      OPEN_CHAT_ROUTES.length,
      "Search my conversations for budget notes.",
    );

    await expect(
      canvas.getByText("The provider quota is exhausted."),
    ).toBeVisible();
    await expect(
      canvas.getByText(new Date(FAILED_QUOTA_RESET_AT).toLocaleString()),
    ).toBeVisible();
  },
};
