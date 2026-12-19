package com.asi.asi_backend.telemetry;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.Map;
import java.util.List;
import java.util.UUID;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.Validator;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.core.Authentication;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import com.asi.asi_backend.realtime.TelemetrySocketHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;

@RestController
@RequestMapping("/api/v1/telemetry")
@Tag(name = "Telemetry", description = "Aircraft telemetry ingestion and mission data retrieval")
@SecurityRequirement(name = "OperatorBearer")
public class TelemetryController {
	private final JdbcTemplate jdbc;
	private final TelemetrySocketHandler socketHandler;
	private final Validator validator;
	private final com.asi.asi_backend.mission.MissionAccess access;
	public TelemetryController(JdbcTemplate jdbc, TelemetrySocketHandler socketHandler, Validator validator, com.asi.asi_backend.mission.MissionAccess access) {
		this.jdbc = jdbc; this.socketHandler = socketHandler; this.validator = validator; this.access = access;
	}

	@PostMapping("/ingest")
	@Operation(summary = "Ingest an aircraft telemetry batch", description = "Requires signed device authentication headers. Duplicate sequence records are ignored.")
	@SecurityRequirement(name = "AircraftId")
	@SecurityRequirement(name = "AircraftTimestamp")
	@SecurityRequirement(name = "AircraftSignature")
	@Transactional
	public Map<String, Object> ingest(@RequestBody TelemetryBatchRequest batch,
		Authentication authentication, HttpServletRequest request) {
		if (!validator.validate(batch).isEmpty()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
		String aircraftId = authentication.getName();
		if (aircraftId == null) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
		if (batch.missionId() != null) {
			Integer assigned = jdbc.queryForObject("SELECT COUNT(*) FROM mission_assignments WHERE mission_id=? AND aircraft_id=?", Integer.class, batch.missionId(), aircraftId);
			if (assigned == null || assigned == 0) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
		}
		Object verifiedDigest = request.getAttribute("verifiedPayloadSha256");
		if (!(verifiedDigest instanceof byte[] digest)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
		int telemetryInserted = 0, telemetryDuplicates = 0, rfInserted = 0, cameraInserted = 0;
		java.util.List<Map<String, Object>> acceptedTelemetry = new java.util.ArrayList<>();
		java.util.List<Map<String, Object>> acceptedRf = new java.util.ArrayList<>();
		java.util.List<Map<String, Object>> acceptedCamera = new java.util.ArrayList<>();
		java.util.List<Map<String, Object>> recordResults = new java.util.ArrayList<>();
		int recordIndex = 0;
		for (TelemetryBatchRequest.Telemetry item : batch.telemetry()) {
			String invalid = invalidReason(item);
			if (invalid != null) { recordResults.add(result("telemetry", recordIndex++, item == null ? null : item.seq(), "rejected", invalid)); continue; }
			if (item.t() > Instant.now().plusSeconds(300).toEpochMilli()) { recordResults.add(result("telemetry", recordIndex++, item.seq(), "rejected", "future_timestamp")); continue; }
			UUID missionScope = batch.missionId() == null ? new UUID(0, 0) : batch.missionId();
			int rows = jdbc.update("INSERT INTO telemetry_records (id,aircraft_id,mission_id,mission_scope,sequence_id,recorded_at,latitude,longitude,altitude_m,altitude_reference,heading_deg,speed_mps,battery_pct,voltage_v,compute_temp_c,lte_dbm,record_source,payload_sha256) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
				UUID.randomUUID(), aircraftId, batch.missionId(), missionScope, item.seq(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(item.t()), ZoneOffset.UTC), item.lat(), item.lng(), item.alt(), item.altitudeReference(), item.heading(), item.speed(), item.battery(), item.voltage(), item.tempC(), item.lteDbm(), item.source(), digest);
			recordResults.add(result("telemetry", recordIndex++, item.seq(), rows == 1 ? "accepted" : "duplicate", null));
			if (rows == 1) {
				telemetryInserted++;
				Map<String, Object> record = new java.util.LinkedHashMap<>();
				record.put("seq", item.seq()); record.put("t", item.t()); record.put("lat", item.lat()); record.put("lng", item.lng()); record.put("alt", item.alt()); record.put("altitudeReference", item.altitudeReference());
				record.put("heading", item.heading()); record.put("speed", item.speed()); record.put("battery", item.battery()); record.put("voltage", item.voltage());
				record.put("tempC", item.tempC()); record.put("lteDbm", item.lteDbm()); record.put("source", item.source()); acceptedTelemetry.add(record);
			} else telemetryDuplicates++;
		}
		recordIndex = 0;
		for (TelemetryBatchRequest.RadioDetection item : batch.rfDetections()) {
			String invalid = invalidReason(item);
			if (invalid != null) { recordResults.add(result("rfDetection", recordIndex++, item == null ? null : item.id(), "rejected", invalid)); continue; }
			if (item.t() > Instant.now().plusSeconds(300).toEpochMilli()) { recordResults.add(result("rfDetection", recordIndex++, item.id(), "rejected", "future_timestamp")); continue; }
			int inserted = jdbc.update("INSERT INTO rf_detections (id,aircraft_id,mission_id,sequence_id,frequency_mhz,signal_dbm,latitude,longitude,recorded_at,confidence,classification,review_status,payload_sha256) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (aircraft_id,id) DO NOTHING",
				item.id(), aircraftId, batch.missionId(), item.seq(), item.freqMHz(), item.dbm(), item.lat(), item.lng(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(item.t()), ZoneOffset.UTC), item.confidence(), item.classification(), "new", digest);
			recordResults.add(result("rfDetection", recordIndex++, item.id(), inserted == 1 ? "accepted" : "duplicate", null));
			if (inserted == 1) { rfInserted++; acceptedRf.add(Map.of("id", item.id(), "freqMHz", item.freqMHz(), "dbm", item.dbm(), "lat", item.lat(), "lng", item.lng(), "t", item.t(), "confidence", item.confidence(), "classification", item.classification(), "status", "new")); }
		}
		recordIndex = 0;
		for (TelemetryBatchRequest.VisualDetection item : batch.cameraDetections()) {
			String invalid = invalidReason(item);
			if (invalid != null) { recordResults.add(result("cameraDetection", recordIndex++, item == null ? null : item.id(), "rejected", invalid)); continue; }
			if (item.t() > Instant.now().plusSeconds(300).toEpochMilli()) { recordResults.add(result("cameraDetection", recordIndex++, item.id(), "rejected", "future_timestamp")); continue; }
			int inserted = jdbc.update("INSERT INTO camera_detections (id,aircraft_id,mission_id,sequence_id,label,confidence,latitude,longitude,recorded_at,payload_sha256) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (aircraft_id,id) DO NOTHING",
				item.id(), aircraftId, batch.missionId(), item.t(), item.label(), item.confidence(), item.lat(), item.lng(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(item.t()), ZoneOffset.UTC), digest);
			recordResults.add(result("cameraDetection", recordIndex++, item.id(), inserted == 1 ? "accepted" : "duplicate", null));
			if (inserted == 1) {
				cameraInserted++;
				Map<String, Object> camera = new java.util.LinkedHashMap<>();
				camera.put("id", item.id()); camera.put("mission", batch.missionId() == null ? null : batch.missionId().toString()); camera.put("label", item.label());
				camera.put("confidence", item.confidence()); camera.put("lat", item.lat()); camera.put("lng", item.lng()); camera.put("t", item.t());
				acceptedCamera.add(camera);
			}
		}
		List<Map<String, Object>> acceptedEvents = new java.util.ArrayList<>();
		recordIndex = 0;
		for (TelemetryBatchRequest.OperationalEvent event : batch.events() == null ? java.util.List.<TelemetryBatchRequest.OperationalEvent>of() : batch.events()) {
			String invalid = invalidReason(event);
			if (invalid != null) { recordResults.add(result("event", recordIndex++, event == null ? null : event.id(), "rejected", invalid)); continue; }
			if (event.t() > Instant.now().plusSeconds(300).toEpochMilli()) { recordResults.add(result("event", recordIndex++, event.id(), "rejected", "future_timestamp")); continue; }
			int inserted = jdbc.update("INSERT INTO mission_events (id,mission_id,occurred_at,level,event_text,source) VALUES (?,?,?,?,?,'aircraft') ON CONFLICT (id) DO NOTHING",
				event.id(), batch.missionId(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(event.t()), ZoneOffset.UTC), event.level(), event.text());
			recordResults.add(result("event", recordIndex++, event.id(), inserted == 1 ? "accepted" : "duplicate", null));
			if (inserted == 1 && batch.missionId() != null) acceptedEvents.add(Map.of("id", event.id(), "t", event.t(), "level", event.level(), "text", event.text()));
		}
		// The operator stream is scoped to missions (stream_events.mission_id is NOT NULL), so data recorded
		// without a mission (pre-assignment, between missions) is stored but not relayed live.
		if (batch.missionId() != null && (!acceptedTelemetry.isEmpty() || !acceptedRf.isEmpty() || !acceptedCamera.isEmpty() || !acceptedEvents.isEmpty())) {
			Map<String, Object> event = new java.util.LinkedHashMap<>();
			event.put("missionId", batch.missionId()); event.put("telemetry", acceptedTelemetry); event.put("rfDetections", acceptedRf);
			event.put("cameraDetections", acceptedCamera); event.put("events", acceptedEvents);
			TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
				@Override public void afterCommit() { socketHandler.publish(batch.missionId(), event); }
			});
		}
		return Map.of("accepted", true, "telemetryInserted", telemetryInserted, "duplicates", telemetryDuplicates,
			"rfInserted", rfInserted, "cameraInserted", cameraInserted, "records", recordResults);
	}

	@PostMapping("/missions/{missionId}/rf")
	@Operation(summary = "Record an operator-entered RF detection")
	@Transactional
	public Map<String, Object> recordRf(@PathVariable UUID missionId, @Valid @RequestBody ManualDetectionRequests.Radio item,
		@AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt, HttpServletRequest request) {
		ensureRecordableMission(missionId, jwt);
		if (item.t() > Instant.now().plusSeconds(300).toEpochMilli()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Detection time cannot be in the future.");
		UUID operator = com.asi.asi_backend.mission.MissionAccess.operatorId(jwt);
		String id = "operator-" + UUID.randomUUID();
		jdbc.update("INSERT INTO operator_rf_detections (id,mission_id,frequency_mhz,signal_dbm,latitude,longitude,recorded_at,confidence,classification,recorded_by) VALUES (?,?,?,?,?,?,?,?,?,?)",
			id, missionId, item.freqMHz(), item.dbm(), item.lat(), item.lng(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(item.t()), ZoneOffset.UTC), item.confidence(), item.classification().trim(), operator);
		auditManualDetection(operator, "rf.detection.recorded", "rf", id, missionId, request);
		Map<String, Object> liveDetection = Map.of("id", id, "freqMHz", item.freqMHz(), "dbm", item.dbm(), "lat", item.lat(), "lng", item.lng(), "t", item.t(), "confidence", item.confidence(), "classification", item.classification().trim(), "status", "new", "source", "operator");
		publishManualDetection(missionId, "rfDetections", liveDetection);
		return jdbc.query("SELECT d.id,d.frequency_mhz,d.signal_dbm,d.latitude,d.longitude,d.recorded_at,d.confidence,d.classification,d.review_status,d.reviewed_at,'operator' AS source,creator.username AS recorded_by,reviewer.username AS reviewer FROM operator_rf_detections d LEFT JOIN operators creator ON creator.id=d.recorded_by LEFT JOIN operators reviewer ON reviewer.id=d.reviewed_by WHERE d.id=?",
			(rs, row) -> rfView(rs), id).getFirst();
	}

	@PostMapping("/missions/{missionId}/camera")
	@Operation(summary = "Record an operator-entered camera detection")
	@Transactional
	public Map<String, Object> recordCamera(@PathVariable UUID missionId, @Valid @RequestBody ManualDetectionRequests.Camera item,
		@AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt, HttpServletRequest request) {
		ensureRecordableMission(missionId, jwt);
		if (item.t() > Instant.now().plusSeconds(300).toEpochMilli()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Detection time cannot be in the future.");
		UUID operator = com.asi.asi_backend.mission.MissionAccess.operatorId(jwt);
		String id = "operator-" + UUID.randomUUID();
		jdbc.update("INSERT INTO operator_camera_detections (id,mission_id,label,confidence,latitude,longitude,recorded_at,recorded_by) VALUES (?,?,?,?,?,?,?,?)",
			id, missionId, item.label(), item.confidence(), item.lat(), item.lng(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(item.t()), ZoneOffset.UTC), operator);
		auditManualDetection(operator, "camera.detection.recorded", "camera", id, missionId, request);
		Map<String, Object> liveDetection = Map.of("id", id, "mission", missionId.toString(), "label", item.label(), "confidence", item.confidence(), "lat", item.lat(), "lng", item.lng(), "t", item.t(), "source", "operator");
		publishManualDetection(missionId, "cameraDetections", liveDetection);
		return jdbc.query("SELECT d.id,d.label,d.confidence,d.latitude,d.longitude,d.recorded_at,d.mission_id,'operator' AS source,creator.username AS recorded_by FROM operator_camera_detections d LEFT JOIN operators creator ON creator.id=d.recorded_by WHERE d.id=?",
			(rs, row) -> cameraView(rs), id).getFirst();
	}

	private void auditManualDetection(UUID operator, String eventType, String detectionType, String id, UUID missionId, HttpServletRequest request) {
		jdbc.update("INSERT INTO audit_events (id,actor_id,event_type,subject_type,subject_id,outcome,correlation_id,details_json) VALUES (?,?,?,'mission',?,'success',?,?)",
			UUID.randomUUID(), operator, eventType, missionId.toString(), String.valueOf(request.getAttribute("correlationId")),
			"{\"missionId\":\"" + missionId + "\",\"detectionId\":\"" + id + "\",\"detectionType\":\"" + detectionType + "\",\"source\":\"operator\"}");
	}

	private void publishManualDetection(UUID missionId, String collection, Map<String, Object> detection) {
		Map<String, Object> event = new java.util.LinkedHashMap<>();
		event.put("missionId", missionId); event.put("telemetry", List.of()); event.put("events", List.of());
		event.put("rfDetections", collection.equals("rfDetections") ? List.of(detection) : List.of());
		event.put("cameraDetections", collection.equals("cameraDetections") ? List.of(detection) : List.of());
		TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
			@Override public void afterCommit() { socketHandler.publish(missionId, event); }
		});
	}

	private void ensureRecordableMission(UUID missionId, org.springframework.security.oauth2.jwt.Jwt jwt) {
		access.ensureReadable(missionId, jwt);
		Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=? AND status <> 'draft'", Integer.class, missionId);
		if (count == null || count == 0) throw new ResponseStatusException(HttpStatus.CONFLICT, "Detections can only be recorded for a submitted mission.");
	}

	private String invalidReason(Object value) {
		if (value == null) return "null_record";
		var violations = validator.validate(value);
		if (violations.isEmpty()) return null;
		return "invalid_" + violations.iterator().next().getPropertyPath().toString();
	}

	private Map<String, Object> result(String type, int index, Object id, String status, String reason) {
		Map<String, Object> value = new java.util.LinkedHashMap<>(); value.put("type", type); value.put("index", index);
		if (id != null) value.put("id", id); value.put("status", status); if (reason != null) value.put("reason", reason); return value;
	}

	@GetMapping("/missions/{missionId}")
	@Operation(summary = "Get mission flight telemetry")
	public java.util.List<Map<String, Object>> missionTelemetry(@PathVariable UUID missionId, @AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt) {
		access.ensureReadable(missionId, jwt);
		return jdbc.query("SELECT sequence_id,recorded_at,latitude,longitude,altitude_m,altitude_reference,heading_deg,speed_mps,battery_pct,voltage_v,compute_temp_c,lte_dbm,record_source FROM telemetry_records WHERE mission_id=? ORDER BY recorded_at,sequence_id LIMIT 10000",
			(rs, row) -> {
				Map<String, Object> value = new java.util.LinkedHashMap<>();
				value.put("seq", rs.getLong("sequence_id")); value.put("t", rs.getTimestamp("recorded_at").toInstant().toEpochMilli());
				value.put("lat", rs.getDouble("latitude")); value.put("lng", rs.getDouble("longitude")); value.put("alt", rs.getDouble("altitude_m")); value.put("altitudeReference", rs.getString("altitude_reference"));
				value.put("heading", rs.getObject("heading_deg")); value.put("speed", rs.getObject("speed_mps")); value.put("battery", rs.getObject("battery_pct"));
				value.put("voltage", rs.getObject("voltage_v")); value.put("tempC", rs.getObject("compute_temp_c")); value.put("lteDbm", rs.getObject("lte_dbm"));
				value.put("source", rs.getString("record_source")); return value;
			}, missionId);
	}

	@GetMapping("/missions/{missionId}/rf")
	@Operation(summary = "Get mission radio frequency detections")
	public java.util.List<Map<String, Object>> rf(@PathVariable UUID missionId, @AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt) {
		access.ensureReadable(missionId, jwt);
		return jdbc.query("SELECT * FROM (SELECT d.id,d.frequency_mhz,d.signal_dbm,d.latitude,d.longitude,d.recorded_at,d.confidence,d.classification,d.review_status,d.reviewed_at,'aircraft' AS source,NULL::varchar AS recorded_by,o.username AS reviewer FROM rf_detections d LEFT JOIN operators o ON o.id=d.reviewed_by WHERE d.mission_id=? UNION ALL SELECT d.id,d.frequency_mhz,d.signal_dbm,d.latitude,d.longitude,d.recorded_at,d.confidence,d.classification,d.review_status,d.reviewed_at,'operator' AS source,creator.username AS recorded_by,reviewer.username AS reviewer FROM operator_rf_detections d LEFT JOIN operators creator ON creator.id=d.recorded_by LEFT JOIN operators reviewer ON reviewer.id=d.reviewed_by WHERE d.mission_id=?) detections ORDER BY recorded_at,id LIMIT 10000",
			(rs, row) -> rfView(rs), missionId, missionId);
	}

	@PostMapping("/missions/{missionId}/rf/{detectionId}/review")
	@Operation(summary = "Mark an RF detection as reviewed",
		description = "Records that an operator has reviewed the detection, with who and when. The aircraft's classification and confidence are not changed. Repeating the call keeps the first review.")
	@Transactional
	public Map<String, Object> review(@PathVariable UUID missionId, @PathVariable String detectionId,
		@AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt, HttpServletRequest request) {
		access.ensureReadable(missionId, jwt);
		UUID reviewer = com.asi.asi_backend.mission.MissionAccess.operatorId(jwt);
		Integer manual = jdbc.queryForObject("SELECT COUNT(*) FROM operator_rf_detections WHERE mission_id=? AND id=?", Integer.class, missionId, detectionId);
		Integer aircraft = jdbc.queryForObject("SELECT COUNT(*) FROM rf_detections WHERE mission_id=? AND id=?", Integer.class, missionId, detectionId);
		if ((manual == null || manual == 0) && (aircraft == null || aircraft == 0)) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
		if (manual != null && manual > 0 && aircraft != null && aircraft > 0) throw new ResponseStatusException(HttpStatus.CONFLICT, "Detection id is ambiguous within this mission.");
		int changed = manual != null && manual > 0
			? jdbc.update("UPDATE operator_rf_detections SET review_status='reviewed',reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE mission_id=? AND id=? AND review_status='new'", reviewer, missionId, detectionId)
			: jdbc.update("UPDATE rf_detections SET review_status='reviewed',reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE mission_id=? AND id=? AND review_status='new'", reviewer, missionId, detectionId);
		if (changed == 1) {
			jdbc.update("INSERT INTO audit_events (id,actor_id,event_type,subject_type,subject_id,outcome,correlation_id,details_json) VALUES (?,?, 'rf.detection.reviewed','rf_detection',?,'success',?,?)",
				UUID.randomUUID(), reviewer, detectionId, String.valueOf(request.getAttribute("correlationId")), "{\"missionId\":\"" + missionId + "\"}");
		}
		return jdbc.query("SELECT * FROM (SELECT d.id,d.frequency_mhz,d.signal_dbm,d.latitude,d.longitude,d.recorded_at,d.confidence,d.classification,d.review_status,d.reviewed_at,'aircraft' AS source,NULL::varchar AS recorded_by,o.username AS reviewer FROM rf_detections d LEFT JOIN operators o ON o.id=d.reviewed_by WHERE d.mission_id=? AND d.id=? UNION ALL SELECT d.id,d.frequency_mhz,d.signal_dbm,d.latitude,d.longitude,d.recorded_at,d.confidence,d.classification,d.review_status,d.reviewed_at,'operator' AS source,creator.username AS recorded_by,reviewer.username AS reviewer FROM operator_rf_detections d LEFT JOIN operators creator ON creator.id=d.recorded_by LEFT JOIN operators reviewer ON reviewer.id=d.reviewed_by WHERE d.mission_id=? AND d.id=?) detections LIMIT 1",
			(rs, row) -> rfView(rs), missionId, detectionId, missionId, detectionId).getFirst();
	}

	private static Map<String, Object> rfView(java.sql.ResultSet rs) throws java.sql.SQLException {
		Map<String, Object> value = new java.util.LinkedHashMap<>();
		value.put("id", rs.getString("id")); value.put("freqMHz", rs.getDouble("frequency_mhz")); value.put("dbm", rs.getDouble("signal_dbm"));
		value.put("lat", rs.getDouble("latitude")); value.put("lng", rs.getDouble("longitude")); value.put("t", rs.getTimestamp("recorded_at").toInstant().toEpochMilli());
		value.put("confidence", rs.getDouble("confidence")); value.put("classification", rs.getString("classification")); value.put("status", rs.getString("review_status"));
		value.put("source", rs.getString("source")); value.put("recordedBy", rs.getString("recorded_by"));
		java.sql.Timestamp reviewedAt = rs.getTimestamp("reviewed_at");
		if (reviewedAt != null) { value.put("reviewedAt", reviewedAt.toInstant().toString()); value.put("reviewedBy", rs.getString("reviewer")); }
		return value;
	}

	@GetMapping("/missions/{missionId}/camera")
	@Operation(summary = "Get mission camera detections")
	public java.util.List<Map<String, Object>> camera(@PathVariable UUID missionId, @AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt) {
		access.ensureReadable(missionId, jwt);
		return jdbc.query("SELECT * FROM (SELECT id,label,confidence,latitude,longitude,recorded_at,mission_id,'aircraft' AS source,NULL::varchar AS recorded_by FROM camera_detections WHERE mission_id=? UNION ALL SELECT d.id,d.label,d.confidence,d.latitude,d.longitude,d.recorded_at,d.mission_id,'operator' AS source,o.username AS recorded_by FROM operator_camera_detections d LEFT JOIN operators o ON o.id=d.recorded_by WHERE d.mission_id=?) detections ORDER BY recorded_at,id LIMIT 10000",
			(rs, row) -> cameraView(rs), missionId, missionId);
	}

	private static Map<String, Object> cameraView(java.sql.ResultSet rs) throws java.sql.SQLException {
		Map<String, Object> value = new java.util.LinkedHashMap<>();
		value.put("id", rs.getString("id")); value.put("label", rs.getString("label")); value.put("confidence", rs.getDouble("confidence"));
		value.put("lat", rs.getDouble("latitude")); value.put("lng", rs.getDouble("longitude")); value.put("t", rs.getTimestamp("recorded_at").toInstant().toEpochMilli());
		value.put("mission", rs.getString("mission_id")); value.put("source", rs.getString("source")); value.put("recordedBy", rs.getString("recorded_by"));
		return value;
	}

	@GetMapping("/missions/{missionId}/events")
	@Operation(summary = "Get mission events")
	public java.util.List<Map<String, Object>> events(@PathVariable UUID missionId, @AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt) {
		access.ensureReadable(missionId, jwt);
		return jdbc.query("SELECT id,occurred_at,level,event_text FROM mission_events WHERE mission_id=? ORDER BY occurred_at,id LIMIT 1000",
			(rs, row) -> Map.of("id", rs.getObject("id", UUID.class).getMostSignificantBits() & Long.MAX_VALUE, "t", rs.getTimestamp("occurred_at").toInstant().toEpochMilli(), "level", rs.getString("level"), "text", rs.getString("event_text")), missionId);
	}


}
