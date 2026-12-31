BEGIN;

-- Account deletion must be completed through the durable worker lifecycle,
-- after private source and export files have been purged. The API credential
-- must not be able to cascade-delete the application account directly.
REVOKE DELETE ON orbit.users FROM orbit_api;

COMMIT;
