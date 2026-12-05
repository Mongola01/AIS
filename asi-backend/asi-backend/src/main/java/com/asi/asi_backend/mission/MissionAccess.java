package com.asi.asi_backend.mission;

import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

/**
 * Read access to missions and their records. Every write path stays owner-only; this only widens reads for
 * operators whose role carries {@value #VIEW_ALL} (spectrum analysts, who review detections on missions
 * planned by commanders). Missions an operator may not read answer 404, as before.
 */
@Component
public class MissionAccess {
	public static final String VIEW_ALL = "mission:view_all";
	private final JdbcTemplate jdbc;

	public MissionAccess(JdbcTemplate jdbc) { this.jdbc = jdbc; }

	public static UUID operatorId(Jwt jwt) {
		return UUID.nameUUIDFromBytes(("asi.operator:" + jwt.getSubject().trim().toLowerCase(Locale.ROOT)).getBytes(StandardCharsets.UTF_8));
	}

	/** True when the current request's authorities allow reading every operator's missions. */
	public static boolean canViewAll() {
		Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
		return authentication != null && authentication.getAuthorities().stream().anyMatch(a -> VIEW_ALL.equals(a.getAuthority()));
	}

	public boolean canRead(UUID missionId, Jwt jwt) {
		Integer count = canViewAll()
			? jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=?", Integer.class, missionId)
			: jdbc.queryForObject("SELECT COUNT(*) FROM missions WHERE id=? AND owner_id=?", Integer.class, missionId, operatorId(jwt));
		return count != null && count > 0;
	}

	public void ensureReadable(UUID missionId, Jwt jwt) {
		if (!canRead(missionId, jwt)) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
	}
}
