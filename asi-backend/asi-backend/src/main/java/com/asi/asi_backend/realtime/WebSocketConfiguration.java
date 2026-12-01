package com.asi.asi_backend.realtime;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.HandshakeInterceptor;

@Configuration
@EnableWebSocket
public class WebSocketConfiguration implements WebSocketConfigurer {
	private final TelemetrySocketHandler handler;
	private final JdbcTemplate jdbc;
	private final List<String> allowedOrigins;

	public WebSocketConfiguration(TelemetrySocketHandler handler, JdbcTemplate jdbc,
		@Value("${asi.web.allowed-origins:}") String origins) {
		this.handler = handler; this.jdbc = jdbc;
		this.allowedOrigins = Arrays.stream(origins.split(",")).map(String::trim).filter(s -> !s.isEmpty()).toList();
		if (allowedOrigins.contains("*") || allowedOrigins.stream().anyMatch(o -> !(o.startsWith("https://") || o.startsWith("http://localhost") || o.startsWith("http://127.0.0.1")))) {
			throw new IllegalStateException("WebSocket origins must be explicit HTTP(S) origins.");
		}
	}

	@Override
	public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
		registry.addHandler(handler, "/api/v1/stream").setAllowedOrigins(allowedOrigins.toArray(String[]::new))
			.addInterceptors(new MissionAccessInterceptor(jdbc));
	}

	private static final class MissionAccessInterceptor implements HandshakeInterceptor {
		private final JdbcTemplate jdbc;
		private MissionAccessInterceptor(JdbcTemplate jdbc) { this.jdbc = jdbc; }
		@Override
		public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response, WebSocketHandler wsHandler,
			java.util.Map<String, Object> attributes) {
			if (!(org.springframework.security.core.context.SecurityContextHolder.getContext().getAuthentication() instanceof JwtAuthenticationToken auth)
				|| !auth.getAuthorities().stream().anyMatch(a -> a.getAuthority().equals("mission:view"))) return false;
			String rawId = request.getURI().getQuery();
			if (rawId == null || !rawId.matches("missionId=[0-9a-fA-F-]{36}")) return false;
			UUID missionId;
			try { missionId = UUID.fromString(rawId.substring("missionId=".length())); } catch (IllegalArgumentException ex) { return false; }
			UUID owner = UUID.nameUUIDFromBytes(("asi.operator:" + auth.getToken().getSubject().trim().toLowerCase(java.util.Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
			Integer count = jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=? AND owner_id=?", Integer.class, missionId, owner);
			if (count == null || count == 0) return false;
			attributes.put("missionId", missionId); return true;
		}
		@Override public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response, WebSocketHandler wsHandler, Exception exception) { }
	}
}
