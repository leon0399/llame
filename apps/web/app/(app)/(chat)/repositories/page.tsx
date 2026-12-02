"use client";

import { useState } from "react";
import Link from "next/link";
import { FolderIcon, PlusIcon } from "lucide-react";
import { Alert, AlertTitle } from "@workspace/ui/components/alert";
import { Button } from "@workspace/ui/components/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@workspace/ui/components/card";
import { Skeleton } from "@workspace/ui/components/skeleton";
import type {
  CheckoutResponse,
  RepositoryListResponse,
} from "@/lib/api/generated/models";
import { ForgeMark } from "@/components/forge-mark";
import { forgePage } from "@/lib/services/repositories/forge";
import {
  CheckoutTree,
  InventoryRefresh,
} from "@/components/repositories/checkout-tree";
import { DraftCheckoutRow } from "@/components/repositories/register-checkout-row";
import { useCheckoutsQuery } from "@/lib/services/checkouts/queries";
import { useRepositoriesQuery } from "@/lib/services/repositories/queries";
import { PageHeader } from "../components/page-header";

type RepositoryRowProps = {
  repository: RepositoryListResponse;
  checkouts: ReadonlyArray<CheckoutResponse> | undefined;
};

/** The Projects that link the repository, as links, or a plain note that
 *  none does. A repository outside every Project is still listed here. */
function ProjectAssociations({
  projects,
}: {
  projects: RepositoryListResponse["projects"];
}) {
  if (projects.length === 0) return <span>No Project</span>;

  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="sr-only">Projects:</span>
      {projects.map((project, index) => (
        <span key={project.projectId} className="flex min-w-0 items-center">
          <Link
            className="truncate underline-offset-2 hover:text-foreground hover:underline"
            title={project.name}
            href={`/projects/${project.projectId}`}
            prefetch={false}
          >
            {project.name}
          </Link>
          {index === projects.length - 1 ? null : <span>,</span>}
        </span>
      ))}
    </span>
  );
}

/** Name, then one muted line: remote and Projects. */
function RepositoryHeading({
  repository,
  mainIds,
}: Pick<RepositoryRowProps, "repository"> & {
  mainIds: ReadonlyArray<string>;
}) {
  return (
    <CardHeader>
      <CardTitle className="min-w-0">
        <h2 className="flex min-w-0 items-center gap-2">
          <span className="flex size-4 shrink-0 text-muted-foreground *:size-4">
            <ForgeMark forge={forgePage(repository.canonicalRemote)?.name} />
          </span>
          <span className="truncate" title={repository.displayName}>
            {repository.displayName}
          </span>
        </h2>
      </CardTitle>
      <CardDescription className="min-w-0">
        <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <code className="min-w-0 truncate">
            {repository.canonicalRemote ?? "No remote"}
          </code>
          <ProjectAssociations projects={repository.projects} />
        </span>
      </CardDescription>
      <CardAction>
        <InventoryRefresh mainIds={mainIds} />
      </CardAction>
    </CardHeader>
  );
}

function RepositoryCheckouts({
  rows,
  pending,
}: {
  rows: ReadonlyArray<CheckoutResponse> | undefined;
  pending: boolean;
}) {
  if (rows === undefined && pending) return <Skeleton className="h-10" />;

  if (rows === undefined)
    return (
      <p className="py-1 text-sm text-muted-foreground">
        Checkout information unavailable.
      </p>
    );

  if (rows.length === 0)
    return (
      <p className="py-1 text-sm text-muted-foreground">
        No registered checkouts.
      </p>
    );

  return (
    <ul className="flex flex-col divide-y">
      {rows
        .filter((row) => row.kind === "main")
        .map((main) => (
          <CheckoutTree key={main.id} main={main} checkouts={rows} />
        ))}
    </ul>
  );
}

function CatalogRepository({
  repository,
  checkouts,
  pending,
}: RepositoryRowProps & { pending: boolean }) {
  const rows = checkouts?.filter((row) => row.repositoryId === repository.id);

  return (
    <li className="min-w-0">
      <Card>
        <RepositoryHeading
          repository={repository}
          mainIds={
            rows?.flatMap((row) => (row.kind === "main" ? [row.id] : [])) ?? []
          }
        />
        <CardContent>
          <RepositoryCheckouts rows={rows} pending={pending} />
        </CardContent>
      </Card>
    </li>
  );
}

/** A failed read. With stored rows it is a refresh failure above them;
 *  without, it replaces the catalog. */
function CatalogFailure({
  title,
  retry,
  destructive = false,
}: {
  title: string;
  retry: () => void;
  destructive?: boolean;
}) {
  return (
    <Alert variant={destructive ? "destructive" : "default"}>
      <AlertTitle>{title}</AlertTitle>
      <Button variant="outline" size="sm" onClick={retry}>
        Try again
      </Button>
    </Alert>
  );
}

/** Failed reads above rows that are still shown, or that never loaded. */
function RefreshFailures({
  repositories,
  checkouts,
}: {
  repositories: ReturnType<typeof useRepositoriesQuery>;
  checkouts: ReturnType<typeof useCheckoutsQuery>;
}) {
  return (
    <>
      {repositories.isError ? (
        <CatalogFailure
          title="Could not refresh repositories. Stored rows remain visible."
          retry={() => void repositories.refetch()}
        />
      ) : null}
      {checkouts.isError ? (
        <CatalogFailure
          title={
            checkouts.data === undefined
              ? "Could not load checkouts."
              : "Could not refresh checkouts. Stored rows remain visible."
          }
          retry={() => void checkouts.refetch()}
        />
      ) : null}
    </>
  );
}

function RepositoryCatalog() {
  const repositories = useRepositoriesQuery();
  const checkouts = useCheckoutsQuery();

  if (repositories.isPending) return <Skeleton className="h-24" />;

  if (repositories.data === undefined)
    return (
      <CatalogFailure
        destructive
        title="Could not load repositories."
        retry={() => void repositories.refetch()}
      />
    );

  return (
    <>
      <RefreshFailures repositories={repositories} checkouts={checkouts} />
      {repositories.data.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          No repositories yet. Register a checkout to add one.
        </p>
      ) : (
        <ul className="flex flex-col gap-4">
          {repositories.data.map((repository) => (
            <CatalogRepository
              key={repository.id}
              repository={repository}
              checkouts={checkouts.data}
              pending={checkouts.isPending}
            />
          ))}
        </ul>
      )}
    </>
  );
}

/** All owned repositories, including repositories outside any Project. */
export default function RepositoriesPage() {
  const [registering, setRegistering] = useState(false);

  return (
    <>
      <PageHeader title="Repositories" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-6">
          {/* The header shows the title; the page still needs its heading. */}
          <h1 className="sr-only">Repositories</h1>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-muted-foreground">
              Every repository you registered, with its checkouts and worktrees
              on each Machine.
            </p>
            <Button disabled={registering} onClick={() => setRegistering(true)}>
              <PlusIcon data-icon="inline-start" />
              Register checkout
            </Button>
          </div>
          {registering ? (
            <ul>
              <DraftCheckoutRow onClose={() => setRegistering(false)} />
            </ul>
          ) : null}
          <RepositoryCatalog />
        </div>
      </div>
    </>
  );
}
