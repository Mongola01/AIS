CREATE TABLE operators (
    id UUID PRIMARY KEY,
    username VARCHAR(40) NOT NULL UNIQUE,
    password_hash VARCHAR(100) NOT NULL,
    role VARCHAR(32) NOT NULL CHECK (role IN ('mission_commander', 'spectrum_analyst')),
    mfa_secret_encrypted BYTEA NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE geofences (
    id VARCHAR(64) PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    fence_type VARCHAR(16) NOT NULL CHECK (fence_type IN ('authorized', 'restricted')),
    shape VARCHAR(16) NOT NULL CHECK (shape IN ('polygon', 'circle')),
    geometry_json TEXT NOT NULL,
    max_altitude_m DOUBLE PRECISION NOT NULL CHECK (max_altitude_m >= 0 AND max_altitude_m <= 10000),
    source_authority VARCHAR(120) NOT NULL,
    source_version VARCHAR(64) NOT NULL,
    authoritative BOOLEAN NOT NULL DEFAULT FALSE,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE missions (
    id UUID PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES operators(id),
    name VARCHAR(120) NOT NULL,
    status VARCHAR(16) NOT NULL CHECK (status IN ('draft', 'validating', 'ready', 'submitted', 'completed', 'aborted')),
    payload_json TEXT NOT NULL,
    validation_json TEXT NOT NULL,
    geofence_version VARCHAR(64),
    manifest_json TEXT,
    manifest_signature BYTEA,
    signature_key_id VARCHAR(120),
    version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    submitted_at TIMESTAMP WITH TIME ZONE,
    completed_at TIMESTAMP WITH TIME ZONE
);
CREATE INDEX missions_owner_updated_idx ON missions(owner_id, updated_at DESC, id);

CREATE TABLE telemetry_records (
    id UUID PRIMARY KEY,
    aircraft_id VARCHAR(64) NOT NULL,
    mission_id UUID REFERENCES missions(id),
    sequence_id BIGINT NOT NULL CHECK (sequence_id >= 0),
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL,
    latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    altitude_m DOUBLE PRECISION NOT NULL,
    heading_deg DOUBLE PRECISION NOT NULL CHECK (heading_deg >= 0 AND heading_deg < 360),
    speed_mps DOUBLE PRECISION NOT NULL CHECK (speed_mps >= 0),
    battery_pct DOUBLE PRECISION NOT NULL CHECK (battery_pct BETWEEN 0 AND 100),
    voltage_v DOUBLE PRECISION NOT NULL CHECK (voltage_v >= 0),
    compute_temp_c DOUBLE PRECISION NOT NULL,
    lte_dbm DOUBLE PRECISION,
    record_source VARCHAR(16) NOT NULL CHECK (record_source IN ('live', 'recovered', 'historical')),
    payload_sha256 BYTEA NOT NULL,
    received_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (aircraft_id, mission_id, sequence_id)
);
CREATE INDEX telemetry_mission_time_idx ON telemetry_records(mission_id, recorded_at, sequence_id);

CREATE TABLE rf_detections (
    id VARCHAR(64) NOT NULL,
    aircraft_id VARCHAR(64) NOT NULL,
    mission_id UUID REFERENCES missions(id),
    sequence_id BIGINT NOT NULL CHECK (sequence_id >= 0),
    frequency_mhz DOUBLE PRECISION NOT NULL CHECK (frequency_mhz BETWEEN 100 AND 6000),
    signal_dbm DOUBLE PRECISION NOT NULL CHECK (signal_dbm BETWEEN -160 AND 30),
    latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL,
    confidence DOUBLE PRECISION NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    classification VARCHAR(120) NOT NULL,
    review_status VARCHAR(16) NOT NULL CHECK (review_status IN ('new', 'reviewed')),
    payload_sha256 BYTEA NOT NULL,
    PRIMARY KEY (aircraft_id, id),
    UNIQUE (aircraft_id, mission_id, sequence_id)
);
CREATE INDEX rf_mission_time_idx ON rf_detections(mission_id, recorded_at);

CREATE TABLE camera_detections (
    id VARCHAR(64) NOT NULL,
    aircraft_id VARCHAR(64) NOT NULL,
    mission_id UUID REFERENCES missions(id),
    sequence_id BIGINT NOT NULL CHECK (sequence_id >= 0),
    label VARCHAR(32) NOT NULL CHECK (label IN ('Human', 'Antenna', 'Obstacle', 'Structure', 'Radio equipment')),
    confidence DOUBLE PRECISION NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL,
    payload_sha256 BYTEA NOT NULL,
    PRIMARY KEY (aircraft_id, id),
    UNIQUE (aircraft_id, mission_id, sequence_id)
);

CREATE TABLE mission_events (
    id UUID PRIMARY KEY,
    mission_id UUID REFERENCES missions(id),
    occurred_at TIMESTAMP WITH TIME ZONE NOT NULL,
    level VARCHAR(8) NOT NULL CHECK (level IN ('info', 'ok', 'warn', 'crit')),
    event_text VARCHAR(500) NOT NULL,
    source VARCHAR(16) NOT NULL CHECK (source IN ('operator', 'aircraft', 'system'))
);
CREATE INDEX mission_events_time_idx ON mission_events(mission_id, occurred_at, id);

CREATE TABLE commands (
    id UUID PRIMARY KEY,
    mission_id UUID NOT NULL REFERENCES missions(id),
    aircraft_id VARCHAR(64) NOT NULL,
    requested_by UUID NOT NULL REFERENCES operators(id),
    command_type VARCHAR(16) NOT NULL CHECK (command_type IN ('loiter', 'rtl', 'abort')),
    command_status VARCHAR(16) NOT NULL CHECK (command_status IN ('queued', 'delivered', 'acknowledged', 'rejected', 'expired')),
    priority SMALLINT NOT NULL CHECK (priority BETWEEN 0 AND 10),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    delivered_at TIMESTAMP WITH TIME ZONE,
    acknowledged_at TIMESTAMP WITH TIME ZONE,
    request_id UUID NOT NULL UNIQUE
);
CREATE INDEX commands_pending_priority_idx ON commands(aircraft_id, command_status, priority DESC, created_at);

CREATE TABLE audit_events (
    id UUID PRIMARY KEY,
    actor_id UUID REFERENCES operators(id),
    event_type VARCHAR(64) NOT NULL,
    subject_type VARCHAR(64) NOT NULL,
    subject_id VARCHAR(128),
    outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
    correlation_id VARCHAR(64) NOT NULL,
    details_json TEXT NOT NULL,
    occurred_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX audit_subject_time_idx ON audit_events(subject_type, subject_id, occurred_at DESC);
