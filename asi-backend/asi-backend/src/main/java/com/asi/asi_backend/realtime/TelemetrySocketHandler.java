package com.asi.asi_backend.realtime;

import java.io.IOException;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

@Component
public class TelemetrySocketHandler extends TextWebSocketHandler {
	private final ConcurrentHashMap<UUID, Set<WebSocketSession>> sessions = new ConcurrentHashMap<>();
	private final ObjectMapper mapper;
	public TelemetrySocketHandler(ObjectMapper mapper) { this.mapper = mapper; }

	@Override
	public void afterConnectionEstablished(WebSocketSession session) {
		Object mission = session.getAttributes().get("missionId");
		if (mission instanceof UUID id) sessions.computeIfAbsent(id, ignored -> ConcurrentHashMap.newKeySet()).add(session);
	}

	@Override
	public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
		Object mission = session.getAttributes().get("missionId");
		if (mission instanceof UUID id) {
			Set<WebSocketSession> active = sessions.get(id);
			if (active != null) { active.remove(session); if (active.isEmpty()) sessions.remove(id, active); }
		}
	}

	public void publish(UUID missionId, Object event) {
		Set<WebSocketSession> active = sessions.get(missionId);
		if (active == null || active.isEmpty()) return;
		String json;
		try { json = mapper.writeValueAsString(event); }
		catch (JsonProcessingException ex) { throw new IllegalStateException("Could not serialize telemetry event.", ex); }
		for (WebSocketSession session : active) {
			if (!session.isOpen()) { active.remove(session); continue; }
			try { synchronized (session) { session.sendMessage(new TextMessage(json)); } }
			catch (IOException ex) { try { session.close(CloseStatus.SERVER_ERROR); } catch (IOException ignored) { } active.remove(session); }
		}
	}
}
