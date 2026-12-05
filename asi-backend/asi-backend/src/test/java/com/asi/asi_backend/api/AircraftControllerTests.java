package com.asi.asi_backend.api;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.security.oauth2.jwt.Jwt;

import com.asi.asi_backend.dronesync.DeviceRegistry;

class AircraftControllerTests {
	private static final UUID OWNER = UUID.nameUUIDFromBytes("asi.operator:owner".getBytes(StandardCharsets.UTF_8));

	@Test
	void returnsOnlyConfiguredAircraftAssignedToTheAuthenticatedOperatorsMissions() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		DeviceRegistry devices = mock(DeviceRegistry.class);
		when(devices.activeKeys()).thenReturn(Map.of("AC-OWNED", new byte[32], "AC-OTHER", new byte[32]));
		when(jdbc.queryForList(anyString(), eq(String.class), eq(OWNER), eq(false))).thenReturn(List.of("AC-OWNED"));
		Map<String, Object> row = Map.of("id", "AC-OWNED", "missionId", UUID.randomUUID());
		when(jdbc.query(anyString(), any(RowMapper.class), eq("AC-OWNED"), eq(OWNER), eq(false))).thenReturn(List.of(row));
		Jwt jwt = Jwt.withTokenValue("token").header("alg", "none").subject("owner").build();

		List<Map<String, Object>> result = new AircraftController(jdbc, devices).list(jwt);

		assertEquals(List.of("AC-OWNED"), result.stream().map(item -> item.get("id")).toList());
		verify(jdbc).queryForList(org.mockito.ArgumentMatchers.argThat(sql -> sql.contains("m.owner_id=?")), eq(String.class), eq(OWNER), eq(false));
		verify(jdbc).query(anyString(), any(RowMapper.class), eq("AC-OWNED"), eq(OWNER), eq(false));
	}

	@Test
	void returnsNoAircraftWhenTheOperatorHasNoAssignedMissions() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		DeviceRegistry devices = mock(DeviceRegistry.class);
		when(devices.activeKeys()).thenReturn(Map.of("AC-OTHER", new byte[32]));
		when(jdbc.queryForList(anyString(), eq(String.class), eq(OWNER), eq(false))).thenReturn(List.of());
		Jwt jwt = Jwt.withTokenValue("token").header("alg", "none").subject("owner").build();

		List<Map<String, Object>> result = new AircraftController(jdbc, devices).list(jwt);

		assertEquals(List.of(), result);
		verify(jdbc, never()).query(anyString(), any(RowMapper.class), any(), any(), any());
	}
}
