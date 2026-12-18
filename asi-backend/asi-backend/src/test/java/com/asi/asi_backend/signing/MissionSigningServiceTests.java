package com.asi.asi_backend.signing;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

class MissionSigningServiceTests {
	@Test
	void generatedManifestHasVerifiableEd25519AndHmacAuthenticators() throws Exception {
		var generator = KeyPairGenerator.getInstance("Ed25519");
		var pair = generator.generateKeyPair();
		byte[] hmacKey = new byte[32]; new java.security.SecureRandom().nextBytes(hmacKey);
		var service = new MissionSigningService(Base64.getEncoder().encodeToString(pair.getPrivate().getEncoded()),
			Base64.getEncoder().encodeToString(hmacKey), "test-key", Base64.getEncoder().encodeToString(pair.getPublic().getEncoded()), new ObjectMapper());
		var signed = service.sign("mission-1", "{\"z\":2,\"a\":1}", "fence-v1");
		byte[] bytes = signed.manifestJson().getBytes(StandardCharsets.UTF_8);
		Signature verifier = Signature.getInstance("Ed25519"); verifier.initVerify(pair.getPublic()); verifier.update(bytes);
		assertTrue(verifier.verify(signed.signature()));
		Mac mac = Mac.getInstance("HmacSHA256"); mac.init(new SecretKeySpec(hmacKey, "HmacSHA256"));
		assertArrayEquals(mac.doFinal(bytes), signed.hmac());
		assertTrue(signed.manifestJson().indexOf("\"a\"") < signed.manifestJson().indexOf("\"z\""));
	}
}
