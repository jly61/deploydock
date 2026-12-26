CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  conflict_key text NOT NULL,
  input jsonb NOT NULL,
  state text NOT NULL DEFAULT 'Queued' CHECK (state IN ('Queued','Running','ReconciliationRequired','Succeeded','Failed','Cancelled')),
  version integer NOT NULL DEFAULT 0,
  epoch integer NOT NULL DEFAULT 0,
  owner text,
  lease_until timestamptz,
  heartbeat_at timestamptz,
  progress integer NOT NULL DEFAULT 0,
  intent boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX jobs_one_active ON jobs(conflict_key)
  WHERE state IN ('Queued','Running','ReconciliationRequired');
CREATE TABLE outbox (
  job_id uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE RESTRICT,
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  sent_at timestamptz
);
CREATE FUNCTION immutable_job_input() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.input IS DISTINCT FROM OLD.input OR NEW.conflict_key IS DISTINCT FROM OLD.conflict_key THEN
    RAISE EXCEPTION 'IMMUTABLE_INPUT';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER jobs_input_immutable BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION immutable_job_input();
CREATE TABLE deliveries (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs(id),
  message_id uuid NOT NULL,
  process_id integer NOT NULL,
  claimed boolean NOT NULL,
  observed_state text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
