-- Manual security boundary: Drizzle cannot emit the cross-owner conflict query.
-- Keep this function boolean-only, with pinned search_path and no PUBLIC grant.
-- Provisioning assigns app_rls ownership; ordinary tenant writes retain FORCE RLS.
CREATE FUNCTION public.llame_execution_path_conflict(target_kind text, target_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  caller_id text := nullif(current_setting('app.current_user_id', true), '');
  target record;
BEGIN
  -- Before privileged ownership is provisioned, absence cannot prove safety.
  IF current_user <> 'app_rls' OR caller_id IS NULL THEN
    RETURN true;
  END IF;

  IF target_kind = 'removal' THEN
    SELECT machine_instance_id, canonical_path, daemon_epoch, state
      INTO target FROM public.checkout_removal_operations
      WHERE id = target_id AND owner_user_id = caller_id;
  ELSIF target_kind = 'use' THEN
    SELECT machine_instance_id, canonical_path, daemon_epoch, state
      INTO target FROM public.execution_path_uses
      WHERE id = target_id AND owner_user_id = caller_id;
  ELSE
    RETURN true;
  END IF;

  IF NOT FOUND THEN
    RETURN true;
  END IF;
  IF (target_kind = 'removal' AND target.state NOT IN ('pending', 'sealed'))
    OR (target_kind = 'use' AND target.state NOT IN ('pending', 'admitted')) THEN
    RETURN true;
  END IF;

  -- Preparation can precede a daemon acknowledgement. Sealing must set the
  -- current epoch/evidence and call again. This durable check never replaces
  -- the daemon guard's fresh physical-alias and mount-topology validation.
  RETURN EXISTS (
    SELECT 1 FROM public.checkout_removal_operations AS operation
    WHERE operation.machine_instance_id = target.machine_instance_id
      AND operation.state NOT IN ('succeeded', 'failed')
      AND (target_kind <> 'removal' OR operation.id <> target_id)
      AND (
        operation.canonical_path = target.canonical_path
        OR starts_with(operation.canonical_path, rtrim(target.canonical_path, '/') || '/')
        OR starts_with(target.canonical_path, rtrim(operation.canonical_path, '/') || '/')
        OR (target.daemon_epoch IS NOT NULL AND (
          operation.daemon_epoch IS DISTINCT FROM target.daemon_epoch
          OR operation.evidence_id IS NULL
        ))
      )
  ) OR (target_kind = 'removal' AND EXISTS (
    SELECT 1 FROM public.execution_path_uses AS path_use
    WHERE path_use.machine_instance_id = target.machine_instance_id
      AND path_use.state <> 'settled'
      AND (
        path_use.canonical_path = target.canonical_path
        OR starts_with(path_use.canonical_path, rtrim(target.canonical_path, '/') || '/')
        OR starts_with(target.canonical_path, rtrim(path_use.canonical_path, '/') || '/')
        OR (target.daemon_epoch IS NOT NULL AND (
          path_use.daemon_epoch IS DISTINCT FROM target.daemon_epoch
          OR path_use.evidence_id IS NULL
        ))
      )
  ));
END;
$$;--> statement-breakpoint
GRANT SELECT ON public.execution_path_uses, public.checkout_removal_operations TO app_rls;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.llame_execution_path_conflict(text, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.llame_execution_path_conflict(text, uuid) TO app;
