package com.asi.asi_backend.realtime;

import java.util.Arrays;
import java.util.List;
import java.util.UUID;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.web.util.UriComponentsBuilder;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.HandshakeInterceptor;

@Configuration
@EnableWebSocket
@org.springframework.scheduling.annotation.EnableScheduling
public class WebSocketConfiguration implements WebSocketConfigurer {
	private final TelemetrySocketHandler handler;
	private final StreamTicketService tickets;
	private final List<String> allowedOrigins;

	public WebSocketConfiguration(TelemetrySocketHandler handler, StreamTicketService tickets,
		@Value("${asi.web.allowed-origins:}") String origins) {
		this.handler = handler; this.tickets = tickets;
		this.allowedOrigins = Arrays.stream(origins.split(",")).map(String::trim).filter(s -> !s.isEmpty()).toList();
		if (allowedOrigins.contains("*") || allowedOrigins.stream().anyMatch(o -> !(o.startsWith("https://") || o.startsWith("http://localhost") || o.startsWith("http://127.0.0.1")))) {
			throw new IllegalStateException("WebSocket origins must be explicit HTTP(S) origins.");
		}
	}

	@Override
	public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
		registry.addHandler(handler, "/api/v1/stream").setAllowedOrigins(allowedOrigins.toArray(String[]::new))
			.addInterceptors(new MissionAccessInterceptor(tickets));
	}

	private static final class MissionAccessInterceptor implements HandshakeInterceptor {
		private final StreamTicketService tickets;
		private MissionAccessInterceptor(StreamTicketService tickets) { this.tickets = tickets; }
		@Override
		public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response, WebSocketHandler wsHandler,
			java.util.Map<String, Object> attributes) {
			var query = UriComponentsBuilder.fromUri(request.getURI()).build().getQueryParams();
			if (query.size() != 2 || !query.containsKey("missionId") || !query.containsKey("ticket")
				|| query.getFirst("missionId") == null || query.getFirst("ticket") == null) return false;
			UUID missionId;
			try { missionId = UUID.fromString(query.getFirst("missionId")); } catch (IllegalArgumentException ex) { return false; }
			if (!tickets.consume(query.getFirst("ticket"), missionId)) return false;
			attributes.put("missionId", missionId); return true;
		}
		@Override public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response, WebSocketHandler wsHandler, Exception exception) { }
	}
}
