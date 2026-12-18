package com.asi.asi_backend.api;

import static org.hamcrest.Matchers.hasItem;
import static org.hamcrest.Matchers.not;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.jwt;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import java.nio.charset.StandardCharsets;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.RequestPostProcessor;

/** The operator endpoints added so the console can work from backend data alone. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
@TestPropertySource(properties = {
	"asi.devices[0].id=asi-test-001",
	"asi.devices[0].hmac-key-base64=MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
})
class OperatorEndpointsTests {
	@Autowired private MockMvc mvc;
	@Autowired private JdbcTemplate jdbc;
	private final UUID commander = operatorId("test-commander");
	private final UUID missionId = UUID.fromString("5b0b6c1e-1f4e-4d55-9a57-0e0d2f6f1a11");

	@BeforeEach
	void seed() {
		cleanup();
		jdbc.update("INSERT INTO missions (id,owner_id,name,status,payload_json,validation_json) VALUES (?,?,?,'submitted',?,?)",
			missionId, commander, "endpoint-test", "{\"polygon\":[],\"waypoints\":[],\"params\":{\"spacing\":25,\"altitude\":60,\"speed\":5,\"loiter\":0,\"rfStartMHz\":100,\"rfEndMHz\":6000}}", "{}");
		jdbc.update("INSERT INTO rf_detections (id,aircraft_id,mission_id,sequence_id,frequency_mhz,signal_dbm,latitude,longitude,recorded_at,confidence,classification,review_status,payload_sha256) VALUES ('rf-1','asi-test-001',?,1,2437,-60,-13.9,33.7,CURRENT_TIMESTAMP,0.8,'wifi','new',X'00')", missionId);
	}

	@AfterEach
	void cleanup() {
		jdbc.update("DELETE FROM rf_detections WHERE mission_id=?", missionId);
		jdbc.update("DELETE FROM audit_events WHERE subject_id='rf-1'");
		jdbc.update("DELETE FROM missions WHERE id=?", missionId);
	}

	private static RequestPostProcessor user(String subject, String... authorities) {
		return jwt().jwt(token -> token.subject(subject)).authorities(java.util.Arrays.stream(authorities).map(a -> (org.springframework.security.core.GrantedAuthority) new SimpleGrantedAuthority(a)).toList());
	}

	@Test
	void analystWithViewAllReadsButDoesNotOwnAnotherOperatorsMission() throws Exception {
		mvc.perform(get("/api/v1/missions").with(user("spectrum-analyst", "mission:view", "mission:view_all")))
			.andExpect(status().isOk())
			.andExpect(jsonPath("$[?(@.id=='" + missionId + "')].ownedByMe").value(hasItem(false)))
			.andExpect(jsonPath("$[?(@.id=='" + missionId + "')].createdAt").exists());
		mvc.perform(get("/api/v1/telemetry/missions/{id}/rf", missionId).with(user("spectrum-analyst", "mission:view", "mission:view_all")))
			.andExpect(status().isOk()).andExpect(jsonPath("$[0].id").value("rf-1"));
		// Without view_all the existing owner-only rule still applies.
		mvc.perform(get("/api/v1/telemetry/missions/{id}/rf", missionId).with(user("spectrum-analyst", "mission:view")))
			.andExpect(status().isNotFound());
		mvc.perform(get("/api/v1/missions").with(user("spectrum-analyst", "mission:view")))
			.andExpect(jsonPath("$[*].id").value(not(hasItem(missionId.toString()))));
		// Reads only: cancelling still needs mission:approve.
		mvc.perform(post("/api/v1/missions/{id}/cancel", missionId).with(user("spectrum-analyst", "mission:view", "mission:view_all")))
			.andExpect(status().isForbidden());
	}

	@Test
	void reviewRecordsWhoAndWhenOnceAndAudits() throws Exception {
		mvc.perform(post("/api/v1/telemetry/missions/{id}/rf/{d}/review", missionId, "rf-1").with(user("test-commander", "mission:view", "rf:review")))
			.andExpect(status().isOk())
			.andExpect(jsonPath("$.status").value("reviewed"))
			.andExpect(jsonPath("$.reviewedBy").value("test-commander"))
			.andExpect(jsonPath("$.classification").value("wifi"))
			.andExpect(jsonPath("$.confidence").value(0.8));
		String firstReview = jdbc.queryForObject("SELECT CAST(reviewed_at AS VARCHAR) FROM rf_detections WHERE id='rf-1'", String.class);
		mvc.perform(post("/api/v1/telemetry/missions/{id}/rf/{d}/review", missionId, "rf-1").with(user("test-commander", "mission:view", "rf:review")))
			.andExpect(status().isOk());
		assertEquals(firstReview, jdbc.queryForObject("SELECT CAST(reviewed_at AS VARCHAR) FROM rf_detections WHERE id='rf-1'", String.class));
		assertEquals(1, jdbc.queryForObject("SELECT COUNT(*) FROM audit_events WHERE event_type='rf.detection.reviewed' AND subject_id='rf-1'", Integer.class));
	}

	@Test
	void reviewIsDeniedWithoutPermissionAndHiddenForUnreadableMissions() throws Exception {
		mvc.perform(post("/api/v1/telemetry/missions/{id}/rf/{d}/review", missionId, "rf-1").with(user("test-commander", "mission:view", "rf:view")))
			.andExpect(status().isForbidden());
		mvc.perform(post("/api/v1/telemetry/missions/{id}/rf/{d}/review", missionId, "rf-1").with(user("someone-else", "mission:view", "rf:review")))
			.andExpect(status().isNotFound());
		mvc.perform(post("/api/v1/telemetry/missions/{id}/rf/{d}/review", missionId, "missing").with(user("test-commander", "mission:view", "rf:review")))
			.andExpect(status().isNotFound());
	}

	@Test
	void deviceRegistryListsIdentitiesWithoutKeys() throws Exception {
		String body = mvc.perform(get("/api/v1/devices").with(user("spectrum-analyst", "mission:view")))
			.andExpect(status().isOk())
			.andExpect(jsonPath("$[0].id").value("asi-test-001"))
			.andExpect(jsonPath("$[0].connectionState").value("unknown"))
			.andExpect(jsonPath("$[0].activeMissions").value(0))
			.andReturn().getResponse().getContentAsString();
		assertFalse(body.toLowerCase(java.util.Locale.ROOT).contains("key"), body);
		mvc.perform(get("/api/v1/devices")).andExpect(status().isUnauthorized());
	}

	@Test
	void auditLogIsReadableOnlyWithAuditPermissionAndFiltersAndPages() throws Exception {
		mvc.perform(post("/api/v1/telemetry/missions/{id}/rf/{d}/review", missionId, "rf-1").with(user("test-commander", "mission:view", "rf:review")))
			.andExpect(status().isOk());
		mvc.perform(get("/api/v1/audit-events").with(user("spectrum-analyst", "mission:view", "rf:view")))
			.andExpect(status().isForbidden());
		mvc.perform(get("/api/v1/audit-events").param("eventType", "rf.").param("subjectId", "rf-1").with(user("test-commander", "audit:view")))
			.andExpect(status().isOk())
			.andExpect(jsonPath("$.events[0].eventType").value("rf.detection.reviewed"))
			.andExpect(jsonPath("$.events[0].actor").value("test-commander"))
			.andExpect(jsonPath("$.events[0].details.missionId").value(missionId.toString()))
			.andExpect(jsonPath("$.nextBefore").doesNotExist());
		mvc.perform(get("/api/v1/audit-events").param("limit", "0").with(user("test-commander", "audit:view"))).andExpect(status().isBadRequest());
		mvc.perform(get("/api/v1/audit-events").param("subjectType", "x' OR 1=1 --").with(user("test-commander", "audit:view"))).andExpect(status().isBadRequest());
	}

	private static UUID operatorId(String username) {
		return UUID.nameUUIDFromBytes(("asi.operator:" + username.toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
	}
}
