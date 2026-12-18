package com.asi.asi_backend.dronesync;

import java.util.List;
import java.util.UUID;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

public record AircraftAckRequest(@Size(max = 100) List<@NotNull UUID> loadedMissionIds,
	@Size(max = 500) List<@NotNull UUID> acknowledgedCommandIds,
	@Size(max = 100) List<@NotNull UUID> completedMissionIds,
	@Size(max = 100) List<@NotNull UUID> abortedMissionIds,
	@Size(max = 500) List<@jakarta.validation.Valid RejectedCommand> rejectedCommands,
	@Size(max = 100) List<@jakarta.validation.Valid MissionLoadFailure> failedMissions) {
	public record RejectedCommand(@NotNull UUID commandId, @jakarta.validation.constraints.NotBlank @Size(max = 64) String reasonCode) { }
	public record MissionLoadFailure(@NotNull UUID missionId, @jakarta.validation.constraints.NotBlank @Size(max = 120) String reasonCode) { }
}
