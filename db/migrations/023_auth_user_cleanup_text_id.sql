BEGIN;

-- Better Auth stores generated UUID identifiers in its text ID column. Cast
-- the ledger UUID to text before comparing so restore can revoke identities
-- using the same opaque UUID string without granting direct authn table access.
GRANT CREATE ON SCHEMA orbit TO orbit_auth;
SET ROLE orbit_auth;
CREATE OR REPLACE FUNCTION orbit.delete_auth_user_for_ledger(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, authn
AS $function$
DECLARE
  deleted_count integer;
BEGIN
  DELETE FROM authn."user" WHERE id = p_user_id::text;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count > 0;
END
$function$;
RESET ROLE;
REVOKE CREATE ON SCHEMA orbit FROM orbit_auth;
REVOKE ALL ON FUNCTION orbit.delete_auth_user_for_ledger(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orbit.delete_auth_user_for_ledger(uuid) TO orbit_worker;

COMMIT;
