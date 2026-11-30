package com.asi.asi_backend.identity;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Arrays;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

final class TotpVerifier {
	private static final String BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	private static final long STEP_SECONDS = 30;

	private TotpVerifier() { }

	static byte[] decodeSecret(String secret) {
		String normalized = secret.replace("=", "").replace(" ", "").toUpperCase(java.util.Locale.ROOT);
		if (normalized.isEmpty() || !normalized.matches("[A-Z2-7]+")) {
			throw new IllegalArgumentException("MFA secret must be Base32.");
		}
		ByteBuffer output = ByteBuffer.allocate(normalized.length() * 5 / 8);
		int buffer = 0;
		int bits = 0;
		for (char c : normalized.toCharArray()) {
			buffer = (buffer << 5) | BASE32.indexOf(c);
			bits += 5;
			if (bits >= 8) {
				output.put((byte) (buffer >> (bits - 8)));
				bits -= 8;
			}
		}
		return Arrays.copyOf(output.array(), output.position());
	}

	static long matchingTimeStep(byte[] secret, String suppliedCode, Instant now) {
		long currentStep = now.getEpochSecond() / STEP_SECONDS;
		byte[] supplied = suppliedCode.getBytes(StandardCharsets.US_ASCII);
		for (long step = currentStep - 1; step <= currentStep + 1; step++) {
			if (step >= 0 && MessageDigest.isEqual(code(secret, step).getBytes(StandardCharsets.US_ASCII), supplied)) {
				return step;
			}
		}
		return -1;
	}

	static String code(byte[] secret, long timeStep) {
		try {
			Mac mac = Mac.getInstance("HmacSHA1");
			mac.init(new SecretKeySpec(secret, "HmacSHA1"));
			byte[] hash = mac.doFinal(ByteBuffer.allocate(Long.BYTES).putLong(timeStep).array());
			int offset = hash[hash.length - 1] & 0x0f;
			int binary = ((hash[offset] & 0x7f) << 24) | ((hash[offset + 1] & 0xff) << 16)
				| ((hash[offset + 2] & 0xff) << 8) | (hash[offset + 3] & 0xff);
			return String.format(java.util.Locale.ROOT, "%06d", binary % 1_000_000);
		} catch (java.security.GeneralSecurityException ex) {
			throw new IllegalStateException("TOTP cryptography is unavailable.", ex);
		}
	}
}
