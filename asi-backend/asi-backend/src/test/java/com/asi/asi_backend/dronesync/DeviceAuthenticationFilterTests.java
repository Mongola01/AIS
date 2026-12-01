package com.asi.asi_backend.dronesync;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.core.context.SecurityContextHolder;

class DeviceAuthenticationFilterTests {
	@Test
	void acceptsValidTimestampedHmacAndRejectsTamperedBody() throws Exception {
		byte[] key = new byte[32]; new java.security.SecureRandom().nextBytes(key);
		DeviceRegistry registry = new DeviceRegistry();
		DeviceRegistry.Device device = new DeviceRegistry.Device(); device.setId("aircraft-01"); device.setHmacKeyBase64(Base64.getEncoder().encodeToString(key));
		registry.setDevices(java.util.List.of(device)); registry.afterPropertiesSet();
		org.springframework.jdbc.core.JdbcTemplate jdbc = org.mockito.Mockito.mock(org.springframework.jdbc.core.JdbcTemplate.class, invocation ->
			invocation.getMethod().getName().equals("update") ? 1 : org.mockito.Answers.RETURNS_DEFAULTS.answer(invocation));
		DeviceAuthenticationFilter filter = new DeviceAuthenticationFilter(registry, jdbc);
		byte[] body = "{}".getBytes(StandardCharsets.UTF_8); String timestamp = String.valueOf(Instant.now().getEpochSecond());
		MockHttpServletRequest request = signedRequest(key, body, body, timestamp); MockHttpServletResponse response = new MockHttpServletResponse();
		var called = new java.util.concurrent.atomic.AtomicBoolean();
		SecurityContextHolder.clearContext();
		filter.doFilter(request, response, (req, res) -> called.set(true));
		assertTrue(called.get(), "status=" + response.getStatus() + " body=" + response.getContentAsString()); assertEquals("aircraft-01", SecurityContextHolder.getContext().getAuthentication().getName());
		SecurityContextHolder.clearContext();
		MockHttpServletRequest tampered = signedRequest(key, body, "{\"changed\":true}".getBytes(StandardCharsets.UTF_8), timestamp);
		MockHttpServletResponse denied = new MockHttpServletResponse();
		filter.doFilter(tampered, denied, (req, res) -> called.set(true));
		assertEquals(401, denied.getStatus()); assertFalse(SecurityContextHolder.getContext().getAuthentication() != null);
	}

	private MockHttpServletRequest signedRequest(byte[] key, byte[] signedBody, byte[] body, String timestamp) throws Exception {
		MockHttpServletRequest request = new MockHttpServletRequest("POST", "/api/v1/telemetry/ingest"); request.setContent(body);
		request.addHeader("X-Device-Id", "aircraft-01"); request.addHeader("X-Device-Timestamp", timestamp);
		String nonce = java.util.UUID.randomUUID().toString().replace("-", "") + "abcd";
		request.addHeader("X-Device-Nonce", nonce);
		String canonical = timestamp + "\n" + nonce + "\nPOST\n/api/v1/telemetry/ingest\n\n";
		Mac mac = Mac.getInstance("HmacSHA256"); mac.init(new SecretKeySpec(key, "HmacSHA256")); mac.update(canonical.getBytes(StandardCharsets.UTF_8));
		request.addHeader("X-Device-Signature", Base64.getEncoder().encodeToString(mac.doFinal(signedBody)));
		return request;
	}
}
