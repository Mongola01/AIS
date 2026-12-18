package com.asi.asi_backend.audit;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;
import io.swagger.v3.oas.annotations.tags.Tag;

/**
 * Read-only view of the append-only audit log. Entries are never edited or deleted through the API.
 * Stored details hold only non-secret metadata (for example an export format); failed sign-ins carry a
 * SHA-256 of the submitted username as their subject, never the name or any credential.
 */
@RestController
@RequestMapping("/api/v1/audit-events")
@Tag(name = "Audit", description = "Security and operational audit records")
@SecurityRequirement(name = "OperatorBearer")
public class AuditController {
	private static final Pattern TOKEN = Pattern.compile("[a-z_.]{1,64}");
	private static final Pattern SUBJECT = Pattern.compile("[A-Za-z0-9._:-]{1,128}");
	private final JdbcTemplate jdbc;
	private final ObjectMapper mapper;

	public AuditController(JdbcTemplate jdbc, ObjectMapper mapper) { this.jdbc = jdbc; this.mapper = mapper; }

	@GetMapping
	@Operation(summary = "List audit events, newest first",
		description = "Optional filters: subjectType, subjectId, eventType (prefix, e.g. 'mission.'), outcome, before (ISO-8601, for paging). limit is 1-500, default 100.")
	public Map<String, Object> list(@RequestParam(required = false) String subjectType, @RequestParam(required = false) String subjectId,
		@RequestParam(required = false) String eventType, @RequestParam(required = false) String outcome,
		@RequestParam(required = false) String before, @RequestParam(defaultValue = "100") int limit) {
		if (limit < 1 || limit > 500) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "limit must be 1-500.");
		StringBuilder sql = new StringBuilder("SELECT e.id,e.occurred_at,e.event_type,e.subject_type,e.subject_id,e.outcome,e.correlation_id,e.details_json,o.username,o.role FROM audit_events e LEFT JOIN operators o ON o.id=e.actor_id WHERE 1=1");
		List<Object> args = new ArrayList<>();
		if (subjectType != null) { require(TOKEN, subjectType, "subjectType"); sql.append(" AND e.subject_type=?"); args.add(subjectType); }
		if (subjectId != null) { require(SUBJECT, subjectId, "subjectId"); sql.append(" AND e.subject_id=?"); args.add(subjectId); }
		if (eventType != null) { require(TOKEN, eventType, "eventType"); sql.append(" AND e.event_type LIKE ?"); args.add(eventType.replace("_", "\\_") + "%"); }
		if (outcome != null) {
			if (!List.of("success", "failure", "denied").contains(outcome)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "outcome must be success, failure or denied.");
			sql.append(" AND e.outcome=?"); args.add(outcome);
		}
		if (before != null) {
			try { args.add(OffsetDateTime.ofInstant(Instant.parse(before), ZoneOffset.UTC)); }
			catch (java.time.format.DateTimeParseException ex) { throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "before must be an ISO-8601 instant."); }
			sql.append(" AND e.occurred_at<?");
		}
		sql.append(" ORDER BY e.occurred_at DESC,e.id LIMIT ").append(limit + 1);
		List<Map<String, Object>> rows = jdbc.query(sql.toString(), (rs, row) -> {
			Map<String, Object> event = new LinkedHashMap<>();
			event.put("id", rs.getObject("id", java.util.UUID.class));
			event.put("occurredAt", rs.getTimestamp("occurred_at").toInstant().toString());
			event.put("eventType", rs.getString("event_type")); event.put("subjectType", rs.getString("subject_type"));
			event.put("subjectId", rs.getString("subject_id")); event.put("outcome", rs.getString("outcome"));
			event.put("actor", rs.getString("username")); event.put("actorRole", rs.getString("role"));
			event.put("correlationId", rs.getString("correlation_id"));
			event.put("details", details(rs.getString("details_json")));
			return event;
		}, args.toArray());
		boolean more = rows.size() > limit;
		List<Map<String, Object>> page = more ? rows.subList(0, limit) : rows;
		Map<String, Object> result = new LinkedHashMap<>();
		result.put("events", List.copyOf(page));
		result.put("nextBefore", more ? page.getLast().get("occurredAt") : null);
		return result;
	}

	private static void require(Pattern pattern, String value, String name) {
		if (!pattern.matcher(value).matches()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, name + " has an invalid format.");
	}

	private Map<String, Object> details(String json) {
		try { return json == null || json.isBlank() ? Map.of() : mapper.readValue(json, new TypeReference<Map<String, Object>>() { }); }
		catch (com.fasterxml.jackson.core.JsonProcessingException ex) { return Map.of(); }
	}
}
