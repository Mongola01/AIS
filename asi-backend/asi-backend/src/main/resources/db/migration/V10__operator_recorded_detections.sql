CREATE TABLE operator_rf_detections (
    id VARCHAR(64) PRIMARY KEY,
    mission_id UUID NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    frequency_mhz DOUBLE PRECISION NOT NULL CHECK (frequency_mhz BETWEEN 100 AND 6000),
    signal_dbm DOUBLE PRECISION NOT NULL CHECK (signal_dbm BETWEEN -160 AND 30),
    latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL,
    confidence DOUBLE PRECISION NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    classification VARCHAR(120) NOT NULL,
    review_status VARCHAR(16) NOT NULL DEFAULT 'new' CHECK (review_status IN ('new', 'reviewed')),
    recorded_by UUID NOT NULL REFERENCES operators(id),
    reviewed_by UUID REFERENCES operators(id),
    reviewed_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX operator_rf_mission_time_idx ON operator_rf_detections(mission_id, recorded_at);

CREATE TABLE operator_camera_detections (
    id VARCHAR(64) PRIMARY KEY,
    mission_id UUID NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    label VARCHAR(32) NOT NULL CHECK (label IN ('Human', 'Antenna', 'Obstacle', 'Structure', 'Radio equipment')),
    confidence DOUBLE PRECISION NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL,
    recorded_by UUID NOT NULL REFERENCES operators(id),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX operator_camera_mission_time_idx ON operator_camera_detections(mission_id, recorded_at);
