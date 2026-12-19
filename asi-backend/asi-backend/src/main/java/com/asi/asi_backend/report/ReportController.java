package com.asi.asi_backend.report;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.pdmodel.PDPageContentStream;
import org.apache.pdfbox.pdmodel.common.PDRectangle;
import org.apache.pdfbox.pdmodel.font.PDType1Font;
import org.apache.pdfbox.pdmodel.font.Standard14Fonts;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import io.swagger.v3.oas.annotations.security.SecurityRequirement;

@RestController
@RequestMapping("/api/v1/reports")
@Tag(name = "Reports", description = "Mission compliance reports and exports")
@SecurityRequirement(name = "OperatorBearer")
public class ReportController {
	private final JdbcTemplate jdbc;
	private final ObjectMapper mapper;
	private final ReportIntegrityService integrityService;

	public ReportController(JdbcTemplate jdbc, ObjectMapper mapper, ReportIntegrityService integrityService) { this.jdbc = jdbc; this.mapper = mapper; this.integrityService = integrityService; }

	@GetMapping("/{missionId}")
	@Operation(summary = "Get a mission compliance report")
	public Map<String, Object> get(@PathVariable UUID missionId, @AuthenticationPrincipal Jwt jwt) { return report(missionId, ownerId(jwt)); }

	@PostMapping("/{missionId}/export")
	@Operation(summary = "Export a mission report", description = "Set format to json, csv, or pdf. Returns an attachment in the selected format.")
	@Transactional
	public ResponseEntity<byte[]> export(@PathVariable UUID missionId, @RequestParam String format,
		@AuthenticationPrincipal Jwt jwt, HttpServletRequest request) {
		if (!List.of("pdf", "csv", "json").contains(format)) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
		Map<String, Object> content = report(missionId, ownerId(jwt));
		if (!integrityService.ready()) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
		byte[] bytes; MediaType mediaType; String extension;
		try {
			switch (format) {
				case "json" -> { bytes = mapper.writeValueAsBytes(content); mediaType = MediaType.APPLICATION_JSON; extension = "json"; }
				case "csv" -> { bytes = csv(content).getBytes(StandardCharsets.UTF_8); mediaType = new MediaType("text", "csv", StandardCharsets.UTF_8); extension = "csv"; }
				case "pdf" -> { bytes = pdf(content); mediaType = MediaType.APPLICATION_PDF; extension = "pdf"; }
				default -> throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
			}
		} catch (java.io.IOException ex) { throw new IllegalStateException("Report export failed.", ex); }
		UUID actor = ownerId(jwt);
		jdbc.update("INSERT INTO audit_events (id,actor_id,event_type,subject_type,subject_id,outcome,correlation_id,details_json) VALUES (?,?, 'report.exported','mission',?,'success',?,?)",
			UUID.randomUUID(), actor, missionId.toString(), String.valueOf(request.getAttribute("correlationId")), "{\"format\":\"" + format + "\"}");
		return ResponseEntity.ok().contentType(mediaType).header(HttpHeaders.CONTENT_DISPOSITION,
			"attachment; filename=mission-" + missionId + "." + extension).body(bytes);
	}

	private Map<String, Object> report(UUID missionId, UUID owner) {
		List<Map<String, Object>> missionRows = jdbc.query("SELECT id,name,status,validation_json,manifest_json,manifest_signature,manifest_hmac,signature_key_id,geofence_version,created_at,submitted_at,completed_at FROM missions WHERE id=? AND (owner_id=? OR ?)",
			(rs, row) -> {
				Map<String, Object> data = new LinkedHashMap<>(); data.put("id", rs.getObject("id", UUID.class)); data.put("name", rs.getString("name"));
				data.put("status", rs.getString("status")); data.put("validation", readJson(rs.getString("validation_json")));
				data.put("manifest", rs.getString("manifest_json")); data.put("signature", base64(rs.getBytes("manifest_signature")));
				data.put("hmac", base64(rs.getBytes("manifest_hmac"))); data.put("keyId", rs.getString("signature_key_id"));
				data.put("geofenceVersion", rs.getString("geofence_version")); data.put("createdAt", rs.getTimestamp("created_at").toInstant().toString());
				data.put("submittedAt", instant(rs.getTimestamp("submitted_at"))); data.put("completedAt", instant(rs.getTimestamp("completed_at"))); return data;
			}, missionId, owner, com.asi.asi_backend.mission.MissionAccess.canViewAll());
		if (missionRows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
		List<Map<String, Object>> telemetry = jdbc.query("SELECT sequence_id,recorded_at,latitude,longitude,altitude_m,heading_deg,speed_mps,battery_pct,voltage_v,compute_temp_c,lte_dbm,record_source FROM telemetry_records WHERE mission_id=? ORDER BY recorded_at,sequence_id LIMIT 10000",
			(rs, row) -> row("type", "telemetry", "seq", rs.getLong("sequence_id"), "t", rs.getTimestamp("recorded_at").toInstant().toString(), "lat", rs.getDouble("latitude"), "lng", rs.getDouble("longitude"), "alt", rs.getDouble("altitude_m"), "heading", rs.getDouble("heading_deg"), "speed", rs.getDouble("speed_mps"), "battery", rs.getDouble("battery_pct"), "voltage", rs.getDouble("voltage_v"), "tempC", rs.getDouble("compute_temp_c"), "lteDbm", rs.getObject("lte_dbm"), "source", rs.getString("record_source")), missionId);
		List<Map<String, Object>> radio = jdbc.query("SELECT * FROM (SELECT d.id,d.sequence_id,d.frequency_mhz,d.signal_dbm,d.latitude,d.longitude,d.recorded_at,d.confidence,d.classification,d.review_status,'aircraft' AS source,NULL::varchar AS recorded_by FROM rf_detections d WHERE d.mission_id=? UNION ALL SELECT d.id,NULL::bigint,d.frequency_mhz,d.signal_dbm,d.latitude,d.longitude,d.recorded_at,d.confidence,d.classification,d.review_status,'operator' AS source,o.username AS recorded_by FROM operator_rf_detections d LEFT JOIN operators o ON o.id=d.recorded_by WHERE d.mission_id=?) detections ORDER BY recorded_at,id LIMIT 10000",
			(rs, row) -> row("type", "rf", "id", rs.getString("id"), "seq", rs.getObject("sequence_id"), "freqMHz", rs.getDouble("frequency_mhz"), "dbm", rs.getDouble("signal_dbm"), "lat", rs.getDouble("latitude"), "lng", rs.getDouble("longitude"), "t", rs.getTimestamp("recorded_at").toInstant().toString(), "confidence", rs.getDouble("confidence"), "classification", rs.getString("classification"), "status", rs.getString("review_status"), "source", rs.getString("source"), "recordedBy", rs.getString("recorded_by")), missionId, missionId);
		List<Map<String, Object>> camera = jdbc.query("SELECT * FROM (SELECT id,sequence_id,label,confidence,latitude,longitude,recorded_at,'aircraft' AS source,NULL::varchar AS recorded_by FROM camera_detections WHERE mission_id=? UNION ALL SELECT d.id,NULL::bigint,d.label,d.confidence,d.latitude,d.longitude,d.recorded_at,'operator' AS source,o.username AS recorded_by FROM operator_camera_detections d LEFT JOIN operators o ON o.id=d.recorded_by WHERE d.mission_id=?) detections ORDER BY recorded_at,id LIMIT 10000",
			(rs, row) -> row("type", "camera", "id", rs.getString("id"), "seq", rs.getObject("sequence_id"), "label", rs.getString("label"), "confidence", rs.getDouble("confidence"), "lat", rs.getDouble("latitude"), "lng", rs.getDouble("longitude"), "t", rs.getTimestamp("recorded_at").toInstant().toString(), "source", rs.getString("source"), "recordedBy", rs.getString("recorded_by")), missionId, missionId);
		List<Map<String, Object>> events = jdbc.query("SELECT occurred_at,level,event_text,source FROM mission_events WHERE mission_id=? ORDER BY occurred_at,id LIMIT 10000",
			(rs, row) -> row("t", rs.getTimestamp("occurred_at").toInstant().toString(), "level", rs.getString("level"), "text", rs.getString("event_text"), "source", rs.getString("source")), missionId);
		List<Map<String, Object>> compliance = jdbc.query("SELECT event_type,outcome,details_json,occurred_at FROM audit_events WHERE subject_type='mission' AND subject_id=? ORDER BY occurred_at DESC LIMIT 1000",
			(rs, row) -> row("event", rs.getString("event_type"), "outcome", rs.getString("outcome"), "details", readJson(rs.getString("details_json")), "t", rs.getTimestamp("occurred_at").toInstant().toString()), missionId.toString());
		Map<String, Object> result = new LinkedHashMap<>();
		result.put("mission", missionRows.getFirst()); result.put("trajectory", telemetry); result.put("rfDetections", radio);
		result.put("cameraDetections", camera); result.put("events", events); result.put("complianceLog", compliance);
		result.put("integrity", integrityService.ready() ? Map.of("algorithm", "HmacSHA256", "keyId", "report-hmac-v1", "value", integrityService.sign(result)) : Map.of("status", "unavailable"));
		return result;
	}

	private String csv(Map<String, Object> report) {
		StringBuilder csv = new StringBuilder("recordType,timestamp,sequence,latitude,longitude,altitude,heading,speed,battery,voltage,tempC,lteDbm,frequencyMHz,signalDbm,confidence,label,classification,status,detail,dataSource,recordedBy\r\n");
		appendCsvRows(csv, (List<Map<String, Object>>) report.get("trajectory"), new String[]{"type", "t", "seq", "lat", "lng", "alt", "heading", "speed", "battery", "voltage", "tempC", "lteDbm", null, null, null, null, null, null, null, "source"});
		appendCsvRows(csv, (List<Map<String, Object>>) report.get("rfDetections"), new String[]{"type", "t", "seq", "lat", "lng", null, null, null, null, null, null, null, "freqMHz", "dbm", "confidence", null, "classification", "status", null, "source", "recordedBy"});
		appendCsvRows(csv, (List<Map<String, Object>>) report.get("cameraDetections"), new String[]{"type", "t", "seq", "lat", "lng", null, null, null, null, null, null, null, null, null, "confidence", "label", null, null, null, "source", "recordedBy"});
		appendCsvRows(csv, (List<Map<String, Object>>) report.get("events"), new String[]{"source", "t", null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, "level", "text"});
		Map<?, ?> integrity = (Map<?, ?>) report.get("integrity");
		Object integrityValue = integrity.get("value");
		csv.append("integrity").append(",".repeat(20)).append(csvCell("HmacSHA256:" + (integrityValue == null ? "unavailable" : integrityValue), false)).append("\r\n");
		return csv.toString();
	}

	private void appendCsvRows(StringBuilder out, List<Map<String, Object>> rows, String[] keys) {
		for (Map<String, Object> row : rows) {
			for (int i = 0; i < 21; i++) {
				if (i > 0) out.append(','); String key = i < keys.length ? keys[i] : null; Object value = key == null ? "" : row.get(key);
				out.append(csvCell(value == null ? "" : String.valueOf(value), value instanceof Number));
			}
			out.append("\r\n");
		}
	}

	private String csvCell(String value, boolean numeric) {
		String safe = value.replace("\r", " ").replace("\n", " ");
		if (!numeric && !safe.isEmpty() && "=+-@\t".indexOf(safe.charAt(0)) >= 0) safe = "'" + safe;
		return "\"" + safe.replace("\"", "\"\"") + "\"";
	}

	private byte[] pdf(Map<String, Object> report) throws java.io.IOException {
		ByteArrayOutputStream output = new ByteArrayOutputStream();
		try (PDDocument document = new PDDocument()) {
			PDType1Font font = new PDType1Font(Standard14Fonts.FontName.HELVETICA);
			PDPage page = new PDPage(PDRectangle.LETTER); document.addPage(page);
			PDPageContentStream stream = new PDPageContentStream(document, page); float y = 740;
			List<String> lines = new ArrayList<>();
			Map<?, ?> mission = (Map<?, ?>) report.get("mission");
			lines.add("ASI-AIHS Mission Compliance Report"); lines.add("Mission: " + mission.get("id")); lines.add("Name: " + mission.get("name")); lines.add("Status: " + mission.get("status"));
			lines.add("Created (UTC): " + mission.get("createdAt")); lines.add("Submitted (UTC): " + mission.get("submittedAt"));
			lines.add("Signature key: " + mission.get("keyId")); lines.add("Geofence dataset: " + mission.get("geofenceVersion"));
		lines.add("Report HMAC: " + ((Map<?, ?>) report.get("integrity")).get("value"));
			lines.add("Telemetry records: " + ((List<?>) report.get("trajectory")).size()); lines.add("RF detections: " + ((List<?>) report.get("rfDetections")).size());
			lines.add("Camera detections: " + ((List<?>) report.get("cameraDetections")).size()); lines.add("Audit entries: " + ((List<?>) report.get("complianceLog")).size()); lines.add("");
			lines.add("Mission events:");
			for (Map<?, ?> event : (List<Map<?, ?>>) report.get("events")) lines.add(event.get("t") + " [" + event.get("level") + "] " + event.get("text"));
		for (Map<?, ?> event : (List<Map<?, ?>>) report.get("complianceLog")) lines.add("Audit: " + event.get("t") + " " + event.get("event") + " " + event.get("outcome"));
		lines.add(""); lines.add("Trajectory (first 500 points):");
		int pointCount = 0;
		for (Map<?, ?> point : (List<Map<?, ?>>) report.get("trajectory")) { if (pointCount++ >= 500) break; lines.add(point.get("seq") + " " + point.get("t") + " " + point.get("lat") + "," + point.get("lng") + " alt=" + point.get("alt")); }
		if (((List<?>) report.get("trajectory")).size() > 500) lines.add("Trajectory listing truncated in PDF; full data is in JSON/CSV export.");
			lines.add(""); lines.add("RF detections:");
			for (Map<?, ?> detection : (List<Map<?, ?>>) report.get("rfDetections")) lines.add(detection.get("t") + " " + detection.get("freqMHz") + " MHz " + detection.get("dbm") + " dBm " + detection.get("classification") + " [" + detection.get("source") + "]");
			lines.add(""); lines.add("Camera detections:");
			for (Map<?, ?> detection : (List<Map<?, ?>>) report.get("cameraDetections")) lines.add(detection.get("t") + " " + detection.get("label") + " confidence=" + detection.get("confidence") + " [" + detection.get("source") + "]");
			for (String line : lines) {
				if (y < 50) { stream.close(); page = new PDPage(PDRectangle.LETTER); document.addPage(page); stream = new PDPageContentStream(document, page); y = 740; }
				stream.beginText(); stream.setFont(font, 9); stream.newLineAtOffset(45, y); stream.showText(ascii(line.length() > 150 ? line.substring(0, 150) : line)); stream.endText(); y -= 14;
			}
			stream.close(); document.save(output);
		}
		return output.toByteArray();
	}

	private String ascii(String text) { return Normalizer.normalize(text, Normalizer.Form.NFKD).replaceAll("[^\\x20-\\x7E]", "?"); }
	private Object readJson(String json) { try { return mapper.readValue(json, Object.class); } catch (JsonProcessingException ex) { return Map.of("error", "unreadable_stored_data"); } }
	private String base64(byte[] bytes) { return bytes == null ? null : Base64.getEncoder().encodeToString(bytes); }
	private String instant(java.sql.Timestamp timestamp) { return timestamp == null ? null : timestamp.toInstant().toString(); }
	private UUID ownerId(Jwt jwt) { return UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(java.nio.charset.StandardCharsets.UTF_8)); }
	private Map<String, Object> row(Object... fields) { Map<String, Object> map = new LinkedHashMap<>(); for (int i = 0; i < fields.length; i += 2) map.put(String.valueOf(fields[i]), fields[i + 1]); return map; }
}
