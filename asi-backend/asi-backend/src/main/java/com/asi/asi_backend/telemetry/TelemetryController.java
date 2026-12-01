package com.asi.asi_backend.telemetry;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.Map;
import java.util.UUID;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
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
	public TelemetryController(JdbcTemplate jdbc, TelemetrySocketHandler socketHandler) { this.jdbc = jdbc; this.socketHandler = socketHandler; }

	@PostMapping("/ingest")
	@Operation(summary = "Ingest an aircraft telemetry batch", description = "Requires signed device authentication headers. Duplicate sequence records are ignored.")
	@SecurityRequirement(name = "AircraftId")
	@SecurityRequirement(name = "AircraftTimestamp")
	@SecurityRequirement(name = "AircraftSignature")
	@Transactional
	public Map<String, Object> ingest(@Valid @RequestBody TelemetryBatchRequest batch,
		Authentication authentication, HttpServletRequest request) {
		String aircraftId = authentication.getName();
		if (aircraftId == null) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
		Integer assigned = jdbc.queryForObject("SELECT COUNT(*) FROM mission_assignments WHERE mission_id=? AND aircraft_id=?", Integer.class, batch.missionId(), aircraftId);
		if (assigned == null || assigned == 0) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
		Object verifiedDigest = request.getAttribute("verifiedPayloadSha256");
		if (!(verifiedDigest instanceof byte[] digest)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
		int telemetryInserted = 0, telemetryDuplicates = 0, rfInserted = 0, cameraInserted = 0;
		java.util.List<Map<String, Object>> acceptedTelemetry = new java.util.ArrayList<>();
		java.util.List<Map<String, Object>> acceptedRf = new java.util.ArrayList<>();
		java.util.List<Map<String, Object>> acceptedCamera = new java.util.ArrayList<>();
		for (TelemetryBatchRequest.Telemetry item : batch.telemetry()) {
			if (item.t() > Instant.now().plusSeconds(300).toEpochMilli()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
			int rows = jdbc.update("INSERT INTO telemetry_records (id,aircraft_id,mission_id,sequence_id,recorded_at,latitude,longitude,altitude_m,heading_deg,speed_mps,battery_pct,voltage_v,compute_temp_c,lte_dbm,record_source,payload_sha256) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (aircraft_id,mission_id,sequence_id) DO NOTHING",
				UUID.randomUUID(), aircraftId, batch.missionId(), item.seq(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(item.t()), ZoneOffset.UTC), item.lat(), item.lng(), item.alt(), item.heading(), item.speed(), item.battery(), item.voltage(), item.tempC(), item.lteDbm(), item.source(), digest);
			if (rows == 1) {
				telemetryInserted++;
				Map<String, Object> record = new java.util.LinkedHashMap<>();
				record.put("seq", item.seq()); record.put("t", item.t()); record.put("lat", item.lat()); record.put("lng", item.lng()); record.put("alt", item.alt());
				record.put("heading", item.heading()); record.put("speed", item.speed()); record.put("battery", item.battery()); record.put("voltage", item.voltage());
				record.put("tempC", item.tempC()); record.put("lteDbm", item.lteDbm()); record.put("source", item.source()); acceptedTelemetry.add(record);
			} else telemetryDuplicates++;
		}
		for (TelemetryBatchRequest.RadioDetection item : batch.rfDetections()) {
			if (item.t() > Instant.now().plusSeconds(300).toEpochMilli()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
			int inserted = jdbc.update("INSERT INTO rf_detections (id,aircraft_id,mission_id,sequence_id,frequency_mhz,signal_dbm,latitude,longitude,recorded_at,confidence,classification,review_status,payload_sha256) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (aircraft_id,id) DO NOTHING",
				item.id(), aircraftId, batch.missionId(), item.seq(), item.freqMHz(), item.dbm(), item.lat(), item.lng(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(item.t()), ZoneOffset.UTC), item.confidence(), item.classification(), "new", digest);
			if (inserted == 1) { rfInserted++; acceptedRf.add(Map.of("id", item.id(), "freqMHz", item.freqMHz(), "dbm", item.dbm(), "lat", item.lat(), "lng", item.lng(), "t", item.t(), "confidence", item.confidence(), "classification", item.classification(), "status", "new")); }
		}
		for (TelemetryBatchRequest.VisualDetection item : batch.cameraDetections()) {
			if (item.t() > Instant.now().plusSeconds(300).toEpochMilli()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
			int inserted = jdbc.update("INSERT INTO camera_detections (id,aircraft_id,mission_id,sequence_id,label,confidence,latitude,longitude,recorded_at,payload_sha256) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (aircraft_id,id) DO NOTHING",
				item.id(), aircraftId, batch.missionId(), item.t(), item.label(), item.confidence(), item.lat(), item.lng(), OffsetDateTime.ofInstant(Instant.ofEpochMilli(item.t()), ZoneOffset.UTC), digest);
			if (inserted == 1) { cameraInserted++; acceptedCamera.add(Map.of("id", item.id(), "mission", batch.missionId().toString(), "label", item.label(), "confidence", item.confidence(), "lat", item.lat(), "lng", item.lng(), "t", item.t())); }
		}
		if (!acceptedTelemetry.isEmpty() || !acceptedRf.isEmpty() || !acceptedCamera.isEmpty()) {
			Map<String, Object> event = Map.of("missionId", batch.missionId(), "telemetry", acceptedTelemetry, "rfDetections", acceptedRf, "cameraDetections", acceptedCamera);
			TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
				@Override public void afterCommit() { socketHandler.publish(batch.missionId(), event); }
			});
		}
		return Map.of("accepted", true, "telemetryInserted", telemetryInserted, "duplicates", telemetryDuplicates,
			"rfInserted", rfInserted, "cameraInserted", cameraInserted);
	}

	@GetMapping("/missions/{missionId}")
	@Operation(summary = "Get mission flight telemetry")
	public java.util.List<Map<String, Object>> missionTelemetry(@PathVariable UUID missionId, @AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt) {
		UUID owner = UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
		ensureOwner(missionId, owner);
		return jdbc.query("SELECT sequence_id,recorded_at,latitude,longitude,altitude_m,heading_deg,speed_mps,battery_pct,voltage_v,compute_temp_c,lte_dbm,record_source FROM telemetry_records WHERE mission_id=? ORDER BY recorded_at,sequence_id LIMIT 10000",
			(rs, row) -> {
				Map<String, Object> value = new java.util.LinkedHashMap<>();
				value.put("seq", rs.getLong("sequence_id")); value.put("t", rs.getTimestamp("recorded_at").toInstant().toEpochMilli());
				value.put("lat", rs.getDouble("latitude")); value.put("lng", rs.getDouble("longitude")); value.put("alt", rs.getDouble("altitude_m"));
				value.put("heading", rs.getDouble("heading_deg")); value.put("speed", rs.getDouble("speed_mps")); value.put("battery", rs.getDouble("battery_pct"));
				value.put("voltage", rs.getDouble("voltage_v")); value.put("tempC", rs.getDouble("compute_temp_c")); value.put("lteDbm", rs.getObject("lte_dbm"));
				value.put("source", rs.getString("record_source")); return value;
			}, missionId);
	}

	@GetMapping("/missions/{missionId}/rf")
	@Operation(summary = "Get mission radio frequency detections")
	public java.util.List<Map<String, Object>> rf(@PathVariable UUID missionId, @AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt) {
		UUID owner = UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8)); ensureOwner(missionId, owner);
		return jdbc.query("SELECT id,frequency_mhz,signal_dbm,latitude,longitude,recorded_at,confidence,classification,review_status FROM rf_detections WHERE mission_id=? ORDER BY recorded_at,id LIMIT 10000",
			(rs, row) -> Map.of("id", rs.getString("id"), "freqMHz", rs.getDouble("frequency_mhz"), "dbm", rs.getDouble("signal_dbm"), "lat", rs.getDouble("latitude"), "lng", rs.getDouble("longitude"), "t", rs.getTimestamp("recorded_at").toInstant().toEpochMilli(), "confidence", rs.getDouble("confidence"), "classification", rs.getString("classification"), "status", rs.getString("review_status")), missionId);
	}

	@GetMapping("/missions/{missionId}/camera")
	@Operation(summary = "Get mission camera detections")
	public java.util.List<Map<String, Object>> camera(@PathVariable UUID missionId, @AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt) {
		UUID owner = UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8)); ensureOwner(missionId, owner);
		return jdbc.query("SELECT id,label,confidence,latitude,longitude,recorded_at FROM camera_detections WHERE mission_id=? ORDER BY recorded_at,id LIMIT 10000",
			(rs, row) -> Map.of("id", rs.getString("id"), "label", rs.getString("label"), "confidence", rs.getDouble("confidence"), "lat", rs.getDouble("latitude"), "lng", rs.getDouble("longitude"), "t", rs.getTimestamp("recorded_at").toInstant().toEpochMilli(), "mission", missionId.toString()), missionId);
	}

	@GetMapping("/missions/{missionId}/events")
	@Operation(summary = "Get mission events")
	public java.util.List<Map<String, Object>> events(@PathVariable UUID missionId, @AuthenticationPrincipal org.springframework.security.oauth2.jwt.Jwt jwt) {
		UUID owner = UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8)); ensureOwner(missionId, owner);
		return jdbc.query("SELECT id,occurred_at,level,event_text FROM mission_events WHERE mission_id=? ORDER BY occurred_at,id LIMIT 1000",
			(rs, row) -> Map.of("id", rs.getObject("id", UUID.class).getMostSignificantBits() & Long.MAX_VALUE, "t", rs.getTimestamp("occurred_at").toInstant().toEpochMilli(), "level", rs.getString("level"), "text", rs.getString("event_text")), missionId);
	}

	private void ensureOwner(UUID missionId, UUID owner) {
		Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=? AND owner_id=?", Integer.class, missionId, owner);
		if (count == null || count == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
	}

}
