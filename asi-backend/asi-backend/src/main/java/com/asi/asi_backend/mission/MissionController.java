package com.asi.asi_backend.mission;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.core.type.TypeReference;
import jakarta.validation.Valid;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.transaction.annotation.Transactional;
import com.asi.asi_backend.signing.MissionSigningService;
import com.asi.asi_backend.dronesync.DeviceRegistry;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;

@RestController
@RequestMapping("/api/v1/missions")
@Tag(name = "Missions", description = "Create, validate, submit, and assign signed aircraft missions")
@SecurityRequirement(name = "OperatorBearer")
public class MissionController {
	private final JdbcTemplate jdbc;
	private final ObjectMapper objectMapper;
	private final MissionSigningService signingService;
	private final DeviceRegistry deviceRegistry;

	public MissionController(JdbcTemplate jdbc, ObjectMapper objectMapper, MissionSigningService signingService, DeviceRegistry deviceRegistry) {
		this.jdbc = jdbc;
		this.objectMapper = objectMapper;
		this.signingService = signingService;
		this.deviceRegistry = deviceRegistry;
	}

	@PostMapping
	@Operation(summary = "Create a mission draft")
	@Transactional
	public Map<String, Object> createDraft(@Valid @RequestBody MissionDraftRequest request, @AuthenticationPrincipal Jwt jwt,
		HttpServletRequest httpRequest) {
		UUID owner = operatorId(jwt);
		UUID id = UUID.randomUUID();
		String payload = serialize(request);
		Map<String, Object> validation = evaluate(request);
		jdbc.update("INSERT INTO missions (id, owner_id, name, status, payload_json, validation_json) VALUES (?, ?, ?, 'draft', ?, ?)",
			id, owner, "Mission " + id.toString().substring(0, 8), payload, serialize(validation));
		jdbc.update("INSERT INTO audit_events (id, actor_id, event_type, subject_type, subject_id, outcome, correlation_id, details_json) VALUES (?, ?, 'mission.draft.created', 'mission', ?, 'success', ?, '{}')",
			UUID.randomUUID(), owner, id.toString(), String.valueOf(httpRequest.getAttribute("correlationId")));
		return missionResponse(id, "draft", request, validation);
	}

	@GetMapping
	@Operation(summary = "List missions", description = "Missions the operator owns, newest change first. Roles with mission:view_all (analysts) see every operator's missions read-only; ownedByMe says which are editable.")
	public List<Map<String, Object>> list(@AuthenticationPrincipal Jwt jwt) {
		UUID me = operatorId(jwt);
		String sql = "SELECT m.id,m.owner_id,m.status,m.payload_json,m.validation_json,m.created_at,m.updated_at,m.submitted_at,a.aircraft_id FROM missions m LEFT JOIN mission_assignments a ON a.mission_id=m.id"
			+ (MissionAccess.canViewAll() ? "" : " WHERE m.owner_id=?") + " ORDER BY m.updated_at DESC LIMIT 100";
		org.springframework.jdbc.core.RowMapper<Map<String, Object>> mapper = (rs, row) -> listedMission(rs, me);
		return MissionAccess.canViewAll() ? jdbc.query(sql, mapper) : jdbc.query(sql, mapper, me);
	}

	@GetMapping("/{id}")
	@Operation(summary = "Get a mission")
	public Map<String, Object> get(@PathVariable UUID id, @AuthenticationPrincipal Jwt jwt) {
		UUID me = operatorId(jwt);
		String sql = "SELECT m.id,m.owner_id,m.status,m.payload_json,m.validation_json,m.created_at,m.updated_at,m.submitted_at,a.aircraft_id FROM missions m LEFT JOIN mission_assignments a ON a.mission_id=m.id WHERE m.id=?"
			+ (MissionAccess.canViewAll() ? "" : " AND m.owner_id=?");
		org.springframework.jdbc.core.RowMapper<Map<String, Object>> mapper = (rs, row) -> listedMission(rs, me);
		List<Map<String, Object>> rows = MissionAccess.canViewAll() ? jdbc.query(sql, mapper, id) : jdbc.query(sql, mapper, id, me);
		return rows.stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
	}

	/** Mission response plus additive record metadata (timestamps, ownership). */
	private Map<String, Object> listedMission(java.sql.ResultSet rs, UUID me) throws java.sql.SQLException {
		Map<String, Object> response = new java.util.LinkedHashMap<>(responseFromRow(rs.getObject("id", UUID.class), rs.getString("status"),
			rs.getString("payload_json"), rs.getString("validation_json"), rs.getString("aircraft_id")));
		response.put("createdAt", rs.getTimestamp("created_at").toInstant().toString());
		response.put("updatedAt", rs.getTimestamp("updated_at").toInstant().toString());
		java.sql.Timestamp submitted = rs.getTimestamp("submitted_at");
		if (submitted != null) response.put("submittedAt", submitted.toInstant().toString());
		response.put("ownedByMe", me.equals(rs.getObject("owner_id", UUID.class)));
		return response;
	}

	@PostMapping("/{id}/validate")
	@Operation(summary = "Validate a mission draft")
	@Transactional
	public Map<String, Object> validate(@PathVariable UUID id, @AuthenticationPrincipal Jwt jwt) {
		UUID owner = operatorId(jwt);
		return jdbc.query("SELECT payload_json,status FROM missions WHERE id = ? AND owner_id = ? FOR UPDATE", rs -> {
			if (!rs.next()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
			if (!List.of("draft", "ready").contains(rs.getString("status"))) throw new ResponseStatusException(HttpStatus.CONFLICT);
			try {
				MissionDraftRequest draft = objectMapper.readValue(rs.getString(1), MissionDraftRequest.class);
				Map<String, Object> checks = evaluate(draft);
				String status = Boolean.TRUE.equals(checks.get("valid")) ? "ready" : "draft";
				jdbc.update("UPDATE missions SET validation_json=?,status=?,updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND owner_id=?",
					serialize(checks), status, id, owner);
				return Map.of("id", id, "checks", checks.get("checks"), "valid", checks.get("valid"), "status", status);
			} catch (JsonProcessingException ex) { throw new IllegalStateException("Stored mission payload is invalid.", ex); }
		}, id, owner);
	}

	@org.springframework.web.bind.annotation.PutMapping("/{id}")
	@Operation(summary = "Update a mission draft")
	@Transactional
	public Map<String, Object> updateDraft(@PathVariable UUID id, @Valid @RequestBody MissionDraftRequest request,
		@AuthenticationPrincipal Jwt jwt, HttpServletRequest servletRequest) {
		UUID owner = operatorId(jwt);
		String status = jdbc.query("SELECT status FROM missions WHERE id=? AND owner_id=? FOR UPDATE",
			rs -> rs.next() ? rs.getString(1) : null, id, owner);
		if (status == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
		if (!List.of("draft", "ready").contains(status)) throw new ResponseStatusException(HttpStatus.CONFLICT);
		Map<String, Object> checks = evaluate(request);
		jdbc.update("UPDATE missions SET payload_json=?,validation_json=?,status='draft',updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND owner_id=?",
			serialize(request), serialize(checks), id, owner);
		jdbc.update("INSERT INTO audit_events (id,actor_id,event_type,subject_type,subject_id,outcome,correlation_id,details_json) VALUES (?,?, 'mission.draft.updated','mission',?,'success',?,'{}')",
			UUID.randomUUID(), owner, id.toString(), String.valueOf(servletRequest.getAttribute("correlationId")));
		return missionResponse(id, "draft", request, checks);
	}

	@PostMapping("/{id}/submit")
	@Operation(summary = "Submit and sign a mission")
	@Transactional
	public Map<String, Object> submit(@PathVariable UUID id, @AuthenticationPrincipal Jwt jwt) {
		UUID owner = operatorId(jwt);
		return jdbc.query("SELECT payload_json, version, status FROM missions WHERE id=? AND owner_id=? FOR UPDATE", rs -> {
			if (!rs.next()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
			if (!List.of("draft", "ready").contains(rs.getString("status"))) throw new ResponseStatusException(HttpStatus.CONFLICT);
			String payload = rs.getString("payload_json"); long version = rs.getLong("version");
			try {
				MissionDraftRequest draft = objectMapper.readValue(payload, MissionDraftRequest.class);
				Map<String, Object> result = evaluate(draft);
				if (!Boolean.TRUE.equals(result.get("valid"))) throw new ResponseStatusException(HttpStatus.CONFLICT);
				String sourceVersions = jdbc.query("SELECT source_authority || ':' || source_version FROM geofences WHERE active=TRUE AND authoritative=TRUE AND fence_type IN ('authorized','restricted') ORDER BY source_authority, id",
					(r, row) -> r.getString(1)).stream().distinct().collect(java.util.stream.Collectors.joining("\n"));
				String fenceVersion = sha256(sourceVersions);
				MissionSigningService.SignedManifest signed = signingService.sign(id.toString(), payload, fenceVersion);
				int updated = jdbc.update("UPDATE missions SET status='submitted', validation_json=?, manifest_json=?, manifest_signature=?, manifest_hmac=?, signature_key_id=?, geofence_version=?, submitted_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP, version=version+1 WHERE id=? AND owner_id=? AND status IN ('draft','ready') AND version=?",
					serialize(result), signed.manifestJson(), signed.signature(), signed.hmac(), signed.keyId(), fenceVersion, id, owner, version);
				if (updated != 1) throw new ResponseStatusException(HttpStatus.CONFLICT);
				return Map.of("id", id, "status", "submitted", "manifest", signed.manifestJson(), "signature", java.util.Base64.getEncoder().encodeToString(signed.signature()), "hmac", java.util.Base64.getEncoder().encodeToString(signed.hmac()), "keyId", signed.keyId());
			} catch (JsonProcessingException ex) { throw new IllegalStateException("Stored mission payload is invalid.", ex); }
		}, id, owner);
	}

	@PostMapping("/{id}/assign")
	@Operation(summary = "Assign a submitted mission to an aircraft")
	@Transactional
	public Map<String, Object> assign(@PathVariable UUID id, @Valid @RequestBody MissionAssignmentRequest request,
		@AuthenticationPrincipal Jwt jwt, HttpServletRequest servletRequest) {
		UUID owner = operatorId(jwt);
		if (!deviceRegistry.activeKeys().containsKey(request.aircraftId())) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
		int updated = jdbc.update("INSERT INTO mission_assignments (mission_id, aircraft_id, assigned_by) SELECT id, ?, ? FROM missions WHERE id=? AND owner_id=? AND status='submitted' ON CONFLICT (mission_id) DO UPDATE SET aircraft_id=EXCLUDED.aircraft_id, assigned_by=EXCLUDED.assigned_by, assigned_at=CURRENT_TIMESTAMP, loaded_at=NULL WHERE mission_assignments.loaded_at IS NULL",
			request.aircraftId(), owner, id, owner);
		if (updated == 0) {
			Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=? AND owner_id=? AND status='submitted'", Integer.class, id, owner);
			if (count == null || count == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
			throw new ResponseStatusException(HttpStatus.CONFLICT);
		}
		jdbc.update("INSERT INTO audit_events (id,actor_id,event_type,subject_type,subject_id,outcome,correlation_id,details_json) VALUES (?,?, 'mission.assigned','mission',?,'success',?,'{}')",
			UUID.randomUUID(), owner, id.toString(), String.valueOf(servletRequest.getAttribute("correlationId")));
		return Map.of("missionId", id, "aircraftId", request.aircraftId(), "status", "assigned");
	}

	@PostMapping("/{id}/cancel")
	@Operation(summary = "Cancel a submitted mission and notify its assigned aircraft on next sync")
	@Transactional
	public Map<String, Object> cancel(@PathVariable UUID id, @AuthenticationPrincipal Jwt jwt, HttpServletRequest servletRequest) {
		UUID owner = operatorId(jwt);
		int changed = jdbc.update("UPDATE missions SET status='cancelled',updated_at=CURRENT_TIMESTAMP,version=version+1 WHERE id=? AND owner_id=? AND status='submitted'", id, owner);
		if (changed == 0) throw new ResponseStatusException(HttpStatus.CONFLICT);
		jdbc.update("UPDATE commands SET command_status='expired' WHERE mission_id=? AND command_status IN ('queued','delivered')", id);
		jdbc.update("INSERT INTO mission_events (id,mission_id,occurred_at,level,event_text,source) VALUES (?,?,CURRENT_TIMESTAMP,'warn','Mission cancelled by operator','operator')", UUID.randomUUID(), id);
		jdbc.update("INSERT INTO audit_events (id,actor_id,event_type,subject_type,subject_id,outcome,correlation_id,details_json) VALUES (?,?, 'mission.cancelled','mission',?,'success',?,'{}')",
			UUID.randomUUID(), owner, id.toString(), String.valueOf(servletRequest.getAttribute("correlationId")));
		return Map.of("missionId", id, "status", "cancelled");
	}

	@GetMapping("/sync")
	@Operation(summary = "Synchronize assigned missions and queued commands", description = "Aircraft authenticated with signed device headers may send If-None-Match to receive 304 when unchanged.")
	public ResponseEntity<Map<String, Object>> sync(org.springframework.security.core.Authentication authentication,
		@org.springframework.web.bind.annotation.RequestHeader(value = HttpHeaders.IF_NONE_MATCH, required = false) String ifNoneMatch) {
		String aircraftId = authentication.getName();
		if (aircraftId == null || !deviceRegistry.activeKeys().containsKey(aircraftId)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
		jdbc.update("UPDATE commands SET command_status='expired' WHERE command_status IN ('queued','delivered') AND expires_at < CURRENT_TIMESTAMP AND aircraft_id=?", aircraftId);
		jdbc.update("UPDATE commands SET command_status='expired' WHERE command_status IN ('queued','delivered') AND aircraft_id=? AND mission_id IN (SELECT id FROM missions WHERE status<>'submitted')", aircraftId);
		List<Map<String, Object>> missions = jdbc.query("SELECT m.id,m.manifest_json,m.manifest_signature,m.manifest_hmac,m.signature_key_id,m.version,a.assigned_at FROM missions m JOIN mission_assignments a ON a.mission_id=m.id WHERE a.aircraft_id=? AND m.status='submitted' ORDER BY a.assigned_at LIMIT 10",
			(rs, row) -> {
				Map<String, Object> mission = new java.util.LinkedHashMap<>();
				UUID missionId = rs.getObject("id", UUID.class);
				String manifest = rs.getString("manifest_json");
				long version = rs.getLong("version");
				mission.put("id", missionId); mission.put("manifest", manifest);
				mission.put("signature", java.util.Base64.getEncoder().encodeToString(rs.getBytes("manifest_signature")));
				mission.put("hmac", java.util.Base64.getEncoder().encodeToString(rs.getBytes("manifest_hmac")));
				mission.put("keyId", rs.getString("signature_key_id")); mission.put("version", version);
				mission.put("assignment", signedAssignment(missionId, aircraftId, version, manifest, rs.getTimestamp("assigned_at").toInstant()));
				return mission;
			}, aircraftId);
		List<Map<String, Object>> commands = jdbc.query("SELECT id,mission_id,command_type,command_status,priority,created_at,expires_at FROM commands WHERE aircraft_id=? AND command_status IN ('queued','delivered') AND expires_at > CURRENT_TIMESTAMP ORDER BY priority DESC,created_at,id LIMIT 100",
			(rs, row) -> {
				Map<String, Object> command = new java.util.LinkedHashMap<>();
				command.put("id", rs.getObject("id", UUID.class)); command.put("missionId", rs.getObject("mission_id", UUID.class));
				command.put("type", rs.getString("command_type")); command.put("status", rs.getString("command_status")); command.put("priority", rs.getInt("priority"));
				command.put("createdAt", rs.getTimestamp("created_at").toInstant().toString()); command.put("expiresAt", rs.getTimestamp("expires_at").toInstant().toString());
				command.put("authorization", signedCommand(command, aircraftId));
				return command;
			}, aircraftId);
		List<Map<String, Object>> missionUpdates = jdbc.query("SELECT m.id,m.status,m.version FROM missions m JOIN mission_assignments a ON a.mission_id=m.id WHERE a.aircraft_id=? AND m.status<>'submitted' ORDER BY a.assigned_at LIMIT 100",
			(rs, row) -> Map.of("id", rs.getObject("id", UUID.class), "status", rs.getString("status"), "version", rs.getLong("version")), aircraftId);
		Map<String, Object> body = Map.of("missions", missions, "missionUpdates", missionUpdates, "commands", commands);
		String etag = "\"" + sha256(serialize(body)) + "\"";
		if (etag.equals(ifNoneMatch)) return ResponseEntity.status(HttpStatus.NOT_MODIFIED).eTag(etag).build();
		for (Map<String, Object> command : commands) jdbc.update("UPDATE commands SET command_status='delivered', delivered_at=CURRENT_TIMESTAMP WHERE id=? AND command_status='queued'", command.get("id"));
		return ResponseEntity.ok().eTag(etag).body(body);
	}

	/**
	 * Signed binding of a submitted mission to one aircraft (DEVICE_API.md, "Signed assignments and commands"). The
	 * manifest itself is signed at submit time, before any aircraft is chosen, so the aircraft identity, mission version
	 * and validity period are carried here and bound to the manifest by its SHA-256.
	 */
	private Map<String, Object> signedAssignment(UUID missionId, String aircraftId, long version, String manifest, java.time.Instant assignedAt) {
		if (!signingService.canSignDocuments()) return null;
		Map<String, Object> document = new java.util.LinkedHashMap<>();
		document.put("type", "asi.mission-assignment"); document.put("schemaVersion", 1);
		document.put("missionId", missionId.toString()); document.put("aircraftId", aircraftId); document.put("missionVersion", version);
		document.put("manifestSha256", sha256(manifest)); document.put("assignedAt", assignedAt.toString());
		document.put("expiresAt", assignedAt.plus(signingService.assignmentTtl()).toString());
		return signedView(signingService.signDocument(document));
	}

	/** Signed authorisation of a queued command for one aircraft. Aircraft must not act on an unsigned command. */
	private Map<String, Object> signedCommand(Map<String, Object> command, String aircraftId) {
		if (!signingService.canSignCommands()) return null;
		Map<String, Object> document = new java.util.LinkedHashMap<>();
		document.put("type", "asi.command"); document.put("schemaVersion", 1);
		document.put("commandId", String.valueOf(command.get("id"))); document.put("missionId", String.valueOf(command.get("missionId")));
		document.put("aircraftId", aircraftId); document.put("commandType", command.get("type")); document.put("priority", command.get("priority"));
		document.put("createdAt", command.get("createdAt")); document.put("expiresAt", command.get("expiresAt"));
		return signedView(signingService.signCommandDocument(document));
	}

	private static Map<String, Object> signedView(MissionSigningService.SignedDocument signed) {
		if (signed == null) return null;
		return Map.of("document", signed.json(), "signature", signed.signatureBase64(), "keyId", signed.keyId());
	}

	private Map<String, Object> evaluate(MissionDraftRequest draft) {
		List<Map<String, Object>> checks = new java.util.ArrayList<>();
		List<String> ids = draft.waypoints().stream().map(MissionDraftRequest.Waypoint::id).toList();
		List<String> configFailures = new java.util.ArrayList<>();
		if (draft.waypoints().size() < 2) configFailures.addAll(ids.isEmpty() ? List.of("route") : ids);
		if (!validPolygon(draft.polygon())) configFailures.add("survey-area");
		if (ids.stream().distinct().count() != ids.size()) configFailures.addAll(ids);
		double boundaryMeters = 0;
		for (int i = 0; i < draft.polygon().size(); i++) {
			MissionDraftRequest.Coordinate a = draft.polygon().get(i), b = draft.polygon().get((i + 1) % draft.polygon().size());
			boundaryMeters += distanceMeters(a.lat(), a.lng(), b.lat(), b.lng());
		}
		if (boundaryMeters > 200_000) configFailures.add("survey-area");
		if (!(draft.params().rfStartMHz() < draft.params().rfEndMHz())) configFailures.addAll(ids);
		for (MissionDraftRequest.Waypoint wp : draft.waypoints()) if (!(wp.rfStartMHz() < wp.rfEndMHz())) configFailures.add(wp.id());
		checks.add(check("config", "Mission configuration", configFailures.isEmpty() ? "passed" : "failed",
			configFailures.isEmpty() ? "Route, survey area, and RF bands are complete." : "A route, polygon, or increasing RF band is required.", configFailures.stream().distinct().toList()));
		List<Fence> fences = jdbc.query("SELECT fence_type, shape, geometry_json, max_altitude_m FROM geofences WHERE active=TRUE AND authoritative=TRUE AND fence_type IN ('authorized','restricted') ORDER BY id LIMIT 51",
			(rs, row) -> new Fence(rs.getString("fence_type"), rs.getString("shape"), readGeometry(rs.getString("geometry_json")), rs.getDouble("max_altitude_m")));
		List<Fence> authorized = fences.stream().filter(f -> f.type().equals("authorized")).toList();
		List<Fence> restricted = fences.stream().filter(f -> f.type().equals("restricted")).toList();
		List<String> airspaceFailures = new java.util.ArrayList<>();
		if (fences.size() > 50) {
			airspaceFailures.add("geofence-dataset");
		} else if (authorized.isEmpty()) {
			airspaceFailures.addAll(ids);
		} else {
			List<MissionDraftRequest.Coordinate> pointsToCheck = new java.util.ArrayList<>(draft.polygon());
			for (int i = 0; i < draft.polygon().size(); i++) {
				MissionDraftRequest.Coordinate start = draft.polygon().get(i), end = draft.polygon().get((i + 1) % draft.polygon().size());
				pointsToCheck.addAll(sampleSegment(start, end, 10.0));
			}
			for (int i = 1; i < draft.waypoints().size(); i++) {
				MissionDraftRequest.Waypoint previous = draft.waypoints().get(i - 1), next = draft.waypoints().get(i);
				pointsToCheck.addAll(sampleSegment(new MissionDraftRequest.Coordinate(previous.lat(), previous.lng()), new MissionDraftRequest.Coordinate(next.lat(), next.lng()), 10.0));
			}
			for (MissionDraftRequest.Coordinate point : pointsToCheck) {
				boolean insideAuthorized = authorized.stream().anyMatch(f -> contains(f, point));
				boolean insideRestricted = restricted.stream().anyMatch(f -> contains(f, point));
				if (!insideAuthorized || insideRestricted) { airspaceFailures.add("survey-area"); break; }
			}
			for (MissionDraftRequest.Waypoint wp : draft.waypoints()) {
				MissionDraftRequest.Coordinate point = new MissionDraftRequest.Coordinate(wp.lat(), wp.lng());
				boolean insideAuthorized = authorized.stream().anyMatch(f -> contains(f, point) && wp.altitude() <= f.maxAltitude());
				boolean insideRestricted = restricted.stream().anyMatch(f -> contains(f, point));
				if (!insideAuthorized || insideRestricted) airspaceFailures.add(wp.id());
			}
		}
		boolean airspaceOk = !authorized.isEmpty() && airspaceFailures.isEmpty();
		checks.add(check("airspace", "Authorized airspace", airspaceOk ? "passed" : "failed",
			fences.size() > 50 ? "Authoritative geofence set exceeds the supported 50 active shapes; narrow the trusted dataset." : authorized.isEmpty() ? "No authoritative active geofence dataset is configured." : airspaceOk ? "Waypoints and survey boundary meet configured airspace limits." : "Some waypoints or survey boundary vertices fail authoritative geofence rules.", airspaceFailures.stream().distinct().toList()));
		boolean signingReady = signingService.isConfigured();
		checks.add(check("signing", "Mission signature", signingReady ? "passed" : "failed",
			signingReady ? "Signing keys are configured." : "Mission signing keys are not configured.", List.of()));
		checks.add(check("endurance", "Aircraft endurance", "warning", "Not evaluated: no verified aircraft-specific endurance profile is configured.", List.of()));
		checks.add(check("rtl", "Return-to-launch reserve", "warning", "Not evaluated: aircraft battery capacity and reserve policy are unavailable.", List.of()));
		return Map.of("checks", checks, "valid", airspaceOk && signingReady && configFailures.isEmpty());
	}

	private List<MissionDraftRequest.Coordinate> sampleSegment(MissionDraftRequest.Coordinate start, MissionDraftRequest.Coordinate end, double spacingMeters) {
		double distance = distanceMeters(start.lat(), start.lng(), end.lat(), end.lng());
		if (distance > 200_000) return List.of(end);
		int steps = Math.max(1, (int) Math.ceil(distance / spacingMeters));
		List<MissionDraftRequest.Coordinate> samples = new java.util.ArrayList<>(steps);
		for (int step = 1; step < steps; step++) {
			double fraction = (double) step / steps;
			samples.add(new MissionDraftRequest.Coordinate(start.lat() + (end.lat() - start.lat()) * fraction, start.lng() + (end.lng() - start.lng()) * fraction));
		}
		return samples;
	}

	private boolean validPolygon(List<MissionDraftRequest.Coordinate> points) {
		if (points.size() < 3) return false;
		double area = 0;
		for (int i = 0; i < points.size(); i++) {
			MissionDraftRequest.Coordinate a = points.get(i), b = points.get((i + 1) % points.size());
			if (a.lat().equals(b.lat()) && a.lng().equals(b.lng())) return false;
			area += a.lng() * b.lat() - b.lng() * a.lat();
		}
		if (Math.abs(area) < 1.0e-10) return false;
		for (int i = 0; i < points.size(); i++) {
			int iNext = (i + 1) % points.size();
			for (int j = i + 1; j < points.size(); j++) {
				int jNext = (j + 1) % points.size();
				if (i == j || iNext == j || jNext == i) continue;
				if (segmentsIntersect(points.get(i), points.get(iNext), points.get(j), points.get(jNext))) return false;
			}
		}
		return true;
	}

	private boolean segmentsIntersect(MissionDraftRequest.Coordinate a, MissionDraftRequest.Coordinate b,
		MissionDraftRequest.Coordinate c, MissionDraftRequest.Coordinate d) {
		double abC = cross(a, b, c), abD = cross(a, b, d), cdA = cross(c, d, a), cdB = cross(c, d, b);
		if ((abC > 0) != (abD > 0) && (cdA > 0) != (cdB > 0)) return true;
		return (Math.abs(abC) < 1.0e-12 && onSegment(a, b, c)) || (Math.abs(abD) < 1.0e-12 && onSegment(a, b, d))
			|| (Math.abs(cdA) < 1.0e-12 && onSegment(c, d, a)) || (Math.abs(cdB) < 1.0e-12 && onSegment(c, d, b));
	}

	private boolean onSegment(MissionDraftRequest.Coordinate a, MissionDraftRequest.Coordinate b, MissionDraftRequest.Coordinate p) {
		return p.lng() >= Math.min(a.lng(), b.lng()) && p.lng() <= Math.max(a.lng(), b.lng())
			&& p.lat() >= Math.min(a.lat(), b.lat()) && p.lat() <= Math.max(a.lat(), b.lat());
	}

	private double cross(MissionDraftRequest.Coordinate a, MissionDraftRequest.Coordinate b, MissionDraftRequest.Coordinate c) {
		return (b.lng() - a.lng()) * (c.lat() - a.lat()) - (b.lat() - a.lat()) * (c.lng() - a.lng());
	}

	private Map<String, Object> check(String id, String label, String status, String detail, List<String> waypointIds) {
		return Map.of("id", id, "label", label, "status", status, "detail", detail, "waypointIds", waypointIds);
	}

	private Map<String, Object> readGeometry(String json) {
		try { return objectMapper.readValue(json, new TypeReference<Map<String, Object>>() { }); }
		catch (JsonProcessingException ex) { throw new IllegalStateException("Configured authoritative geofence is invalid.", ex); }
	}

	private boolean contains(Fence fence, MissionDraftRequest.Coordinate point) {
		Map<String, Object> geometry = fence.geometry();
		if (fence.shape().equals("circle")) {
				Map<?, ?> center = (Map<?, ?>) geometry.get("center");
				double lat = ((Number) center.get("lat")).doubleValue();
				double lng = ((Number) center.get("lng")).doubleValue();
				return distanceMeters(lat, lng, point.lat(), point.lng()) <= ((Number) geometry.get("radiusM")).doubleValue();
			}
		List<?> rawPoints = (List<?>) geometry.get("points");
		boolean inside = false;
		for (int i = 0, j = rawPoints.size() - 1; i < rawPoints.size(); j = i++) {
			Map<?, ?> a = (Map<?, ?>) rawPoints.get(i), b = (Map<?, ?>) rawPoints.get(j);
			double ax = ((Number) a.get("lng")).doubleValue(), ay = ((Number) a.get("lat")).doubleValue();
			double bx = ((Number) b.get("lng")).doubleValue(), by = ((Number) b.get("lat")).doubleValue();
			MissionDraftRequest.Coordinate pointA = new MissionDraftRequest.Coordinate(ay, ax), pointB = new MissionDraftRequest.Coordinate(by, bx);
			if (Math.abs(cross(pointA, pointB, point)) < 1.0e-12 && onSegment(pointA, pointB, point)) return true;
			if (((ay > point.lat()) != (by > point.lat())) && point.lng() < (bx - ax) * (point.lat() - ay) / (by - ay) + ax) inside = !inside;
		}
		return inside;
	}

	private double distanceMeters(double lat1, double lon1, double lat2, double lon2) {
		double p1 = Math.toRadians(lat1), p2 = Math.toRadians(lat2);
		double dp = p2 - p1, dl = Math.toRadians(lon2 - lon1);
		double a = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
		return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
	}

	private record Fence(String type, String shape, Map<String, Object> geometry, double maxAltitude) { }

	private Map<String, Object> responseFromRow(UUID id, String status, String payload, String validation, String aircraftId) {
		try {
			MissionDraftRequest draft = objectMapper.readValue(payload, MissionDraftRequest.class);
			Map<String, Object> response = new java.util.LinkedHashMap<>(missionResponse(id, status, draft, objectMapper.readValue(validation, new TypeReference<Map<String, Object>>() { })));
			if (aircraftId != null) response.put("assignedAircraft", aircraftId);
			return Map.copyOf(response);
		} catch (JsonProcessingException ex) { throw new IllegalStateException("Stored mission payload is invalid.", ex); }
	}

	private Map<String, Object> missionResponse(UUID id, String status, MissionDraftRequest request, Map<String, Object> validation) {
		return Map.of("id", id, "name", "Mission " + id.toString().substring(0, 8), "status", status,
			"polygon", request.polygon(), "waypoints", request.waypoints(), "params", request.params(), "validation", validation);
	}

	private UUID operatorId(Jwt jwt) {
		return UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
	}

	private String serialize(Object value) {
		try { return objectMapper.writeValueAsString(value); }
		catch (JsonProcessingException ex) { throw new IllegalStateException("Could not serialize mission data.", ex); }
	}

	private String sha256(String value) {
		try { return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8))); }
		catch (java.security.NoSuchAlgorithmException ex) { throw new IllegalStateException("SHA-256 is unavailable.", ex); }
	}
}
