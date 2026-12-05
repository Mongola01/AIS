-- GET /api/v1/aircraft reads the latest telemetry per aircraft, including records sent without a mission
-- (mission_id IS NULL). This index serves that lookup without scanning the aircraft's whole history.
CREATE INDEX IF NOT EXISTS telemetry_aircraft_time_idx ON telemetry_records(aircraft_id, recorded_at DESC, sequence_id DESC);
