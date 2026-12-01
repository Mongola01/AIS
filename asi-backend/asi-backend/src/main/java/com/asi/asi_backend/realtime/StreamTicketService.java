package com.asi.asi_backend.realtime;

import java.security.SecureRandom;
import java.time.Instant;
import java.util.Base64;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class StreamTicketService {
	private static final int MAX_TICKETS = 10_000;
	private static final long TTL_SECONDS = 30;
	private static final SecureRandom RANDOM = new SecureRandom();
	private final ConcurrentHashMap<String, Ticket> tickets = new ConcurrentHashMap<>();
	private final JdbcTemplate jdbc;

	public StreamTicketService(JdbcTemplate jdbc) {
		this.jdbc = jdbc;
	}

	public IssuedTicket issue(UUID operatorId, UUID missionId) {
		Integer owned = jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=? AND owner_id=?", Integer.class, missionId, operatorId);
		if (owned == null || owned == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
		Instant now = Instant.now();
		tickets.entrySet().removeIf(entry -> !entry.getValue().expiresAt().isAfter(now));
		if (tickets.size() >= MAX_TICKETS) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Stream authentication is temporarily unavailable.");
		byte[] secret = new byte[32];
		RANDOM.nextBytes(secret);
		String value = Base64.getUrlEncoder().withoutPadding().encodeToString(secret);
		tickets.put(value, new Ticket(missionId, now.plusSeconds(TTL_SECONDS)));
		return new IssuedTicket(value, TTL_SECONDS);
	}

	public boolean consume(String value, UUID missionId) {
		if (value == null || value.length() > 64) return false;
		Ticket ticket = tickets.remove(value);
		return ticket != null && ticket.missionId().equals(missionId) && ticket.expiresAt().isAfter(Instant.now());
	}

	public record IssuedTicket(String ticket, long expiresIn) { }
	private record Ticket(UUID missionId, Instant expiresAt) { }
}
