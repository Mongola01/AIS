package com.asi.asi_backend.api;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.asi.asi_backend.dronesync.DeviceRegistry;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;

@RestController
@RequestMapping("/api/v1/aircraft")
@Tag(name = "Aircraft", description = "Configured aircraft and operator-owned mission telemetry")
@SecurityRequirement(name = "OperatorBearer")
public class AircraftController {
	private final JdbcTemplate jdbc;
	private final DeviceRegistry devices;

	public AircraftController(JdbcTemplate jdbc, DeviceRegistry devices) {
		this.jdbc = jdbc;
		this.devices = devices;
	}

	@GetMapping
	@Operation(summary = "List configured aircraft with latest telemetry from the operator's missions",
		description = "Latest telemetry is taken from the operator's own missions or from records the aircraft sent without a mission (missionId null); other operators' mission telemetry is never included.")
	public List<Map<String, Object>> list(@AuthenticationPrincipal Jwt jwt) {
		UUID operator = UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
		boolean viewAll = com.asi.asi_backend.mission.MissionAccess.canViewAll();
		List<Map<String, Object>> result = new ArrayList<>();
		List<String> ownedAircraft = jdbc.queryForList("SELECT DISTINCT a.aircraft_id FROM mission_assignments a JOIN missions m ON m.id=a.mission_id WHERE (m.owner_id=? OR ?) ORDER BY a.aircraft_id", String.class, operator, viewAll);
		for (String aircraftId : ownedAircraft) {
			if (!devices.activeKeys().containsKey(aircraftId)) continue;
			List<Map<String, Object>> missions = jdbc.query("""
				SELECT m.id AS mission_id,m.status,t.recorded_at,t.sequence_id,t.latitude,t.longitude,t.altitude_m,t.altitude_reference,
					t.heading_deg,t.speed_mps,t.battery_pct,t.voltage_v,t.compute_temp_c,t.lte_dbm,
				s.link_state,s.heartbeat_at,s.armed,s.flight_mode,s.gps_fix,s.battery_healthy,s.failsafe_flags
				FROM mission_assignments a
				JOIN missions m ON m.id=a.mission_id
				LEFT JOIN LATERAL (
					SELECT recorded_at,sequence_id,latitude,longitude,altitude_m,altitude_reference,heading_deg,speed_mps,battery_pct,voltage_v,compute_temp_c,lte_dbm
					FROM telemetry_records
					WHERE aircraft_id=a.aircraft_id AND (mission_id=m.id OR mission_id IS NULL)
					ORDER BY recorded_at DESC,sequence_id DESC LIMIT 1
				) t ON TRUE
				LEFT JOIN aircraft_status s ON s.aircraft_id=a.aircraft_id
				WHERE a.aircraft_id=? AND (m.owner_id=? OR ?)
				ORDER BY t.recorded_at DESC NULLS LAST,a.assigned_at DESC
				LIMIT 1
				""", (rs, row) -> {
					Map<String, Object> aircraft = new LinkedHashMap<>();
					aircraft.put("id", aircraftId);
					aircraft.put("missionId", rs.getObject("mission_id", UUID.class));
					aircraft.put("missionStatus", rs.getString("status"));
					java.sql.Timestamp seen = rs.getTimestamp("recorded_at");
					aircraft.put("lastTelemetryAt", seen == null ? null : seen.toInstant().toString());
					java.sql.Timestamp heartbeat = rs.getTimestamp("heartbeat_at");
					String linkState = rs.getString("link_state");
					aircraft.put("connectionState", heartbeat == null ? "unknown" : heartbeat.toInstant().isBefore(java.time.Instant.now().minusSeconds(30)) ? "stale" : linkState);
					aircraft.put("heartbeatAt", heartbeat == null ? null : heartbeat.toInstant().toString());
					aircraft.put("armed", rs.getObject("armed")); aircraft.put("flightMode", rs.getString("flight_mode"));
					aircraft.put("gpsFix", rs.getString("gps_fix")); aircraft.put("batteryHealthy", rs.getObject("battery_healthy"));
					aircraft.put("failsafeFlags", failsafeFlags(rs.getString("failsafe_flags")));
					if (seen != null) {
						aircraft.put("sequence", rs.getLong("sequence_id"));
						aircraft.put("latitude", rs.getDouble("latitude"));
						aircraft.put("longitude", rs.getDouble("longitude"));
						aircraft.put("altitudeM", rs.getDouble("altitude_m"));
						aircraft.put("altitudeReference", rs.getString("altitude_reference"));
						aircraft.put("headingDeg", rs.getObject("heading_deg"));
						aircraft.put("speedMps", rs.getObject("speed_mps"));
						aircraft.put("batteryPct", rs.getObject("battery_pct"));
						aircraft.put("voltageV", rs.getObject("voltage_v"));
						aircraft.put("computeTempC", rs.getObject("compute_temp_c"));
						aircraft.put("lteDbm", rs.getObject("lte_dbm"));
					}
					return aircraft;
				}, aircraftId, operator, viewAll);
			if (!missions.isEmpty()) result.add(missions.getFirst());
		}
		result.sort(Comparator.comparing(aircraft -> String.valueOf(aircraft.get("id"))));
		return List.copyOf(result);
	}

	/** jsonb arrives as a driver PGobject; return it as a JSON array (empty if absent or invalid). */
	public static java.util.List<Object> failsafeFlags(String json) {
		if (json == null || json.isBlank()) return java.util.List.of();
		try {
			Object parsed = new com.fasterxml.jackson.databind.ObjectMapper().readValue(json, Object.class);
			return parsed instanceof java.util.List<?> list ? new java.util.ArrayList<>(list) : java.util.List.of();
		} catch (com.fasterxml.jackson.core.JsonProcessingException e) {
			return java.util.List.of();
		}
	}
}
