-- Manual operator boundary: Drizzle cannot emit the exact-ID recovery lookup.
-- Return only the owner ID, require a trusted operator marker without tenant
-- identity, and fail closed until app_rls ownership is provisioned. Regeneration
-- must preserve these guards, the pinned search_path, and the PUBLIC revoke.
CREATE FUNCTION public.llame_execution_path_owner(record_kind text, record_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  owner_id text;
BEGIN
  IF current_user <> 'app_rls'
    OR current_setting('app.repositories_operator', true) IS DISTINCT FROM 'true'
    OR nullif(current_setting('app.current_user_id', true), '') IS NOT NULL THEN
    RETURN NULL;
  END IF;

  IF record_kind = 'use' THEN
    SELECT owner_user_id INTO owner_id
      FROM public.execution_path_uses WHERE id = record_id;
  ELSIF record_kind = 'removal' THEN
    SELECT owner_user_id INTO owner_id
      FROM public.checkout_removal_operations WHERE id = record_id;
  ELSE
    RETURN NULL;
  END IF;
  RETURN owner_id;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.llame_execution_path_owner(text, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.llame_execution_path_owner(text, uuid) TO app;
