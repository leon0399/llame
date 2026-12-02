import { useMutation, useQueryClient } from "@tanstack/react-query";

import { getApiErrorStatus } from "../../api/errors";
import { updateChat as updateChatEndpoint } from "../../api/generated/chats/chats";
import {
  createProject as createProjectEndpoint,
  deleteProject as deleteProjectEndpoint,
  linkProjectRepository as linkProjectRepositoryEndpoint,
  unlinkProjectRepository as unlinkProjectRepositoryEndpoint,
  updateProject as updateProjectEndpoint,
  updateProjectRepositoryLink as updateProjectRepositoryLinkEndpoint,
} from "../../api/generated/projects/projects";
import type { ProjectRepositoryLinkResponse } from "../../api/generated/models";
import { createAuthenticatedBrowserFetch } from "../../api/fetch";
import { toast } from "@workspace/ui/components/sonner";
import { chatQueryKeys } from "../chat/queries";
import { pinQueryKeys } from "../pins/queries";
import { repositoryQueryKeys } from "../repositories/queries";
import { projectQueryKeys } from "./queries";
import type { IsolationPolicy, ProjectResponse } from "./types";

function authenticatedFetch(): typeof fetch {
  return createAuthenticatedBrowserFetch(globalThis.fetch);
}

/*
 * Project management — owner-scoped CRUD via POST/PATCH/DELETE
 * /api/v1/projects(/:id), mirroring ../chat/management.ts's shape (folders-only,
 * no membership/sharing here — SPEC's projects-foundation slice). Mutations
 * invalidate the project list on success; a failure surfaces a toast rather
 * than failing silently. Rename/delete also invalidate the pins list (design
 * D5a) — the pins cache holds its own denormalized copy of the project name.
 * A details PATCH replaces the cached detail with its authoritative response.
 */

/** A new project's details: a name, and a description or null for none. */
export type NewProjectDetails = { name: string; description: string | null };

export async function createProject(
  details: NewProjectDetails,
): Promise<ProjectResponse> {
  return createProjectEndpoint(details, undefined, authenticatedFetch());
}

export function useCreateProject() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: createProject,
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: projectQueryKeys.lists() }),
    onError: () => toast.error("Couldn't create the project."),
  });
}

/** The mutable project fields (PATCH /api/v1/projects/:id). An omitted field is
 *  left unchanged; `description: null` clears the description, and
 *  `instructions: null` clears the literal owner instructions. */
export type UpdateProjectPatch = {
  name?: string;
  description?: string | null;
  instructions?: string | null;
};

export async function updateProject(
  id: string,
  patch: UpdateProjectPatch,
): Promise<ProjectResponse> {
  return updateProjectEndpoint(id, patch, undefined, authenticatedFetch());
}

export function useUpdateProject() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, ...patch }: { id: string } & UpdateProjectPatch) =>
      updateProject(id, patch),
    onSuccess: async (project, { id, name }) => {
      // Keep the PATCH result even if a list refresh fails.
      queryClient.setQueriesData<Array<ProjectResponse>>(
        { queryKey: projectQueryKeys.lists() },
        (rows) =>
          rows?.some((row) => row.id === id)
            ? rows.map((row) => (row.id === id ? project : row))
            : rows,
      );
      queryClient.setQueriesData<ProjectResponse>(
        { queryKey: projectQueryKeys.detail(id), exact: true },
        () => project,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: projectQueryKeys.lists() }),
        name === undefined
          ? undefined
          : queryClient.invalidateQueries({ queryKey: pinQueryKeys.list() }),
        // The repository catalog names each linked Project.
        name === undefined
          ? undefined
          : queryClient.invalidateQueries({
              queryKey: repositoryQueryKeys.list(),
            }),
      ]);
    },
    onError: () => toast.error("Couldn't save the project."),
  });
}

export async function setProjectArchive(
  id: string,
  archived: boolean,
): Promise<ProjectResponse> {
  return updateProjectEndpoint(
    id,
    { archived },
    undefined,
    authenticatedFetch(),
  );
}

export function useSetProjectArchive() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
      setProjectArchive(id, archived),
    onSuccess: (project, { id }) => {
      queryClient.setQueriesData<Array<ProjectResponse>>(
        { queryKey: projectQueryKeys.lists() },
        (rows) =>
          rows?.some((row) => row.id === id)
            ? rows.map((row) => (row.id === id ? project : row))
            : rows,
      );
      queryClient.setQueriesData<ProjectResponse>(
        { queryKey: projectQueryKeys.detail(id), exact: true },
        () => project,
      );
      queryClient.invalidateQueries({ queryKey: projectQueryKeys.lists() });
      queryClient.invalidateQueries({ queryKey: pinQueryKeys.list() });
      queryClient.invalidateQueries({ queryKey: repositoryQueryKeys.list() });
    },
    onError: (_err, { archived }) =>
      toast.error(
        archived
          ? "Couldn't archive the project."
          : "Couldn't unarchive the project.",
      ),
  });
}

export async function deleteProject(id: string): Promise<void> {
  try {
    await deleteProjectEndpoint(id, undefined, authenticatedFetch());
  } catch (error) {
    // 404 = already gone (e.g. a double-click's second request). That IS the
    // desired end state, so treat delete as idempotent rather than erroring.
    if (getApiErrorStatus(error) === 404) return;
    throw error;
  }
}

export function useDeleteProject() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => deleteProject(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: projectQueryKeys.lists() });
      // Deleting a project unfiles its chats server-side (ON DELETE SET
      // NULL — projects-repository.ts) rather than deleting them — refresh
      // the chat list too, so they reappear under the unfiled/time-grouped
      // sidebar list instead of looking like they vanished.
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.lists() });
      queryClient.invalidateQueries({ queryKey: pinQueryKeys.list() });
      // Its links leave the repository catalog with it.
      queryClient.invalidateQueries({ queryKey: repositoryQueryKeys.list() });
    },
    onError: () => toast.error("Couldn't delete the project."),
  });
}

/**
 * File/unfile a chat via the chats resource (PATCH /api/v1/chats/:id
 * { projectId }) — a uuid files the chat into that project, null unfiles it.
 */
export async function fileChat(
  chatId: string,
  projectId: string | null,
): Promise<void> {
  await updateChatEndpoint(
    chatId,
    { projectId },
    undefined,
    authenticatedFetch(),
  );
}

export function useFileChat() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      chatId,
      projectId,
    }: {
      chatId: string;
      projectId: string | null;
    }) => fileChat(chatId, projectId),
    // Filing never changes a `projects` row — grouping is client-derived from
    // the chats list — so only the chat list needs invalidating.
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: chatQueryKeys.lists() }),
    onError: (_error, { projectId }) =>
      toast.error(
        projectId
          ? "Couldn't move the chat."
          : "Couldn't remove the chat from its project.",
      ),
  });
}

/*
 * Project repository links — the project page's own edit surface for the
 * repositories a project links. A write refreshes the project's link list; the
 * caller renders the server's typed refusal inline (an archived project, a
 * duplicate link, a colliding primary), so these hooks add no second, generic
 * toast.
 */

export type LinkProjectRepositoryInput = {
  projectId: string;
  repositoryId: string;
  /** The project's own label; the route defaults it to the display name. */
  alias?: string;
  /** Makes this the project's primary link, clearing the previous one. */
  isPrimary?: boolean;
  isolation?: IsolationPolicy;
};

export async function linkProjectRepository(
  input: LinkProjectRepositoryInput,
): Promise<ProjectRepositoryLinkResponse> {
  const { projectId, ...dto } = input;

  return linkProjectRepositoryEndpoint(
    projectId,
    dto,
    undefined,
    authenticatedFetch(),
  );
}

export function useLinkProjectRepository() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: linkProjectRepository,
    onSuccess: (_link, { projectId }) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: projectQueryKeys.links(projectId),
        }),
        queryClient.invalidateQueries({ queryKey: repositoryQueryKeys.list() }),
      ]),
  });
}

export type UpdateProjectRepositoryLinkInput = {
  projectId: string;
  repositoryId: string;
  alias?: string;
  /** True makes this link primary; false clears this link's flag. */
  isPrimary?: boolean;
  isolation?: IsolationPolicy;
};

export async function updateProjectRepositoryLink(
  input: UpdateProjectRepositoryLinkInput,
): Promise<ProjectRepositoryLinkResponse> {
  const { projectId, repositoryId, ...patch } = input;

  return updateProjectRepositoryLinkEndpoint(
    projectId,
    repositoryId,
    patch,
    undefined,
    authenticatedFetch(),
  );
}

export function useUpdateProjectRepositoryLink() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: updateProjectRepositoryLink,
    onSuccess: (_link, { projectId }) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: projectQueryKeys.links(projectId),
        }),
        queryClient.invalidateQueries({ queryKey: repositoryQueryKeys.list() }),
      ]),
  });
}

/** Unlinks one repository; the repository, its checkouts, and their rows stay. */
export async function unlinkProjectRepository(
  projectId: string,
  repositoryId: string,
): Promise<void> {
  await unlinkProjectRepositoryEndpoint(
    projectId,
    repositoryId,
    undefined,
    authenticatedFetch(),
  );
}

export function useUnlinkProjectRepository() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      projectId,
      repositoryId,
    }: {
      projectId: string;
      repositoryId: string;
    }) => unlinkProjectRepository(projectId, repositoryId),
    onSuccess: (_result, { projectId }) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: projectQueryKeys.links(projectId),
        }),
        queryClient.invalidateQueries({ queryKey: repositoryQueryKeys.list() }),
      ]),
  });
}
