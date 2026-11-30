CREATE TABLE auth_totp_replays (
    username VARCHAR(40) NOT NULL,
    time_step BIGINT NOT NULL,
    used_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (username, time_step)
);
CREATE INDEX auth_totp_replays_used_at_idx ON auth_totp_replays(used_at);
