import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { CheckoutWorktreeTreeResponse } from "../../api/generated/models";
import {
  jsonResponse,
  requestFromCall,
  stubFetch,
} from "../../test-support/fetch-stub";
import {
  checkoutInventoryOptions,
  inventoryRegisteredChildren,
} from "./inventory";

const tree: CheckoutWorktreeTreeResponse = {
  main: {
    kind: "registered",
    checkout: {
      id: "main",
      repositoryId: "repo",
      executorId: "host",
      path: "machine://host/main",
      kind: "main",
      parentCheckoutId: null,
      chatIds: [],
      leaseChatId: null,
    },
    observation: {
      state: "observed",
      path: "machine://host/main",
      branch: "main",
      head: "a".repeat(40),
      locked: false,
      prunable: false,
      pathState: "present",
    },
  },
  entries: [],
  mainRoot: "machine://host/main",
  observedAt: "2026-12-01T12:00:00Z",
  expiresAt: "2026-12-01T12:00:05Z",
  complete: true,
};

let fetchMock: ReturnType<typeof stubFetch>;
const clients: Array<QueryClient> = [];

function client() {
  const value = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  clients.push(value);

  return value;
}

beforeEach(() => {
  fetchMock = stubFetch();
});

afterEach(() => {
  for (const value of clients.splice(0)) value.clear();
  vi.unstubAllGlobals();
});

it("uses one cancellable authenticated subtree request and no retries", async () => {
  fetchMock.mockResolvedValue(jsonResponse(tree));
  const options = checkoutInventoryOptions("main");
  const result = await client().fetchQuery(options);
  expect(result).toEqual({ state: "observed", snapshot: tree });
  const request = requestFromCall(fetchMock);
  expect(new URL(request.url).pathname).toBe(
    "/api/v1/checkouts/main/worktrees",
  );
  expect(request.credentials).toBe("include");
  expect(options.retry).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("does not resurrect a denied snapshot after a later availability failure", async () => {
  const cache = client();
  const options = checkoutInventoryOptions("main");
  fetchMock.mockResolvedValueOnce(jsonResponse(tree));
  await cache.fetchQuery(options);
  fetchMock.mockResolvedValueOnce(
    jsonResponse({ code: "permission_denied", message: "Denied" }, 403),
  );
  await cache.invalidateQueries({ queryKey: options.queryKey });
  expect(await cache.fetchQuery(options)).toEqual({
    state: "denied",
    message: "Denied",
  });
  fetchMock.mockRejectedValueOnce(new TypeError("Offline"));
  await cache.invalidateQueries({ queryKey: options.queryKey });
  expect(await cache.fetchQuery(options)).toMatchObject({
    state: "unavailable",
    snapshot: null,
    blocked: true,
  });
  fetchMock.mockRejectedValueOnce(new TypeError("Still offline"));
  await cache.invalidateQueries({ queryKey: options.queryKey });
  expect(await cache.fetchQuery(options)).toMatchObject({ blocked: true });
  fetchMock.mockResolvedValueOnce(jsonResponse(tree));
  await cache.invalidateQueries({ queryKey: options.queryKey });
  expect(await cache.fetchQuery(options)).toEqual({
    state: "observed",
    snapshot: tree,
  });
});

it("keeps an authorized historical snapshot only for availability failures", async () => {
  const cache = client();
  const options = checkoutInventoryOptions("main");
  fetchMock.mockResolvedValueOnce(jsonResponse(tree));
  await cache.fetchQuery(options);
  fetchMock.mockRejectedValueOnce(new TypeError("Offline"));
  await cache.invalidateQueries({ queryKey: options.queryKey });
  expect(await cache.fetchQuery(options)).toMatchObject({
    state: "unavailable",
    snapshot: tree,
    blocked: false,
  });
});

it("bounds distinct requests to two and starts the next only when a read finishes", async () => {
  const replies: Array<(value: Response) => void> = [];
  fetchMock.mockImplementation(
    () => new Promise<Response>((resolve) => replies.push(resolve)),
  );
  const cache = client();

  const reads = ["one", "two", "three"].map((id) =>
    cache.fetchQuery(checkoutInventoryOptions(id)),
  );

  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  const first = replies.shift();

  if (first === undefined) throw new Error("First read did not start.");
  first(jsonResponse(tree));
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

  for (const reply of replies.splice(0)) reply(jsonResponse(tree));
  await Promise.all(reads);
});

it("drops a cancelled queued read without making its HTTP request", async () => {
  const replies: Array<(value: Response) => void> = [];
  fetchMock.mockImplementation(
    () => new Promise<Response>((resolve) => replies.push(resolve)),
  );
  const cache = client();
  const one = cache.fetchQuery(checkoutInventoryOptions("one"));
  const two = cache.fetchQuery(checkoutInventoryOptions("two"));
  const threeOptions = checkoutInventoryOptions("three");
  const three = cache.fetchQuery(threeOptions).catch(() => undefined);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await cache.cancelQueries({ queryKey: threeOptions.queryKey });

  for (const reply of replies.splice(0)) reply(jsonResponse(tree));
  await Promise.all([one, two, three]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("keeps a shared read until its last expanded consumer collapses", async () => {
  let finish: ((response: Response) => void) | undefined;
  fetchMock.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const cache = client();
  const options = checkoutInventoryOptions("main");
  const first = new QueryObserver(cache, options);
  const second = new QueryObserver(cache, options);
  const collapseFirst = first.subscribe(() => undefined);
  const collapseSecond = second.subscribe(() => undefined);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  const request = requestFromCall(fetchMock);
  collapseFirst();
  expect(request.signal.aborted).toBe(false);
  collapseSecond();
  await vi.waitFor(() => expect(request.signal.aborted).toBe(true));

  if (finish === undefined)
    throw new Error("Shared inventory request did not start.");
  finish(jsonResponse(tree));
});

it("uses server expiry rather than the provider's default freshness window", async () => {
  vi.useFakeTimers();

  try {
    vi.setSystemTime(new Date("2026-12-01T12:00:01Z"));
    fetchMock.mockResolvedValue(jsonResponse(tree));
    const cache = client();
    const options = checkoutInventoryOptions("main");
    await cache.fetchQuery(options);
    await cache.fetchQuery(options);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-01T12:00:06Z"));
    await cache.fetchQuery(options);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("uses fresh owner registrations instead of stale catalog rows after refresh", () => {
  const old = {
    ...tree.main.checkout,
    id: "removed",
    path: "machine://host/removed",
    kind: "worktree",
    parentCheckoutId: "main",
  } satisfies typeof tree.main.checkout;

  const added = { ...old, id: "added", path: "machine://host/added" };

  const snapshot = {
    ...tree,
    entries: [
      {
        kind: "registered",
        checkout: added,
        observation: tree.main.observation,
      },
    ],
  } satisfies CheckoutWorktreeTreeResponse;

  expect(
    inventoryRegisteredChildren({ state: "observed", snapshot }, [old]),
  ).toEqual([added]);
  expect(
    inventoryRegisteredChildren(
      { state: "unavailable", snapshot, blocked: false, message: "Offline" },
      [old],
    ),
  ).toEqual([old]);
});
