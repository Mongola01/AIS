package com.asi.asi_backend.dronesync;

import java.util.List;
import java.util.Map;
import java.util.UUID;
import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.core.Authentication;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;

@RestController
@RequestMapping("/api/v1/drone")
@Tag(name = "Aircraft", description = "Aircraft acknowledgements and state updates")
public class DroneController {
	private final JdbcTemplate jdbc;
	private final DeviceRegistry registry;
	public DroneController(JdbcTemplate jdbc, DeviceRegistry registry) { this.jdbc = jdbc; this.registry = registry; }

	@PostMapping("/ack")
	@Operation(summary = "Acknowledge mission and command state", description = "Requires signed device authentication headers.")
	@SecurityRequirement(name = "AircraftId")
	@SecurityRequirement(name = "AircraftTimestamp")
	@SecurityRequirement(name = "AircraftSignature")
	@Transactional
	public Map<String, Object> acknowledge(@Valid @RequestBody AircraftAckRequest request,
		Authentication authentication) {
		String aircraftId = authentication.getName();
		if (aircraftId == null || !registry.activeKeys().containsKey(aircraftId)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
		List<UUID> loaded = request.loadedMissionIds() == null ? List.of() : request.loadedMissionIds();
		List<UUID> commandIds = request.acknowledgedCommandIds() == null ? List.of() : request.acknowledgedCommandIds();
		List<UUID> completed = request.completedMissionIds() == null ? List.of() : request.completedMissionIds();
		List<UUID> aborted = request.abortedMissionIds() == null ? List.of() : request.abortedMissionIds();
		for (UUID missionId : loaded) {
			int count = jdbc.update("UPDATE mission_assignments SET loaded_at=CURRENT_TIMESTAMP WHERE mission_id=? AND aircraft_id=? AND loaded_at IS NULL", missionId, aircraftId);
			if (count == 1) jdbc.update("INSERT INTO mission_events (id,mission_id,occurred_at,level,event_text,source) VALUES (?,?,CURRENT_TIMESTAMP,'ok','Mission loaded by aircraft','aircraft')", UUID.randomUUID(), missionId);
		}
		for (UUID commandId : commandIds) {
			List<Map<String, Object>> command = jdbc.query("SELECT mission_id,command_type FROM commands WHERE id=? AND aircraft_id=? AND command_status='delivered'",
				(rs, row) -> Map.of("missionId", rs.getObject("mission_id", UUID.class), "type", rs.getString("command_type")), commandId, aircraftId);
			if (command.isEmpty()) continue;
			jdbc.update("UPDATE commands SET command_status='acknowledged', acknowledged_at=CURRENT_TIMESTAMP WHERE id=? AND aircraft_id=? AND command_status='delivered'", commandId, aircraftId);
			if (command.getFirst().get("type").equals("abort")) setMissionStatus((UUID) command.getFirst().get("missionId"), aircraftId, "aborted", "Emergency abort command acknowledged");
		}
		for (UUID missionId : completed) setMissionStatus(missionId, aircraftId, "completed", "Mission completed by aircraft");
		for (UUID missionId : aborted) setMissionStatus(missionId, aircraftId, "aborted", "Mission aborted by aircraft");
		return Map.of("accepted", true);
	}

	private void setMissionStatus(UUID missionId, String aircraftId, String status, String event) {
		int changed = jdbc.update("UPDATE missions SET status=?,completed_at=CASE WHEN ?='completed' THEN CURRENT_TIMESTAMP ELSE completed_at END,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND status='submitted' AND EXISTS (SELECT 1 FROM mission_assignments WHERE mission_id=? AND aircraft_id=? AND loaded_at IS NOT NULL)",
			status, status, missionId, missionId, aircraftId);
		if (changed == 1) jdbc.update("INSERT INTO mission_events (id,mission_id,occurred_at,level,event_text,source) VALUES (?,?,CURRENT_TIMESTAMP,?,?, 'aircraft')",
			UUID.randomUUID(), missionId, status.equals("completed") ? "ok" : "warn", event);
		if (changed == 1) jdbc.update("UPDATE commands SET command_status='expired' WHERE mission_id=? AND command_status='queued'", missionId);
	}
}
