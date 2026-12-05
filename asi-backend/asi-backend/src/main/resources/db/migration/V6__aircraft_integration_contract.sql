ALTER TABLE telemetry_records ALTER COLUMN battery_pct DROP NOT NULL;
ALTER TABLE telemetry_records ALTER COLUMN voltage_v DROP NOT NULL;
ALTER TABLE telemetry_records ALTER COLUMN compute_temp_c DROP NOT NULL;
ALTER TABLE telemetry_records ALTER COLUMN heading_deg DROP NOT NULL;
ALTER TABLE telemetry_records ALTER COLUMN speed_mps DROP NOT NULL;
ALTER TABLE telemetry_records ADD COLUMN altitude_reference VARCHAR(16) NOT NULL DEFAULT 'unknown'
    CHECK (altitude_reference IN ('AGL','HOME_RELATIVE','AMSL','unknown'));

CREATE TABLE aircraft_status (
    aircraft_id VARCHAR(64) PRIMARY KEY,
    link_state VARCHAR(16) NOT NULL CHECK (link_state IN ('connected','disconnected','unknown')),
    heartbeat_at TIMESTAMP WITH TIME ZONE NOT NULL,
    armed BOOLEAN,
    flight_mode VARCHAR(64),
    gps_fix VARCHAR(32),
    battery_healthy BOOLEAN,
    failsafe_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE device_request_nonces (
    aircraft_id VARCHAR(64) NOT NULL,
    nonce VARCHAR(128) NOT NULL,
    received_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (aircraft_id, nonce)
);
CREATE INDEX device_request_nonces_received_idx ON device_request_nonces(received_at);

ALTER TABLE commands ADD COLUMN rejection_reason VARCHAR(64);

CREATE TABLE device_rate_limits (
    aircraft_id VARCHAR(64) NOT NULL,
    operation VARCHAR(16) NOT NULL,
    window_start TIMESTAMP WITH TIME ZONE NOT NULL,
    request_count INTEGER NOT NULL,
    PRIMARY KEY (aircraft_id, operation)
);
CREATE TABLE api_rate_limits (
    bucket_key VARCHAR(128) NOT NULL,
    operation VARCHAR(32) NOT NULL,
    window_start TIMESTAMP WITH TIME ZONE NOT NULL,
    request_count INTEGER NOT NULL,
    PRIMARY KEY (bucket_key, operation)
);
CREATE TABLE device_auth_events (
    id UUID PRIMARY KEY,
    aircraft_id VARCHAR(64),
    outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('success','failure')),
    occurred_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX device_auth_events_time_idx ON device_auth_events(occurred_at DESC);

CREATE TABLE stream_tickets (
    token_hash CHAR(64) PRIMARY KEY,
    mission_id UUID NOT NULL REFERENCES missions(id),
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL
);
CREATE TABLE stream_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    mission_id UUID NOT NULL REFERENCES missions(id),
    event_json TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX stream_events_created_idx ON stream_events(created_at);

ALTER TABLE missions DROP CONSTRAINT IF EXISTS missions_status_check;
ALTER TABLE missions ADD CONSTRAINT missions_status_check
    CHECK (status IN ('draft','validating','ready','submitted','completed','aborted','cancelled'));

ALTER TABLE telemetry_records ADD COLUMN mission_scope UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';
UPDATE telemetry_records SET mission_scope=mission_id WHERE mission_id IS NOT NULL;
CREATE UNIQUE INDEX telemetry_aircraft_mission_sequence_idx ON telemetry_records(aircraft_id, mission_scope, sequence_id);
