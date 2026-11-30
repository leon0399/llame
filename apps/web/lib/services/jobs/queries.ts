import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { useOptionalLiveUpdates } from "@/contexts/live-updates-context";
import { getApiErrorStatus } from "../../api/errors";
import {
  listChatJobs,
  readChatJobOutput,
  stopChatJob,
} from "../../api/generated/chats/chats";
import { ChangeChatJobDtoState } from "../../api/generated/models";
import type { ChatJobResponse } from "../../api/generated/models";
import { createAuthenticatedBrowserFetch } from "../../api/fetch";

export const chatJobsQueryKeys = {
  all: ["chat-jobs"] as const,
  chat: (chatId: string) => [...chatJobsQueryKeys.all, chatId] as const,
  // Outside `chat`, so a job-list refresh never refetches settled output.
  output: (chatId: string, jobId: string) =>
    ["chat-job-output", chatId, jobId] as const,
};

const JOBS_POLL_MS = 4000;

export function chatJobsQueryOptions(chatId: string, liveConnected: boolean) {
  return queryOptions({
    queryKey: chatJobsQueryKeys.chat(chatId),
    queryFn: ({ signal }) =>
      listChatJobs(
        chatId,
        { signal },
        createAuthenticatedBrowserFetch(globalThis.fetch),
      ),
    // `chat.upserted` refreshes this cache while connected. Poll only when
    // the live connection is absent; the hook is enabled only while open.
    refetchInterval: liveConnected ? false : JOBS_POLL_MS,
  });
}

export function isLiveChatJob(job: ChatJobResponse): boolean {
  return job.state === "running";
}

export function useChatJobs(chatId: string, enabled: boolean) {
  const liveConnected = useOptionalLiveUpdates()?.connected ?? false;

  return useQuery({
    ...chatJobsQueryOptions(chatId, liveConnected),
    enabled,
    refetchIntervalInBackground: true,
  });
}

/**
 * A settled job's stored output. It never changes once the job settles, so
 * it is read once, when the owner first opens the job, and kept.
 */
export function useChatJobOutput(
  chatId: string,
  jobId: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: chatJobsQueryKeys.output(chatId, jobId),
    queryFn: ({ queryKey: [, keyChatId, keyJobId], signal }) =>
      readChatJobOutput(
        keyChatId,
        keyJobId,
        { signal },
        createAuthenticatedBrowserFetch(globalThis.fetch),
      ),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useStopChatJobs() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      chatId,
      jobIds,
    }: {
      chatId: string;
      jobIds: Array<string>;
    }) => {
      const fetchFn = createAuthenticatedBrowserFetch(globalThis.fetch);
      const request = { state: ChangeChatJobDtoState.cancelled };

      // Each job settles on its own, so the result names the jobs whose stop
      // failed, by id, with the reason. A 409 means the job settled before
      // the stop arrived; the refetch below moves it to Finished.
      const failures = await Promise.all(
        jobIds.map((jobId) =>
          stopChatJob(chatId, jobId, request, undefined, fetchFn).then(
            () => [],
            (error: unknown) =>
              getApiErrorStatus(error) === 409
                ? []
                : [[jobId, errorMessage(error)] as const],
          ),
        ),
      );

      return Object.fromEntries(failures.flat());
    },
    onSettled: (_jobs, _error, { chatId }) =>
      queryClient.invalidateQueries({
        queryKey: chatJobsQueryKeys.chat(chatId),
      }),
  });
}
