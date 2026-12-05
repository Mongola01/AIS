package com.asi.asi_backend.realtime;

import java.security.SecureRandom;
import java.time.Instant;
import java.util.Base64;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class StreamTicketService {
	private static final long TTL_SECONDS = 30;
	private static final SecureRandom RANDOM = new SecureRandom();
	private final JdbcTemplate jdbc;

	public StreamTicketService(JdbcTemplate jdbc) {
		this.jdbc = jdbc;
	}

	public IssuedTicket issue(UUID operatorId, UUID missionId) { return issue(operatorId, missionId, false); }

	/** @param viewAll the operator's role may read every mission (mission:view_all); otherwise only owned missions. */
	public IssuedTicket issue(UUID operatorId, UUID missionId, boolean viewAll) {
		Integer owned = viewAll
			? jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=?", Integer.class, missionId)
			: jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=? AND owner_id=?", Integer.class, missionId, operatorId);
		if (owned == null || owned == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
		Instant now = Instant.now();
		jdbc.update("DELETE FROM stream_tickets WHERE expires_at<=CURRENT_TIMESTAMP");
		byte[] secret = new byte[32];
		RANDOM.nextBytes(secret);
		String value = Base64.getUrlEncoder().withoutPadding().encodeToString(secret);
		jdbc.update("INSERT INTO stream_tickets (token_hash,mission_id,expires_at) VALUES (?,?,?)", sha256(value), missionId,
			// The PostgreSQL driver cannot bind java.time.Instant; OffsetDateTime maps to timestamptz.
			java.time.OffsetDateTime.ofInstant(now.plusSeconds(TTL_SECONDS), java.time.ZoneOffset.UTC));
		return new IssuedTicket(value, TTL_SECONDS);
	}

	public boolean consume(String value, UUID missionId) {
		if (value == null || value.length() > 64) return false;
		return jdbc.update("DELETE FROM stream_tickets WHERE token_hash=? AND mission_id=? AND expires_at>CURRENT_TIMESTAMP", sha256(value), missionId) == 1;
	}
	private String sha256(String value) {
		try { return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(value.getBytes(java.nio.charset.StandardCharsets.UTF_8))); }
		catch (java.security.NoSuchAlgorithmException ex) { throw new IllegalStateException(ex); }
	}

	public record IssuedTicket(String ticket, long expiresIn) { }
}
