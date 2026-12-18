package com.asi.asi_backend.dronesync;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
import com.asi.asi_backend.mission.MissionController;
import com.asi.asi_backend.signing.MissionSigningService;
import com.fasterxml.jackson.databind.ObjectMapper;

class DroneSyncContractTests {
	@Test
	void syncReturnsEtagAndSupportsNotModifiedRetry() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		DeviceRegistry registry = registry();
		MissionController controller = new MissionController(jdbc, new ObjectMapper(), mock(MissionSigningService.class), registry);
		Authentication authentication = mock(Authentication.class); when(authentication.getName()).thenReturn("aircraft-01");
		var first = controller.sync(authentication, null);
		assertEquals(200, first.getStatusCode().value());
		String etag = first.getHeaders().getETag();
		var second = controller.sync(authentication, etag);
		assertEquals(304, second.getStatusCode().value());
	}

	@Test
	void acknowledgementForWrongAircraftCommandDoesNotChangeCommand() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		when(jdbc.query(org.mockito.ArgumentMatchers.anyString(), any(org.springframework.jdbc.core.RowMapper.class), org.mockito.ArgumentMatchers.<Object[]>any())).thenReturn(List.of());
		DroneController controller = new DroneController(jdbc, registry(), mock(com.asi.asi_backend.realtime.TelemetrySocketHandler.class));
		Authentication authentication = mock(Authentication.class); when(authentication.getName()).thenReturn("aircraft-01");
		var result = controller.acknowledge(new AircraftAckRequest(List.of(), List.of(java.util.UUID.randomUUID()), List.of(), List.of(), List.of(), List.of()), authentication);
		assertEquals(true, result.get("accepted"));
		org.mockito.Mockito.verify(jdbc, org.mockito.Mockito.never()).update(org.mockito.ArgumentMatchers.contains("command_status='acknowledged'"), org.mockito.ArgumentMatchers.<Object[]>any());
	}

	private DeviceRegistry registry() {
		DeviceRegistry registry = new DeviceRegistry(); DeviceRegistry.Device device = new DeviceRegistry.Device();
		device.setId("aircraft-01"); device.setHmacKeyBase64(java.util.Base64.getEncoder().encodeToString(new byte[32]));
		registry.setDevices(List.of(device)); registry.afterPropertiesSet(); return registry;
	}
}
