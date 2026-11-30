package com.asi.asi_backend.dronesync;

import java.util.List;
import java.util.UUID;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

public record AircraftAckRequest(@Size(max = 100) List<@NotNull UUID> loadedMissionIds,
	@Size(max = 500) List<@NotNull UUID> acknowledgedCommandIds,
	@Size(max = 100) List<@NotNull UUID> completedMissionIds,
	@Size(max = 100) List<@NotNull UUID> abortedMissionIds) { }
