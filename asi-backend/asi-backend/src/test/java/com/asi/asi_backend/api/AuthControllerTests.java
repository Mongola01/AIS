package com.asi.asi_backend.api;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.context.annotation.Import;

import com.asi.asi_backend.config.JwtConfiguration;
import com.asi.asi_backend.config.SecurityConfiguration;
import com.asi.asi_backend.identity.AuthController;
import com.asi.asi_backend.identity.AuthenticationService;
import com.asi.asi_backend.dronesync.DeviceRegistry;
import org.springframework.jdbc.core.JdbcTemplate;

@WebMvcTest(controllers = AuthController.class)
@Import({SecurityConfiguration.class, JwtConfiguration.class, DeviceRegistry.class})
@ActiveProfiles("test")
class AuthControllerTests {
	@Autowired private MockMvc mockMvc;
	@MockitoBean private AuthenticationService authenticationService;
	@MockitoBean private JdbcTemplate jdbc;

	@Test
	void loginRejectsUnknownJsonFields() throws Exception {
		mockMvc.perform(post("/api/v1/auth/login").contentType("application/json")
			.content("{\"username\":\"operator\",\"password\":\"long-password\",\"code\":\"123456\",\"role\":\"mission_commander\"}"))
			.andExpect(status().isBadRequest());
	}

	@Test
	void loginRejectsOversizedRequestBody() throws Exception {
		String body = "x".repeat(RequestBodyLimitFilter.MAX_BODY_BYTES + 1);
		mockMvc.perform(post("/api/v1/auth/login").contentType("application/json").content(body))
			.andExpect(status().isPayloadTooLarge());
	}
}
