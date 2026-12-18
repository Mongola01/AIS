package com.asi.asi_backend.telemetry;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.security.core.Authentication;
import com.asi.asi_backend.realtime.TelemetrySocketHandler;
import jakarta.validation.Validation;

class TelemetryIngestControllerTests {
	@Test
	void reportsPerRecordDuplicateAndFutureTimestampWithoutRejectingWholeBatch() {
		JdbcTemplate jdbc = mock(JdbcTemplate.class);
		when(jdbc.update(org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.<Object[]>any())).thenReturn(0);
		TelemetryController controller = new TelemetryController(jdbc, mock(TelemetrySocketHandler.class), Validation.buildDefaultValidatorFactory().getValidator(), new com.asi.asi_backend.mission.MissionAccess(jdbc));
		Authentication authentication = mock(Authentication.class); when(authentication.getName()).thenReturn("aircraft-01");
		MockHttpServletRequest request = new MockHttpServletRequest(); request.setAttribute("verifiedPayloadSha256", new byte[32]);
		long now = Instant.now().toEpochMilli();
		var duplicate = new TelemetryBatchRequest.Telemetry(1L, now, 13.0, 33.0, 100.0, "AMSL", null, null, null, null, null, null, "live");
		var future = new TelemetryBatchRequest.Telemetry(2L, now + 600_000, 13.0, 33.0, 100.0, "AMSL", null, null, null, null, null, null, "live");
		var invalid = new TelemetryBatchRequest.Telemetry(3L, now, 13.0, 33.0, 100.0, null, null, null, null, null, null, null, "live");
		Map<String, Object> result = controller.ingest(new TelemetryBatchRequest(null, List.of(duplicate, future, invalid), List.of(), List.of(), List.of()), authentication, request);
		@SuppressWarnings("unchecked") List<Map<String, Object>> records = (List<Map<String, Object>>) result.get("records");
		assertEquals("duplicate", records.get(0).get("status"));
		assertEquals("future_timestamp", records.get(1).get("reason"));
		assertEquals("rejected", records.get(2).get("status"));
	}
}
