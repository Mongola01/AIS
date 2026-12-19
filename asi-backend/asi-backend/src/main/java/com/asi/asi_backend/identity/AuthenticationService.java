package com.asi.asi_backend.identity;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.security.SecureRandom;
import java.util.UUID;
import java.util.regex.Pattern;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import jakarta.servlet.http.HttpServletRequest;

@Service
public class AuthenticationService {
	private static final Pattern USERNAME = Pattern.compile("[\\p{L}\\p{N} .'-]{2,40}");
	private static final Duration MAX_TOKEN_TTL = Duration.ofMinutes(15);
	private static final Map<String, List<String>> ROLE_PERMISSIONS = rolePermissions();
	private static final String DUMMY_PASSWORD = "not-a-real-operator-password";

	private final Map<String, OperatorAccount> accounts;
	private final PasswordEncoder passwordEncoder = new BCryptPasswordEncoder(12);
	private final String dummyPasswordHash = passwordEncoder.encode(DUMMY_PASSWORD);
	private final byte[] dummyTotpSecret = new byte[20];
	private final AuthProperties properties;
	private final JwtEncoder jwtEncoder;
	private final JdbcTemplate jdbcTemplate;
	private final MfaSecretEncryptor mfaSecretEncryptor;
	private final TransactionTemplate transactionTemplate;

	public AuthenticationService(AuthProperties properties, JwtEncoder jwtEncoder, JdbcTemplate jdbcTemplate,
		MfaSecretEncryptor mfaSecretEncryptor, PlatformTransactionManager transactionManager) {
		this.properties = properties;
		this.jwtEncoder = jwtEncoder;
		this.jdbcTemplate = jdbcTemplate;
		this.mfaSecretEncryptor = mfaSecretEncryptor;
		this.transactionTemplate = new TransactionTemplate(transactionManager);
		new SecureRandom().nextBytes(dummyTotpSecret);
		this.accounts = loadAccounts(properties.getOperators());
		synchronizeAccounts();
		if (properties.getAccessTokenTtl() == null || properties.getAccessTokenTtl().isNegative()
			|| properties.getAccessTokenTtl().isZero() || properties.getAccessTokenTtl().compareTo(MAX_TOKEN_TTL) > 0) {
			throw new IllegalStateException("Access token lifetime must be between 1 second and 15 minutes.");
		}
	}

	public LoginResponse login(LoginRequest request, HttpServletRequest httpRequest) {
		String normalizedUsername = request.username().trim().toLowerCase(Locale.ROOT);
		OperatorAccount account = accounts.get(normalizedUsername);
		String submittedPassword = request.password();
		boolean inputSafe = submittedPassword.getBytes(StandardCharsets.UTF_8).length <= 72;
		String passwordForCheck = inputSafe ? submittedPassword : DUMMY_PASSWORD;
		boolean passwordMatches = passwordEncoder.matches(passwordForCheck, account == null ? dummyPasswordHash : account.passwordHash());
		long timeStep = TotpVerifier.matchingTimeStep(account == null ? dummyTotpSecret : account.totpSecret(), request.code(), Instant.now());
		boolean authenticated = inputSafe && passwordMatches && account != null && timeStep >= 0;
		if (!authenticated) {
			writeAuthenticationAudit(normalizedUsername, account, false, httpRequest);
			throw new BadCredentialsException("Authentication failed.");
		}

		if (!claimTotpStep(account, timeStep)) {
			writeAuthenticationAudit(normalizedUsername, account, false, httpRequest);
			throw new BadCredentialsException("Authentication failed.");
		}

		Instant issuedAt = Instant.now();
		Instant expiresAt = issuedAt.plus(properties.getAccessTokenTtl());
		List<String> permissions = ROLE_PERMISSIONS.get(account.role());
		JwtClaimsSet claims = JwtClaimsSet.builder()
			.issuer(properties.getIssuer())
			.audience(List.of(properties.getAudience()))
			.subject(account.username())
			.issuedAt(issuedAt)
			.expiresAt(expiresAt)
			.id(UUID.randomUUID().toString())
			.claim("role", account.role())
			.claim("permissions", permissions)
			.build();
		String token = jwtEncoder.encode(JwtEncoderParameters.from(JwsHeader.with(MacAlgorithm.HS256).keyId("asi-hmac-sha256-v1").build(), claims)).getTokenValue();
		writeAuthenticationAudit(normalizedUsername, account, true, httpRequest);
		return new LoginResponse(token, "Bearer", properties.getAccessTokenTtl().toSeconds(), account.username(), account.role());
	}

	private boolean claimTotpStep(OperatorAccount account, long step) {
		jdbcTemplate.update("DELETE FROM auth_totp_replays WHERE used_at < ?",
			OffsetDateTime.now(ZoneOffset.UTC).minusDays(2));
		try {
			return jdbcTemplate.update("INSERT INTO auth_totp_replays (username, time_step) VALUES (?, ?)",
				account.username().toLowerCase(Locale.ROOT), step) == 1;
		} catch (DuplicateKeyException ex) {
			return false;
		}
	}

	private void writeAuthenticationAudit(String username, OperatorAccount account, boolean success, HttpServletRequest request) {
		Object value = request.getAttribute("correlationId");
		String correlationId = value instanceof String id ? id : UUID.randomUUID().toString();
		String details = success ? "{\"authentication\":\"mfa_succeeded\"}" : "{\"authentication\":\"failed\"}";
		jdbcTemplate.update("INSERT INTO audit_events (id, actor_id, event_type, subject_type, subject_id, outcome, correlation_id, details_json) VALUES (?, ?, ?, 'operator', ?, ?, ?, ?)",
			UUID.randomUUID(), account == null ? null : account.id(), "authentication.login", hashUsername(username),
			success ? "success" : "failure", correlationId, details);
	}

	private String hashUsername(String username) {
		try { return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(username.getBytes(StandardCharsets.UTF_8))); }
		catch (java.security.NoSuchAlgorithmException ex) { throw new IllegalStateException("SHA-256 is unavailable.", ex); }
	}

	private void synchronizeAccounts() {
		transactionTemplate.executeWithoutResult(status -> {
			jdbcTemplate.update("UPDATE operators SET enabled = FALSE, updated_at = CURRENT_TIMESTAMP");
			for (OperatorAccount account : accounts.values()) {
				byte[] encryptedMfa = mfaSecretEncryptor.encrypt(account.totpSecret());
				int updated = jdbcTemplate.update("UPDATE operators SET username = ?, password_hash = ?, role = ?, mfa_secret_encrypted = ?, enabled = TRUE, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
					account.username(), account.passwordHash(), account.role(), encryptedMfa, account.id());
				if (updated == 0) {
					jdbcTemplate.update("INSERT INTO operators (id, username, password_hash, role, mfa_secret_encrypted, enabled) VALUES (?, ?, ?, ?, ?, TRUE)",
						account.id(), account.username(), account.passwordHash(), account.role(), encryptedMfa);
				}
			}
		});
	}

	private Map<String, OperatorAccount> loadAccounts(List<AuthProperties.Operator> configured) {
		Map<String, OperatorAccount> result = new HashMap<>();
		for (AuthProperties.Operator operator : configured) {
			if (operator.getUsername() == null || operator.getUsername().isBlank()) {
				if (hasPartialAccount(operator)) throw new IllegalStateException("An operator account is only partially configured.");
				continue;
			}
			String username = operator.getUsername().trim();
			if (!USERNAME.matcher(username).matches() || operator.getPassword() == null || operator.getPassword().length() < 12
				|| operator.getPassword().getBytes(StandardCharsets.UTF_8).length > 72) {
				throw new IllegalStateException("Configured operator credentials do not meet the required format and length.");
			}
			String role = operator.getRole();
			if (!ROLE_PERMISSIONS.containsKey(role)) throw new IllegalStateException("Configured operator role is not supported.");
			if (operator.getTotpSecret() == null) throw new IllegalStateException("Configured operator requires a TOTP secret.");
			byte[] secret;
			try { secret = TotpVerifier.decodeSecret(operator.getTotpSecret()); }
			catch (IllegalArgumentException ex) { throw new IllegalStateException("Configured operator MFA secret is invalid."); }
			if (secret.length < 20) throw new IllegalStateException("Configured operator MFA secret must contain at least 160 bits.");
			String normalized = username.toLowerCase(Locale.ROOT);
			UUID id = UUID.nameUUIDFromBytes(("asi.operator:" + normalized).getBytes(StandardCharsets.UTF_8));
			OperatorAccount account = new OperatorAccount(id, username, passwordEncoder.encode(operator.getPassword()), role, secret);
			if (result.putIfAbsent(normalized, account) != null) throw new IllegalStateException("Configured operator usernames must be unique.");
		}
		return Map.copyOf(result);
	}

	private boolean hasPartialAccount(AuthProperties.Operator operator) {
		return (operator.getPassword() != null && !operator.getPassword().isBlank())
			|| (operator.getTotpSecret() != null && !operator.getTotpSecret().isBlank());
	}

	private static Map<String, List<String>> rolePermissions() {
		Map<String, List<String>> roles = new HashMap<>();
		roles.put("mission_commander", List.of("mission:view", "mission:create", "mission:approve", "mission:execute",
			"mission:abort", "rf:view", "rf:review", "rf:record", "report:view", "report:export", "system:configure", "geofence:manage", "audit:view"));
		// Analysts plan no missions of their own; mission:view_all lets them read (never change) every mission.
		roles.put("spectrum_analyst", List.of("mission:view", "mission:view_all", "rf:view", "rf:review", "rf:record", "rf:export", "report:view"));
		return Map.copyOf(roles);
	}

	private record OperatorAccount(UUID id, String username, String passwordHash, String role, byte[] totpSecret) { }
}
