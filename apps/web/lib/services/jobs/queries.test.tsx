// @vitest-environment jsdom

import * as React from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { useStopChatJobs } from "./queries";
import { jsonResponse, stubFetch } from "../../test-support/fetch-stub";

let fetchMock: Mock<typeof fetch>;

beforeEach(() => {
  fetchMock = stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderStop() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });

  return renderHook(() => useStopChatJobs(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

/** Answers each job's stop by the id at the end of its URL. */
function answerStops(statusByJob: Record<string, number>) {
  fetchMock.mockImplementation((input) => {
    const url = input instanceof Request ? input.url : String(input);
    const jobId = url.split("/").at(-1) ?? "";

    return Promise.resolve(jsonResponse({}, statusByJob[jobId] ?? 200));
  });
}

describe("useStopChatJobs", () => {
  it("names each job whose stop failed, and only those", async () => {
    answerStops({ "job-2": 503 });
    const { result } = renderStop();

    result.current.mutate({ chatId: "chat-1", jobIds: ["job-1", "job-2"] });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(Object.keys(result.current.data ?? {})).toEqual(["job-2"]);
    expect(result.current.data?.["job-2"]).toMatch(/503/);
  });

  it("does not report a job that settled before its stop arrived", async () => {
    answerStops({ "job-1": 409 });
    const { result } = renderStop();

    result.current.mutate({ chatId: "chat-1", jobIds: ["job-1"] });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({});
  });
});
