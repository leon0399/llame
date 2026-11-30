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

    const status = statusByJob[jobId] ?? 200;

    const body =
      status < 400 ? {} : { message: `Refused with ${String(status)}.` };

    return Promise.resolve(jsonResponse(body, status));
  });
}

describe("useStopChatJobs", () => {
  it("names each job whose stop failed, and only those", async () => {
    answerStops({ "job-2": 503 });
    const { result } = renderStop();

    result.current.mutate({ chatId: "chat-1", jobIds: ["job-1", "job-2"] });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(Object.keys(result.current.failures)).toEqual(["job-2"]);
    // The tooltip carries the API's own sentence, not the request line.
    expect(result.current.failures["job-2"]).toBe("Refused with 503.");
  });

  it("does not report a job that settled before its stop arrived", async () => {
    answerStops({ "job-1": 409 });
    const { result } = renderStop();

    result.current.mutate({ chatId: "chat-1", jobIds: ["job-1"] });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.failures).toEqual({});
  });

  it("keeps a job's failure through a stop of another job, until that job's own retry", async () => {
    answerStops({ "job-1": 503 });
    const { result } = renderStop();

    result.current.mutate({ chatId: "chat-1", jobIds: ["job-1"] });
    await waitFor(() =>
      expect(result.current.failures).toHaveProperty("job-1"),
    );

    result.current.mutate({ chatId: "chat-1", jobIds: ["job-2"] });
    await waitFor(() =>
      expect(result.current.variables?.jobIds).toEqual(["job-2"]),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(Object.keys(result.current.failures)).toEqual(["job-1"]);

    answerStops({});
    result.current.mutate({ chatId: "chat-1", jobIds: ["job-1"] });
    await waitFor(() => expect(result.current.failures).toEqual({}));
  });
});
