package com.asi.asi_backend.dronesync;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletRequestWrapper;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpMethod;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Component;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.web.filter.OncePerRequestFilter;

@Component
public class DeviceAuthenticationFilter extends OncePerRequestFilter {
	private final DeviceRegistry registry;
	private final JdbcTemplate jdbc;
	private final java.util.concurrent.atomic.AtomicInteger nonceCleanupCounter = new java.util.concurrent.atomic.AtomicInteger();
	public DeviceAuthenticationFilter(DeviceRegistry registry, JdbcTemplate jdbc) { this.registry = registry; this.jdbc = jdbc; }

	@Override
	protected boolean shouldNotFilter(HttpServletRequest request) {
		return !((HttpMethod.GET.matches(request.getMethod()) && request.getRequestURI().equals("/api/v1/missions/sync"))
			|| (HttpMethod.POST.matches(request.getMethod()) && request.getRequestURI().equals("/api/v1/telemetry/ingest"))
			|| (HttpMethod.POST.matches(request.getMethod()) && (request.getRequestURI().equals("/api/v1/drone/ack") || request.getRequestURI().equals("/api/v1/drone/status"))));
	}

	@Override
	protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
		SecurityContextHolder.clearContext();
		String deviceId = request.getHeader("X-Device-Id"), timestampHeader = request.getHeader("X-Device-Timestamp"), signatureHeader = request.getHeader("X-Device-Signature");
		String nonce = request.getHeader("X-Device-Nonce");
		byte[] key = deviceId == null ? null : registry.activeKeys().get(deviceId);
		byte[] body = request.getInputStream().readNBytes(2 * 1024 * 1024 + 1);
		boolean valid = key != null && timestampHeader != null && signatureHeader != null && nonce != null && nonce.matches("[A-Za-z0-9_-]{16,128}") && body.length <= 2 * 1024 * 1024;
		long timestamp = 0;
		if (valid) {
			try { timestamp = Long.parseLong(timestampHeader); }
			catch (NumberFormatException ignored) { valid = false; }
		}
		long now = Instant.now().getEpochSecond();
		if (valid && (timestamp < now - 60 || timestamp > now + 60)) valid = false;
		if (valid) {
			try {
				String query = request.getQueryString() == null ? "" : request.getQueryString();
				String message = timestampHeader + "\n" + nonce + "\n" + request.getMethod() + "\n" + request.getRequestURI() + "\n" + query + "\n";
				Mac mac = Mac.getInstance("HmacSHA256"); mac.init(new SecretKeySpec(key, "HmacSHA256"));
				mac.update(message.getBytes(StandardCharsets.UTF_8));
				byte[] calculated = mac.doFinal(body);
				valid = MessageDigest.isEqual(calculated, Base64.getDecoder().decode(signatureHeader));
			} catch (Exception ex) { valid = false; }
		}
		if (!valid) {
			audit(deviceId, "failure");
			response.setHeader("X-Server-Time", Long.toString(now));
			response.setStatus(HttpServletResponse.SC_UNAUTHORIZED); response.setContentType("application/json");
			response.getWriter().write("{\"error\":\"device_authentication_failed\"}"); return;
		}
		if (!allow(deviceId, request.getRequestURI())) {
			// Limits are per UTC minute: tell the aircraft when the next window opens.
			response.setHeader("Retry-After", Long.toString(Math.max(1, 60 - (now % 60))));
			response.setStatus(429); response.setContentType("application/json"); response.getWriter().write("{\"error\":\"too_many_requests\"}"); return;
		}
		try {
			if (nonceCleanupCounter.incrementAndGet() % 1000 == 0)
				jdbc.update("DELETE FROM device_request_nonces WHERE received_at < ?", java.sql.Timestamp.from(Instant.now().minusSeconds(120)));
			jdbc.update("INSERT INTO device_request_nonces (aircraft_id,nonce) VALUES (?,?)", deviceId, nonce);
		} catch (DuplicateKeyException replay) {
			audit(deviceId, "failure");
			response.setHeader("X-Server-Time", Long.toString(now)); response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
			response.setContentType("application/json"); response.getWriter().write("{\"error\":\"device_authentication_failed\"}"); return;
		}
		audit(deviceId, "success");
		var authentication = new UsernamePasswordAuthenticationToken(deviceId, null, java.util.List.of(new SimpleGrantedAuthority("DEVICE")));
		SecurityContextHolder.getContext().setAuthentication(authentication);
		try { request.setAttribute("verifiedPayloadSha256", java.security.MessageDigest.getInstance("SHA-256").digest(body)); }
		catch (java.security.NoSuchAlgorithmException ex) { throw new ServletException("SHA-256 is unavailable.", ex); }
		byte[] replayableBody = body;
		chain.doFilter(new HttpServletRequestWrapper(request) {
			@Override public jakarta.servlet.ServletInputStream getInputStream() {
				java.io.ByteArrayInputStream input = new java.io.ByteArrayInputStream(replayableBody);
				return new jakarta.servlet.ServletInputStream() {
					@Override public int read() { return input.read(); }
					@Override public boolean isFinished() { return input.available() == 0; }
					@Override public boolean isReady() { return true; }
					@Override public void setReadListener(jakarta.servlet.ReadListener listener) { throw new UnsupportedOperationException(); }
				};
			}
		}, response);
	}

	private boolean allow(String deviceId, String path) {
		String operation = path.endsWith("/sync") ? "sync" : path.endsWith("/ack") ? "ack" : path.endsWith("/ingest") ? "ingest" : "status";
		int limit = operation.equals("sync") ? 120 : operation.equals("ingest") ? 120 : 60;
		int changed = jdbc.update("INSERT INTO device_rate_limits (aircraft_id,operation,window_start,request_count) VALUES (?,?,date_trunc('minute',CURRENT_TIMESTAMP),1) ON CONFLICT (aircraft_id,operation) DO UPDATE SET request_count=CASE WHEN device_rate_limits.window_start < date_trunc('minute',CURRENT_TIMESTAMP) THEN 1 ELSE device_rate_limits.request_count+1 END,window_start=date_trunc('minute',CURRENT_TIMESTAMP) WHERE device_rate_limits.window_start < date_trunc('minute',CURRENT_TIMESTAMP) OR device_rate_limits.request_count < ?",
			deviceId, operation, limit);
		return changed == 1;
	}
	private void audit(String deviceId, String outcome) {
		try { jdbc.update("INSERT INTO device_auth_events (id,aircraft_id,outcome) VALUES (?,?,?)", java.util.UUID.randomUUID(), deviceId, outcome); }
		catch (org.springframework.dao.DataAccessException ignored) { }
	}
}
