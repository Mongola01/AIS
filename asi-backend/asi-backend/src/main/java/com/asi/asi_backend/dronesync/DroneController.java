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
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import com.asi.asi_backend.realtime.TelemetrySocketHandler;

@RestController
@RequestMapping("/api/v1/drone")
@Tag(name = "Aircraft", description = "Aircraft acknowledgements and state updates")
public class DroneController {
	private final JdbcTemplate jdbc;
	private final DeviceRegistry registry;
	private final TelemetrySocketHandler socketHandler;
	public DroneController(JdbcTemplate jdbc, DeviceRegistry registry, TelemetrySocketHandler socketHandler) { this.jdbc = jdbc; this.registry = registry; this.socketHandler = socketHandler; }

	@PostMapping("/status")
	@Operation(summary = "Report current aircraft health and connection state")
	@SecurityRequirement(name = "AircraftId")
	@SecurityRequirement(name = "AircraftTimestamp")
	@SecurityRequirement(name = "AircraftSignature")
	public Map<String, Object> reportStatus(@Valid @RequestBody AircraftStatusRequest request, Authentication authentication) {
		String id = authentication.getName();
		if (!List.of("connected", "disconnected", "unknown").contains(request.linkState())) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
		String flags = new com.fasterxml.jackson.databind.ObjectMapper().valueToTree(request.failsafeFlags() == null ? List.of() : request.failsafeFlags()).toString();
		jdbc.update("INSERT INTO aircraft_status (aircraft_id,link_state,heartbeat_at,armed,flight_mode,gps_fix,battery_healthy,failsafe_flags,updated_at) VALUES (?,?,CURRENT_TIMESTAMP,?,?,?,?,?::jsonb,CURRENT_TIMESTAMP) ON CONFLICT (aircraft_id) DO UPDATE SET link_state=EXCLUDED.link_state,heartbeat_at=CURRENT_TIMESTAMP,armed=EXCLUDED.armed,flight_mode=EXCLUDED.flight_mode,gps_fix=EXCLUDED.gps_fix,battery_healthy=EXCLUDED.battery_healthy,failsafe_flags=EXCLUDED.failsafe_flags,updated_at=CURRENT_TIMESTAMP",
			id, request.linkState(), request.armed(), request.flightMode(), request.gpsFix(), request.batteryHealthy(), flags);
		Map<String, Object> event = new java.util.LinkedHashMap<>();
		event.put("type", "aircraftStatus"); event.put("aircraftId", id); event.put("linkState", request.linkState());
		event.put("heartbeatAt", java.time.Instant.now().toString()); event.put("armed", request.armed()); event.put("flightMode", request.flightMode());
		event.put("gpsFix", request.gpsFix()); event.put("batteryHealthy", request.batteryHealthy()); event.put("failsafeFlags", request.failsafeFlags() == null ? List.of() : request.failsafeFlags());
		List<UUID> missionIds = jdbc.queryForList("SELECT mission_id FROM mission_assignments WHERE aircraft_id=?", UUID.class, id);
		for (UUID missionId : missionIds) socketHandler.publish(missionId, event);
		return Map.of("accepted", true);
	}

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
			// The aircraft confirmed it executed the abort: the mission ends whether or not it had reported it loaded.
			if (command.getFirst().get("type").equals("abort")) setMissionStatus((UUID) command.getFirst().get("missionId"), aircraftId, "aborted", "Emergency abort command acknowledged", false);
		}
		for (AircraftAckRequest.RejectedCommand rejected : request.rejectedCommands() == null ? List.<AircraftAckRequest.RejectedCommand>of() : request.rejectedCommands()) {
			jdbc.update("UPDATE commands SET command_status='rejected',rejection_reason=?,acknowledged_at=CURRENT_TIMESTAMP WHERE id=? AND aircraft_id=? AND command_status='delivered'", rejected.reasonCode(), rejected.commandId(), aircraftId);
		}
		for (AircraftAckRequest.MissionLoadFailure failure : request.failedMissions() == null ? List.<AircraftAckRequest.MissionLoadFailure>of() : request.failedMissions()) {
			// Idempotent: a repeated report of the same failure (an aircraft retrying after a lost response) adds no event.
			String text = "Mission load failed: " + failure.reasonCode();
			jdbc.update("INSERT INTO mission_events (id,mission_id,occurred_at,level,event_text,source) SELECT ?,?,CURRENT_TIMESTAMP,'crit',?,'aircraft' WHERE EXISTS (SELECT 1 FROM mission_assignments WHERE mission_id=? AND aircraft_id=?) AND NOT EXISTS (SELECT 1 FROM mission_events WHERE mission_id=? AND event_text=? AND source='aircraft')",
				UUID.randomUUID(), failure.missionId(), text, failure.missionId(), aircraftId, failure.missionId(), text);
		}
		for (UUID missionId : completed) setMissionStatus(missionId, aircraftId, "completed", "Mission completed by aircraft", true);
		for (UUID missionId : aborted) setMissionStatus(missionId, aircraftId, "aborted", "Mission aborted by aircraft", true);
		return Map.of("accepted", true);
	}

	private void setMissionStatus(UUID missionId, String aircraftId, String status, String event, boolean requireLoaded) {
		String loaded = requireLoaded ? " AND loaded_at IS NOT NULL" : "";
		int changed = jdbc.update("UPDATE missions SET status=?,completed_at=CASE WHEN ?='completed' THEN CURRENT_TIMESTAMP ELSE completed_at END,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND status='submitted' AND EXISTS (SELECT 1 FROM mission_assignments WHERE mission_id=? AND aircraft_id=?" + loaded + ")",
			status, status, missionId, missionId, aircraftId);
		if (changed == 1) jdbc.update("INSERT INTO mission_events (id,mission_id,occurred_at,level,event_text,source) VALUES (?,?,CURRENT_TIMESTAMP,?,?, 'aircraft')",
			UUID.randomUUID(), missionId, status.equals("completed") ? "ok" : "warn", event);
		if (changed == 1) jdbc.update("UPDATE commands SET command_status='expired' WHERE mission_id=? AND command_status='queued'", missionId);
	}
}
