package com.asi.asi_backend.command;

import java.nio.charset.StandardCharsets;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;

@RestController
@RequestMapping("/api/v1/commands")
@Tag(name = "Commands", description = "Queue and inspect aircraft commands")
@SecurityRequirement(name = "OperatorBearer")
public class CommandController {
	private final JdbcTemplate jdbc;
	public CommandController(JdbcTemplate jdbc) { this.jdbc = jdbc; }

	@PostMapping
	@Operation(summary = "Queue a command for an assigned aircraft")
	@Transactional
	public Map<String, Object> enqueue(@Valid @RequestBody CreateCommandRequest request,
		@AuthenticationPrincipal Jwt jwt, HttpServletRequest servletRequest) {
		UUID operator = operatorId(jwt);
		List<Map<String, Object>> prior = jdbc.query("SELECT id, mission_id, aircraft_id, command_type, command_status, priority, requested_by FROM commands WHERE request_id=?",
			(rs, row) -> Map.of("id", rs.getObject("id", UUID.class), "missionId", rs.getObject("mission_id", UUID.class), "aircraftId", rs.getString("aircraft_id"), "type", rs.getString("command_type"), "status", rs.getString("command_status"), "priority", rs.getInt("priority"), "requestedBy", rs.getObject("requested_by", UUID.class)), request.requestId());
		if (!prior.isEmpty()) {
			Map<String, Object> existing = prior.getFirst();
			if (!existing.get("requestedBy").equals(operator)) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
			if (!existing.get("missionId").equals(request.missionId()) || !existing.get("type").equals(request.type())) throw new ResponseStatusException(HttpStatus.CONFLICT);
			return commandView(existing);
		}
		List<String> aircraft = jdbc.query("SELECT a.aircraft_id FROM mission_assignments a JOIN missions m ON m.id=a.mission_id WHERE a.mission_id=? AND a.assigned_by=? AND m.status='submitted'",
			(rs, row) -> rs.getString(1), request.missionId(), operator);
		if (aircraft.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
		UUID commandId = UUID.randomUUID();
		int priority = request.type().equals("loiter") ? 8 : 10;
		int inserted = jdbc.update("INSERT INTO commands (id,mission_id,aircraft_id,requested_by,command_type,command_status,priority,expires_at,request_id) VALUES (?,?,?,?,?,'queued',?,?,?) ON CONFLICT (request_id) DO NOTHING",
			commandId, request.missionId(), aircraft.getFirst(), operator, request.type(), priority, OffsetDateTime.now(ZoneOffset.UTC).plusSeconds(30), request.requestId());
		if (inserted == 0) {
			Map<String, Object> raced = jdbc.queryForMap("SELECT id,mission_id,aircraft_id,command_type,command_status,priority,requested_by FROM commands WHERE request_id=?", request.requestId());
			if (!raced.get("requested_by").equals(operator)) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
			if (!raced.get("mission_id").equals(request.missionId()) || !raced.get("command_type").equals(request.type())) throw new ResponseStatusException(HttpStatus.CONFLICT);
			return Map.of("id", raced.get("id"), "missionId", raced.get("mission_id"), "aircraftId", raced.get("aircraft_id"), "type", raced.get("command_type"), "status", raced.get("command_status"), "priority", raced.get("priority"));
		}
		jdbc.update("INSERT INTO audit_events (id,actor_id,event_type,subject_type,subject_id,outcome,correlation_id,details_json) VALUES (?,?, 'command.queued','command',?,'success',?,'{}')",
			UUID.randomUUID(), operator, commandId.toString(), String.valueOf(servletRequest.getAttribute("correlationId")));
		return Map.of("id", commandId, "missionId", request.missionId(), "aircraftId", aircraft.getFirst(), "type", request.type(), "status", "queued", "priority", priority);
	}

	@GetMapping
	@Operation(summary = "List commands for a mission")
	public List<Map<String, Object>> list(@RequestParam UUID missionId, @AuthenticationPrincipal Jwt jwt) {
		UUID operator = operatorId(jwt);
		Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=? AND owner_id=?", Integer.class, missionId, operator);
		if (count == null || count == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
		return jdbc.query("SELECT id,command_type,command_status,rejection_reason,priority,created_at,expires_at FROM commands WHERE mission_id=? ORDER BY created_at DESC LIMIT 100",
			(rs, row) -> {
				Map<String, Object> item = new java.util.LinkedHashMap<>();
				item.put("id", rs.getObject("id", UUID.class)); item.put("type", rs.getString("command_type")); item.put("status", rs.getString("command_status"));
				item.put("rejectionReason", rs.getString("rejection_reason")); item.put("priority", rs.getInt("priority"));
				item.put("createdAt", rs.getTimestamp("created_at").toInstant().toString()); item.put("expiresAt", rs.getTimestamp("expires_at").toInstant().toString());
				return item;
			}, missionId);
	}

	private UUID operatorId(Jwt jwt) {
		return UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
	}

	private Map<String, Object> commandView(Map<String, Object> row) {
		return Map.of("id", row.get("id"), "missionId", row.get("missionId"), "aircraftId", row.get("aircraftId"), "type", row.get("type"), "status", row.get("status"), "priority", row.get("priority"));
	}
}
