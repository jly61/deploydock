-- Isolated PoC only: same active-key/CAS/epoch invariant tested in M0-03.
CREATE TABLE jobs (
 id uuid PRIMARY KEY, conflict_key text NOT NULL, input jsonb NOT NULL,
 kind text NOT NULL CHECK(kind IN ('DEPLOY','ROLLBACK')),
 state text NOT NULL DEFAULT 'Queued' CHECK(state IN ('Queued','Running','ReconciliationRequired','Succeeded','Cancelled')),
 version integer NOT NULL DEFAULT 0, epoch integer NOT NULL DEFAULT 0,
 owner text, lease_until timestamptz, intent jsonb,
 execution_epoch integer NOT NULL DEFAULT 0,
 dispatch_count integer NOT NULL DEFAULT 0 CHECK(dispatch_count BETWEEN 0 AND 2)
);
CREATE UNIQUE INDEX jobs_active ON jobs(conflict_key) WHERE state IN ('Queued','Running','ReconciliationRequired');
CREATE FUNCTION immutable_input() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.input IS DISTINCT FROM OLD.input OR NEW.id IS DISTINCT FROM OLD.id OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.conflict_key IS DISTINCT FROM OLD.conflict_key THEN RAISE EXCEPTION 'IMMUTABLE_INPUT'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER immutable_input BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION immutable_input();
CREATE TABLE releases(job_id uuid PRIMARY KEY REFERENCES jobs(id), manifest jsonb NOT NULL, evidence jsonb NOT NULL);
CREATE TABLE audit(job_id uuid PRIMARY KEY REFERENCES jobs(id), outcome text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp());
