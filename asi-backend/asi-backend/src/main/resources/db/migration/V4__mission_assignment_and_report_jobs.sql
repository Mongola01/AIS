CREATE TABLE mission_assignments (
    mission_id UUID PRIMARY KEY REFERENCES missions(id),
    aircraft_id VARCHAR(64) NOT NULL,
    assigned_by UUID NOT NULL REFERENCES operators(id),
    assigned_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    loaded_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX mission_assignments_pending_idx ON mission_assignments(aircraft_id, loaded_at, assigned_at);
