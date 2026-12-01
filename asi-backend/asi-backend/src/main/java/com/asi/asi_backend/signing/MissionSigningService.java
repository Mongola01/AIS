package com.asi.asi_backend.signing;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Base64;
import java.util.Map;
import java.util.TreeMap;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

@Service
public class MissionSigningService {
	private final String privateKeyBase64;
	private final String hmacKeyBase64;
	private final String keyId;
	private final String publicKeyBase64;
	private final ObjectMapper mapper;

	public MissionSigningService(@Value("${asi.signing.ed25519-private-key-base64:}") String privateKeyBase64,
		@Value("${asi.signing.hmac-key-base64:}") String hmacKeyBase64,
		@Value("${asi.signing.key-id:}") String keyId, @Value("${asi.signing.ed25519-public-key-base64:}") String publicKeyBase64, ObjectMapper mapper) {
		this.privateKeyBase64 = privateKeyBase64; this.hmacKeyBase64 = hmacKeyBase64; this.keyId = keyId; this.publicKeyBase64 = publicKeyBase64; this.mapper = mapper;
	}

	public Map<String, String> publicKey() {
		if (keyId.isBlank() || publicKeyBase64.isBlank()) throw new IllegalStateException("Mission public key is not configured.");
		return Map.of("keyId", keyId, "algorithm", "Ed25519", "publicKey", publicKeyBase64);
	}

	public SignedManifest sign(String missionId, String payloadJson, String geofenceVersion) {
		if (privateKeyBase64.isBlank() || hmacKeyBase64.isBlank() || keyId.isBlank()) throw new IllegalStateException("Mission signing is not configured.");
		try {
			byte[] privateKey = Base64.getDecoder().decode(privateKeyBase64);
			byte[] hmacKey = Base64.getDecoder().decode(hmacKeyBase64);
			if (hmacKey.length < 32) throw new IllegalStateException("Mission HMAC key must be at least 256 bits.");
			PrivateKey signingKey = KeyFactory.getInstance("Ed25519").generatePrivate(new PKCS8EncodedKeySpec(privateKey));
			JsonNode payload = mapper.readTree(payloadJson);
			TreeMap<String, Object> manifest = new TreeMap<>();
			manifest.put("geofenceVersion", geofenceVersion); manifest.put("issuedAt", java.time.Instant.now().toString()); manifest.put("missionId", missionId);
			manifest.put("payload", sortJson(payload)); manifest.put("schemaVersion", 1);
			byte[] canonical = mapper.writeValueAsBytes(manifest);
			Signature signer = Signature.getInstance("Ed25519"); signer.initSign(signingKey); signer.update(canonical);
			byte[] signature = signer.sign();
			Mac mac = Mac.getInstance("HmacSHA256"); mac.init(new SecretKeySpec(hmacKey, "HmacSHA256"));
			return new SignedManifest(new String(canonical, StandardCharsets.UTF_8), signature, mac.doFinal(canonical), keyId);
		} catch (IllegalStateException ex) { throw ex; }
		catch (Exception ex) { throw new IllegalStateException("Mission signing failed.", ex); }
	}

	public boolean isConfigured() { return !privateKeyBase64.isBlank() && !hmacKeyBase64.isBlank() && !keyId.isBlank(); }

	private Object sortJson(JsonNode node) {
		if (node.isObject()) {
			TreeMap<String, Object> sorted = new TreeMap<>(); node.fields().forEachRemaining(e -> sorted.put(e.getKey(), sortJson(e.getValue()))); return sorted;
		}
		if (node.isArray()) { java.util.ArrayList<Object> values = new java.util.ArrayList<>(); node.forEach(v -> values.add(sortJson(v))); return values; }
		return node;
	}

	public record SignedManifest(String manifestJson, byte[] signature, byte[] hmac, String keyId) { }
}
