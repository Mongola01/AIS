package com.asi.asi_backend.mission;

import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.jwt;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.security.core.authority.SimpleGrantedAuthority;

@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class MissionOwnershipTests {
	@Autowired private MockMvc mockMvc;
	@Autowired private JdbcTemplate jdbc;
	private final UUID owner = operatorId("test-commander");
	private final UUID missionId = UUID.fromString("aa78e5f9-97e2-4a94-9815-85ef79208773");

	@BeforeEach
	void createOwnedMission() {
		jdbc.update("DELETE FROM missions WHERE id=?", missionId);
		jdbc.update("INSERT INTO missions (id,owner_id,name,status,payload_json,validation_json) VALUES (?,?,?,'draft',?,?)",
			missionId, owner, "ownership-test", "{\"polygon\":[],\"waypoints\":[],\"params\":{\"spacing\":25,\"altitude\":60,\"speed\":5,\"loiter\":0,\"rfStartMHz\":100,\"rfEndMHz\":6000}}", "{}");
	}

	@Test
	void operatorCannotReadAnotherOperatorsMission() throws Exception {
		mockMvc.perform(get("/api/v1/missions/{id}", missionId)
			.with(jwt().jwt(token -> token.subject("spectrum-analyst"))
				.authorities(new SimpleGrantedAuthority("mission:view"))))
			.andExpect(status().isNotFound());
	}

	@Test
	void ownerCanReadOwnMission() throws Exception {
		mockMvc.perform(get("/api/v1/missions/{id}", missionId)
			.with(jwt().jwt(token -> token.subject("test-commander"))
				.authorities(new SimpleGrantedAuthority("mission:view"))))
			.andExpect(status().isOk());
	}

	private static UUID operatorId(String username) {
		return UUID.nameUUIDFromBytes(("asi.operator:" + username.toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
	}
}
