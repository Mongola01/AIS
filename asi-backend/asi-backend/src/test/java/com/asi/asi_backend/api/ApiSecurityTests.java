package com.asi.asi_backend.api;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.jwt;

import com.asi.asi_backend.config.SecurityConfiguration;
import com.asi.asi_backend.config.JwtConfiguration;
import com.asi.asi_backend.dronesync.DeviceRegistry;

@WebMvcTest(controllers = HealthController.class)
@org.springframework.context.annotation.Import({SecurityConfiguration.class, JwtConfiguration.class, DeviceRegistry.class})
@ActiveProfiles("test")
class ApiSecurityTests {

	@Autowired
	private MockMvc mockMvc;

	@Test
	void healthIsPublicAndReturnsOnlyStatus() throws Exception {
		mockMvc.perform(get("/api/v1/health"))
			.andExpect(status().isOk())
			.andExpect(content().json("{\"status\":\"UP\"}", true));
	}

	@Test
	void unknownApiRouteIsDeniedWithoutAuthentication() throws Exception {
		mockMvc.perform(get("/api/v1/missions"))
			.andExpect(status().isUnauthorized());
	}

	@Test
	void spectrumAnalystCannotCreateMission() throws Exception {
		mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/api/v1/missions/validate")
			.with(jwt().authorities(new SimpleGrantedAuthority("rf:view"))))
			.andExpect(status().isForbidden());
	}

	@Test
	void aircraftTelemetryRejectsMissingDeviceSignature() throws Exception {
		mockMvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/api/v1/telemetry/ingest")
			.contentType("application/json").content("{}"))
			.andExpect(status().isUnauthorized());
	}
}
