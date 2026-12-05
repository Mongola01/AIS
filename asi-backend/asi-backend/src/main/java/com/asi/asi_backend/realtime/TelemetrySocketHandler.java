package com.asi.asi_backend.realtime;

import java.io.IOException;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import jakarta.annotation.PostConstruct;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

@Component
public class TelemetrySocketHandler extends TextWebSocketHandler {
	private final ConcurrentHashMap<UUID, Set<WebSocketSession>> sessions = new ConcurrentHashMap<>();
	private final ObjectMapper mapper;
	private final JdbcTemplate jdbc;
	private volatile long cursor;
	private final java.util.concurrent.atomic.AtomicInteger cleanupCounter = new java.util.concurrent.atomic.AtomicInteger();
	public TelemetrySocketHandler(ObjectMapper mapper, JdbcTemplate jdbc) { this.mapper = mapper; this.jdbc = jdbc; }

	@PostConstruct
	void initializeCursor() { Long latest = jdbc.queryForObject("SELECT COALESCE(MAX(id),0) FROM stream_events", Long.class); cursor = latest == null ? 0 : latest; }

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
		String json;
		try { json = mapper.writeValueAsString(event); }
		catch (JsonProcessingException ex) { throw new IllegalStateException("Could not serialize telemetry event.", ex); }
		jdbc.update("INSERT INTO stream_events (mission_id,event_json) VALUES (?,?)", missionId, json);
	}

	@Scheduled(fixedDelay = 250)
	public void relayEvents() {
		var rows = jdbc.query("SELECT id,mission_id,event_json FROM stream_events WHERE id>? ORDER BY id LIMIT 1000",
			(rs, row) -> new EventRow(rs.getLong("id"), rs.getObject("mission_id", UUID.class), rs.getString("event_json")), cursor);
		for (EventRow row : rows) {
			cursor = row.id();
			broadcast(row.missionId(), row.eventJson());
		}
		if (cleanupCounter.incrementAndGet() % 240 == 0)
			jdbc.update("DELETE FROM stream_events WHERE created_at<?", java.sql.Timestamp.from(java.time.Instant.now().minus(java.time.Duration.ofDays(1))));
	}

	private void broadcast(UUID missionId, String json) {
		Set<WebSocketSession> active = sessions.get(missionId);
		if (active == null || active.isEmpty()) return;
		for (WebSocketSession session : active) {
			if (!session.isOpen()) { active.remove(session); continue; }
			try { synchronized (session) { session.sendMessage(new TextMessage(json)); } }
			catch (IOException ex) { try { session.close(CloseStatus.SERVER_ERROR); } catch (IOException ignored) { } active.remove(session); }
		}
	}

	private record EventRow(long id, UUID missionId, String eventJson) { }
}
