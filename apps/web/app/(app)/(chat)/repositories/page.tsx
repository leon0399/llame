"use client";

import { useState } from "react";
import Link from "next/link";
import { GitForkIcon, PlusIcon } from "lucide-react";
import { Alert, AlertTitle } from "@workspace/ui/components/alert";
import { Badge } from "@workspace/ui/components/badge";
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
import { CheckoutTree } from "@/components/repositories/checkout-tree";
import { DraftCheckoutRow } from "@/components/repositories/register-checkout-row";
import { useCheckoutsQuery } from "@/lib/services/checkouts/queries";
import { useRepositoriesQuery } from "@/lib/services/repositories/queries";
import { PageHeader } from "../components/page-header";

type RepositoryRowProps = {
  repository: RepositoryListResponse;
  checkouts: ReadonlyArray<CheckoutResponse> | undefined;
};

function ProjectAssociations({
  projects,
}: {
  projects: RepositoryListResponse["projects"];
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {projects.length === 0 ? (
        <Badge variant="outline">No Project</Badge>
      ) : (
        projects.map((project) => (
          <Link
            key={project.projectId}
            className="min-w-0 max-w-full"
            title={project.name}
            href={`/projects/${project.projectId}`}
            prefetch={false}
          >
            <Badge variant="secondary" className="max-w-full">
              <span className="truncate">{project.name}</span>
            </Badge>
          </Link>
        ))
      )}
    </div>
  );
}

function RepositoryHeading({
  repository,
}: Pick<RepositoryRowProps, "repository">) {
  return (
    <CardHeader>
      <CardTitle className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <GitForkIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <h2 className="truncate" title={repository.displayName}>
            {repository.displayName}
          </h2>
        </div>
      </CardTitle>
      <CardDescription className="min-w-0">
        <span className="block truncate">
          {repository.canonicalRemote ?? "No remote"}
        </span>
      </CardDescription>
      <CardAction className="col-start-1 row-span-1 row-start-3 max-w-48 justify-self-start @lg/card-header:col-start-2 @lg/card-header:row-span-2 @lg/card-header:row-start-1 @lg/card-header:justify-self-end">
        <ProjectAssociations projects={repository.projects} />
      </CardAction>
    </CardHeader>
  );
}

function RepositoryCheckouts({
  rows,
}: {
  rows: ReadonlyArray<CheckoutResponse> | undefined;
}) {
  if (rows === undefined)
    return (
      <p className="py-4 text-sm text-muted-foreground">
        Checkout information unavailable.
      </p>
    );

  if (rows.length === 0)
    return (
      <p className="py-4 text-sm text-muted-foreground">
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

function CatalogRepository({ repository, checkouts }: RepositoryRowProps) {
  const rows = checkouts?.filter((row) => row.repositoryId === repository.id);

  return (
    <li className="min-w-0">
      <Card>
        <RepositoryHeading repository={repository} />
        <CardContent>
          <RepositoryCheckouts rows={rows} />
        </CardContent>
      </Card>
    </li>
  );
}

function CatalogFailure({ retry }: { retry: () => void }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>Could not load repositories.</AlertTitle>
      <Button variant="outline" size="sm" onClick={retry}>
        Try again
      </Button>
    </Alert>
  );
}

function RepositoryCatalog() {
  const repositories = useRepositoriesQuery();
  const checkouts = useCheckoutsQuery();

  if (repositories.isPending) return <Skeleton className="h-24" />;

  if (repositories.isError)
    return <CatalogFailure retry={() => void repositories.refetch()} />;

  return (
    <>
      {checkouts.isError ? (
        <Alert>
          <AlertTitle>
            Could not refresh checkouts. Stored rows remain visible.
          </AlertTitle>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void checkouts.refetch()}
          >
            Try again
          </Button>
        </Alert>
      ) : null}
      {repositories.data.length === 0 ? (
        <p>No repositories yet. Register a checkout to add one.</p>
      ) : (
        <ul className="flex flex-col gap-5">
          {repositories.data.map((repository) => (
            <CatalogRepository
              key={repository.id}
              repository={repository}
              checkouts={checkouts.data}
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
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex flex-col gap-1">
              <h1 className="text-2xl font-medium">Repository catalog</h1>
              <p className="text-sm text-muted-foreground">
                Checkouts and worktrees across your Machines.
              </p>
            </div>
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
