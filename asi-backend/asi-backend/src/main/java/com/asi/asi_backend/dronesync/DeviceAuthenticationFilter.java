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
import org.springframework.web.filter.OncePerRequestFilter;

@Component
public class DeviceAuthenticationFilter extends OncePerRequestFilter {
	private final DeviceRegistry registry;
	public DeviceAuthenticationFilter(DeviceRegistry registry) { this.registry = registry; }

	@Override
	protected boolean shouldNotFilter(HttpServletRequest request) {
		return !((HttpMethod.GET.matches(request.getMethod()) && request.getRequestURI().equals("/api/v1/missions/sync"))
			|| (HttpMethod.POST.matches(request.getMethod()) && request.getRequestURI().equals("/api/v1/telemetry/ingest"))
			|| (HttpMethod.POST.matches(request.getMethod()) && request.getRequestURI().equals("/api/v1/drone/ack")));
	}

	@Override
	protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
		SecurityContextHolder.clearContext();
		String deviceId = request.getHeader("X-Device-Id"), timestampHeader = request.getHeader("X-Device-Timestamp"), signatureHeader = request.getHeader("X-Device-Signature");
		byte[] key = deviceId == null ? null : registry.activeKeys().get(deviceId);
		byte[] body = request.getInputStream().readNBytes(2 * 1024 * 1024 + 1);
		boolean valid = key != null && timestampHeader != null && signatureHeader != null && body.length <= 2 * 1024 * 1024;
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
				String message = timestampHeader + "\n" + request.getMethod() + "\n" + request.getRequestURI() + "\n" + query + "\n";
				Mac mac = Mac.getInstance("HmacSHA256"); mac.init(new SecretKeySpec(key, "HmacSHA256"));
				mac.update(message.getBytes(StandardCharsets.UTF_8));
				byte[] calculated = mac.doFinal(body);
				valid = MessageDigest.isEqual(calculated, Base64.getDecoder().decode(signatureHeader));
			} catch (Exception ex) { valid = false; }
		}
		if (!valid) {
			response.setStatus(HttpServletResponse.SC_UNAUTHORIZED); response.setContentType("application/json");
			response.getWriter().write("{\"error\":\"device_authentication_failed\"}"); return;
		}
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
}
