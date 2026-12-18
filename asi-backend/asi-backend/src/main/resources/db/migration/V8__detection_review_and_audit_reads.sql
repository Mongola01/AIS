-- Who reviewed an RF detection, and when. Classification and confidence stay as the aircraft reported them.
ALTER TABLE rf_detections ADD COLUMN reviewed_by UUID REFERENCES operators(id);
ALTER TABLE rf_detections ADD COLUMN reviewed_at TIMESTAMP WITH TIME ZONE;

-- The audit log is read newest-first by GET /api/v1/audit-events.
CREATE INDEX audit_time_idx ON audit_events(occurred_at DESC);
