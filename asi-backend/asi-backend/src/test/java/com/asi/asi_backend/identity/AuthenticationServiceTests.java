package com.asi.asi_backend.identity;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwtException;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.mock.web.MockHttpServletRequest;

@SpringBootTest
@ActiveProfiles("test")
class AuthenticationServiceTests {
	private static final String USERNAME = "test-commander";
	private static final String PASSWORD = "test-password-long-enough";
	private static final String MFA_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

	@Autowired private AuthenticationService authenticationService;
	@Autowired private JwtDecoder jwtDecoder;
	@Autowired private JwtEncoder jwtEncoder;

	@Test
	void loginRequiresPasswordAndTotpAndPreventsTotpReplay() {
		String code = TotpVerifier.code(TotpVerifier.decodeSecret(MFA_SECRET), Instant.now().getEpochSecond() / 30);
		MockHttpServletRequest request = request();
		LoginResponse response = authenticationService.login(new LoginRequest(USERNAME, PASSWORD, code), request);
		Jwt jwt = jwtDecoder.decode(response.accessToken());

		assertEquals("mission_commander", jwt.getClaimAsString("role"));
		assertTrue(jwt.getClaimAsStringList("permissions").contains("mission:approve"));
		assertEquals("asi-test-client", jwt.getAudience().getFirst());
		assertEquals("test-commander", response.name());
		assertThrows(BadCredentialsException.class,
			() -> authenticationService.login(new LoginRequest(USERNAME, PASSWORD, code), request()));
		assertThrows(BadCredentialsException.class,
			() -> authenticationService.login(new LoginRequest(USERNAME, "incorrect-password", code), request()));
	}

	@Test
	void jwtDecoderRejectsExpiredAndTamperedTokens() {
		Instant now = Instant.now();
		JwtClaimsSet expiredClaims = JwtClaimsSet.builder().issuer("asi-test").audience(List.of("asi-test-client"))
			.subject(USERNAME).issuedAt(now.minusSeconds(120)).expiresAt(now.minusSeconds(60)).id(UUID.randomUUID().toString()).build();
		String expired = jwtEncoder.encode(JwtEncoderParameters.from(JwsHeader.with(MacAlgorithm.HS256).build(), expiredClaims)).getTokenValue();
		assertThrows(JwtException.class, () -> jwtDecoder.decode(expired));

		JwtClaimsSet validClaims = JwtClaimsSet.builder().issuer("asi-test").audience(List.of("asi-test-client"))
			.subject(USERNAME).issuedAt(now).expiresAt(now.plusSeconds(60)).id(UUID.randomUUID().toString()).build();
		String valid = jwtEncoder.encode(JwtEncoderParameters.from(JwsHeader.with(MacAlgorithm.HS256).build(), validClaims)).getTokenValue();
		int payloadStart = valid.indexOf('.') + 1;
		char payloadFirst = valid.charAt(payloadStart);
		String tampered = valid.substring(0, payloadStart) + (payloadFirst == 'a' ? 'b' : 'a') + valid.substring(payloadStart + 1);
		assertThrows(JwtException.class, () -> jwtDecoder.decode(tampered));
	}

	private MockHttpServletRequest request() {
		MockHttpServletRequest request = new MockHttpServletRequest();
		request.setAttribute("correlationId", UUID.randomUUID().toString());
		return request;
	}
}
