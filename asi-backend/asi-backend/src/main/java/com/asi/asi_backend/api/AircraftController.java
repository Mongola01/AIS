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
	@Operation(summary = "List configured aircraft with latest telemetry from the operator's missions")
	public List<Map<String, Object>> list(@AuthenticationPrincipal Jwt jwt) {
		UUID operator = UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
		List<Map<String, Object>> result = new ArrayList<>();
		List<String> ownedAircraft = jdbc.queryForList("SELECT DISTINCT a.aircraft_id FROM mission_assignments a JOIN missions m ON m.id=a.mission_id WHERE m.owner_id=? ORDER BY a.aircraft_id", String.class, operator);
		for (String aircraftId : ownedAircraft) {
			if (!devices.activeKeys().containsKey(aircraftId)) continue;
			List<Map<String, Object>> missions = jdbc.query("""
				SELECT m.id AS mission_id,m.status,t.recorded_at,t.sequence_id,t.latitude,t.longitude,t.altitude_m,
					t.heading_deg,t.speed_mps,t.battery_pct,t.voltage_v,t.compute_temp_c,t.lte_dbm
				FROM mission_assignments a
				JOIN missions m ON m.id=a.mission_id
				LEFT JOIN LATERAL (
					SELECT recorded_at,sequence_id,latitude,longitude,altitude_m,heading_deg,speed_mps,battery_pct,voltage_v,compute_temp_c,lte_dbm
					FROM telemetry_records
					WHERE mission_id=m.id AND aircraft_id=a.aircraft_id
					ORDER BY recorded_at DESC,sequence_id DESC LIMIT 1
				) t ON TRUE
				WHERE a.aircraft_id=? AND m.owner_id=?
				ORDER BY t.recorded_at DESC NULLS LAST,a.assigned_at DESC
				LIMIT 1
				""", (rs, row) -> {
					Map<String, Object> aircraft = new LinkedHashMap<>();
					aircraft.put("id", aircraftId);
					aircraft.put("missionId", rs.getObject("mission_id", UUID.class));
					aircraft.put("missionStatus", rs.getString("status"));
					java.sql.Timestamp seen = rs.getTimestamp("recorded_at");
					aircraft.put("lastTelemetryAt", seen == null ? null : seen.toInstant().toString());
					if (seen != null) {
						aircraft.put("sequence", rs.getLong("sequence_id"));
						aircraft.put("latitude", rs.getDouble("latitude"));
						aircraft.put("longitude", rs.getDouble("longitude"));
						aircraft.put("altitudeM", rs.getDouble("altitude_m"));
						aircraft.put("headingDeg", rs.getDouble("heading_deg"));
						aircraft.put("speedMps", rs.getDouble("speed_mps"));
						aircraft.put("batteryPct", rs.getDouble("battery_pct"));
						aircraft.put("voltageV", rs.getDouble("voltage_v"));
						aircraft.put("computeTempC", rs.getDouble("compute_temp_c"));
						aircraft.put("lteDbm", rs.getObject("lte_dbm"));
					}
					return aircraft;
				}, aircraftId, operator);
			if (!missions.isEmpty()) result.add(missions.getFirst());
		}
		result.sort(Comparator.comparing(aircraft -> String.valueOf(aircraft.get("id"))));
		return List.copyOf(result);
	}
}
