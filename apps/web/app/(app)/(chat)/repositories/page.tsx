"use client";

import { useState } from "react";
import Link from "next/link";
import { PlusIcon } from "lucide-react";
import { Alert, AlertTitle } from "@workspace/ui/components/alert";
import { Badge } from "@workspace/ui/components/badge";
import { Button } from "@workspace/ui/components/button";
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
            href={`/projects/${project.projectId}`}
            prefetch={false}
          >
            <Badge variant="secondary">{project.name}</Badge>
          </Link>
        ))
      )}
    </div>
  );
}

function CatalogRepository({ repository, checkouts }: RepositoryRowProps) {
  const rows = checkouts?.filter((row) => row.repositoryId === repository.id);

  return (
    <li className="flex flex-col gap-3 py-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-medium">{repository.displayName}</h2>
        <p className="truncate text-sm text-muted-foreground">
          {repository.canonicalRemote ?? "No remote"}
        </p>
        <ProjectAssociations projects={repository.projects} />
      </div>
      {rows === undefined ? (
        <p>Checkout information unavailable.</p>
      ) : rows.length === 0 ? (
        <p>No registered checkouts.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {rows
            .filter((row) => row.kind === "main")
            .map((main) => (
              <CheckoutTree key={main.id} main={main} checkouts={rows} />
            ))}
        </ul>
      )}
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
        <ul className="divide-y">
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
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <div>
          <Button
            variant="outline"
            size="sm"
            disabled={registering}
            onClick={() => setRegistering(true)}
          >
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
    </>
  );
}
