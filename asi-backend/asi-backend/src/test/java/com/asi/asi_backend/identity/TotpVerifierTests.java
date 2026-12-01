package com.asi.asi_backend.identity;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Instant;

import org.junit.jupiter.api.Test;

class TotpVerifierTests {
	private static final String RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

	@Test
	void matchesRfc6238SixDigitVector() {
		byte[] secret = TotpVerifier.decodeSecret(RFC_SECRET);
		assertEquals("287082", TotpVerifier.code(secret, 1));
		assertEquals(1, TotpVerifier.matchingTimeStep(secret, "287082", Instant.ofEpochSecond(59)));
	}

	@Test
	void rejectsWrongTotpCode() {
		byte[] secret = TotpVerifier.decodeSecret(RFC_SECRET);
		assertTrue(TotpVerifier.matchingTimeStep(secret, "000000", Instant.ofEpochSecond(59)) < 0);
	}
}
