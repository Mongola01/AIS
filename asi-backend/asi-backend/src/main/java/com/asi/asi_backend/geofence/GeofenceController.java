package com.asi.asi_backend.geofence;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.dao.DuplicateKeyException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;

@RestController
@RequestMapping("/api/v1/geofences")
@Tag(name = "Geofences", description = "Read and manage geofence records")
@SecurityRequirement(name = "OperatorBearer")
public class GeofenceController {
	private final JdbcTemplate jdbc;
	private final ObjectMapper mapper;

	public GeofenceController(JdbcTemplate jdbc, ObjectMapper mapper) { this.jdbc = jdbc; this.mapper = mapper; }

	@GetMapping
	@Operation(summary = "List active geofences")
	public List<Map<String, Object>> list() {
		return jdbc.query("SELECT id, name, fence_type, shape, geometry_json, max_altitude_m, authoritative, source_authority, source_version FROM geofences WHERE active = TRUE ORDER BY id LIMIT 500",
			(rs, row) -> {
				try {
					Map<String, Object> geometry = mapper.readValue(rs.getString("geometry_json"), mapper.getTypeFactory().constructMapType(Map.class, String.class, Object.class));
					Map<String, Object> result = new java.util.HashMap<>(geometry);
					result.put("id", rs.getString("id")); result.put("name", rs.getString("name"));
					result.put("type", rs.getString("fence_type")); result.put("shape", rs.getString("shape"));
					result.put("maxAltM", rs.getDouble("max_altitude_m"));
					result.put("authoritative", rs.getBoolean("authoritative"));
					result.put("active", true);
					result.put("sourceAuthority", rs.getString("source_authority"));
					result.put("sourceVersion", rs.getString("source_version"));
					return Map.copyOf(result);
				} catch (JsonProcessingException ex) { throw new IllegalStateException("Stored geofence data is invalid.", ex); }
			});
	}

	@PutMapping("/{id}")
	@Operation(summary = "Create or update a geofence")
	@Transactional
	public Map<String, Object> put(@PathVariable String id, @Valid @RequestBody GeofenceRequest request,
		@AuthenticationPrincipal Jwt jwt, HttpServletRequest servletRequest) {
		if (!id.matches("[A-Za-z0-9._-]{1,64}")) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
		try { request.validateGeometry(); } catch (IllegalArgumentException ex) { throw new ResponseStatusException(HttpStatus.BAD_REQUEST); }
		String geometry = serializeGeometry(request);
		Integer authoritative = jdbc.query("SELECT authoritative FROM geofences WHERE id=? FOR UPDATE", rs -> rs.next() ? rs.getInt(1) : null, id);
		if (Integer.valueOf(1).equals(authoritative)) throw new ResponseStatusException(HttpStatus.CONFLICT);
		try {
			int count = jdbc.update("UPDATE geofences SET name=?, fence_type=?, shape=?, geometry_json=?, max_altitude_m=?, source_authority=?, source_version=?, authoritative=FALSE, active=TRUE WHERE id=? AND authoritative=FALSE",
				request.name(), request.type(), request.shape(), geometry, request.maxAltM(), request.sourceAuthority(), request.sourceVersion(), id);
			if (count == 0) jdbc.update("INSERT INTO geofences (id,name,fence_type,shape,geometry_json,max_altitude_m,source_authority,source_version,authoritative,active) VALUES (?,?,?,?,?,?,?,?,FALSE,TRUE)",
				id, request.name(), request.type(), request.shape(), geometry, request.maxAltM(), request.sourceAuthority(), request.sourceVersion());
		} catch (DuplicateKeyException ex) { throw new ResponseStatusException(HttpStatus.CONFLICT); }
		audit(jwt, servletRequest, id, "geofence.upserted");
		return Map.of("id", id, "name", request.name(), "type", request.type(), "shape", request.shape(), "maxAltM", request.maxAltM());
	}

	@DeleteMapping("/{id}")
	@Operation(summary = "Deactivate a geofence")
	@Transactional
	public void delete(@PathVariable String id, @AuthenticationPrincipal Jwt jwt, HttpServletRequest servletRequest) {
		int count = jdbc.update("UPDATE geofences SET active=FALSE WHERE id=? AND active=TRUE AND authoritative=FALSE", id);
		if (count == 0) {
			Integer exists = jdbc.query("SELECT authoritative FROM geofences WHERE id=?", rs -> rs.next() ? rs.getInt(1) : null, id);
			if (Integer.valueOf(1).equals(exists)) throw new ResponseStatusException(HttpStatus.CONFLICT);
			throw new ResponseStatusException(HttpStatus.NOT_FOUND);
		}
		audit(jwt, servletRequest, id, "geofence.deactivated");
	}

	private String serializeGeometry(GeofenceRequest r) {
		Map<String, Object> data = r.shape().equals("polygon") ? Map.of("points", r.points()) : Map.of("center", r.center(), "radiusM", r.radiusM());
		try { return mapper.writeValueAsString(data); }
		catch (JsonProcessingException ex) { throw new IllegalStateException("Could not serialize geofence.", ex); }
	}

	private void audit(Jwt jwt, HttpServletRequest request, String id, String type) {
		UUID actor = UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
		jdbc.update("INSERT INTO audit_events (id,actor_id,event_type,subject_type,subject_id,outcome,correlation_id,details_json) VALUES (?,?,?,'geofence',?,'success',?,'{}')",
			UUID.randomUUID(), actor, type, id, String.valueOf(request.getAttribute("correlationId")));
	}
}
