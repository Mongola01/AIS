package com.asi.asi_backend.api;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.asi.asi_backend.dronesync.DeviceRegistry;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * The aircraft registry as operators may see it: identities and last reported link state only. Device keys,
 * key files and any mission data are never returned; mission-linked telemetry stays on GET /api/v1/aircraft.
 */
@RestController
@RequestMapping("/api/v1/devices")
@Tag(name = "Aircraft registry", description = "Registered aircraft identities that missions can be assigned to")
@SecurityRequirement(name = "OperatorBearer")
public class DeviceController {
	private final JdbcTemplate jdbc;
	private final DeviceRegistry registry;

	public DeviceController(JdbcTemplate jdbc, DeviceRegistry registry) { this.jdbc = jdbc; this.registry = registry; }

	@GetMapping
	@Operation(summary = "List registered aircraft",
		description = "Every aircraft identity with an active device key, with its last heartbeat. connectionState is stale after 30 s without a heartbeat and unknown if it never reported.")
	public List<Map<String, Object>> list() {
		List<Map<String, Object>> result = new ArrayList<>();
		for (String id : new TreeSet<>(registry.activeKeys().keySet())) {
			Map<String, Object> device = new LinkedHashMap<>();
			device.put("id", id);
			device.put("registered", true);
			List<Map<String, Object>> status = jdbc.query("SELECT link_state,heartbeat_at,armed,flight_mode,gps_fix,battery_healthy,failsafe_flags FROM aircraft_status WHERE aircraft_id=?",
				(rs, row) -> {
					Map<String, Object> s = new LinkedHashMap<>();
					java.time.Instant heartbeat = rs.getTimestamp("heartbeat_at").toInstant();
					s.put("connectionState", heartbeat.isBefore(java.time.Instant.now().minusSeconds(30)) ? "stale" : rs.getString("link_state"));
					s.put("heartbeatAt", heartbeat.toString());
					s.put("armed", rs.getObject("armed")); s.put("flightMode", rs.getString("flight_mode"));
					s.put("gpsFix", rs.getString("gps_fix")); s.put("batteryHealthy", rs.getObject("battery_healthy"));
					s.put("failsafeFlags", AircraftController.failsafeFlags(rs.getString("failsafe_flags")));
					return s;
				}, id);
			if (status.isEmpty()) { device.put("connectionState", "unknown"); device.put("heartbeatAt", null); device.put("failsafeFlags", List.of()); }
			else device.putAll(status.getFirst());
			Integer active = jdbc.queryForObject("SELECT COUNT(*) FROM mission_assignments a JOIN missions m ON m.id=a.mission_id WHERE a.aircraft_id=? AND m.status='submitted'", Integer.class, id);
			device.put("activeMissions", active == null ? 0 : active);
			result.add(device);
		}
		return List.copyOf(result);
	}
}
