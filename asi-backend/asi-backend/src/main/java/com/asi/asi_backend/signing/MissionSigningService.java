package com.asi.asi_backend.signing;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.EdECPrivateKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.Map;
import java.util.TreeMap;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/**
 * Ed25519 signing of mission manifests and of the device-facing documents derived from them
 * (mission assignments and commands, see DEVICE_API.md).
 *
 * <p>The public key served at {@code GET /signing/keys} is the configured
 * {@code asi.signing.ed25519-public-key-base64}; when that is not set it is derived from the private key. When both are
 * set they must form a key pair, otherwise startup fails: aircraft would reject every signature.
 *
 * <p>Commands are signed with a <b>separate</b> Ed25519 key (purpose {@code command}) so that an aircraft can refuse a
 * mission key used for a command and vice versa. Configure {@code asi.signing.command-ed25519-private-key-base64} and
 * {@code asi.signing.command-key-id} in production. If no command key is configured, a distinct key is derived from the
 * mission private key (HMAC-SHA256 with a fixed purpose label) so development set-ups work; a warning is logged because
 * the two keys then share one secret. A command key equal to the mission key, or with the same key id, is refused.
 */
@Service
public class MissionSigningService {
	private final String privateKeyBase64;
	private final String hmacKeyBase64;
	private final String keyId;
	private final String publicKeyBase64;
	private final ObjectMapper mapper;
	private java.time.Duration assignmentTtl = java.time.Duration.ofHours(24);
	private String commandPrivateKeyConfigured = "";
	private String commandKeyIdConfigured = "";
	private volatile CommandKey commandKey;
	private static final org.slf4j.Logger LOGGER = org.slf4j.LoggerFactory.getLogger(MissionSigningService.class);
	private static final byte[] ED25519_PKCS8_PREFIX = java.util.HexFormat.of().parseHex("302e020100300506032b657004220420");

	public MissionSigningService(@Value("${asi.signing.ed25519-private-key-base64:}") String privateKeyBase64,
		@Value("${asi.signing.hmac-key-base64:}") String hmacKeyBase64,
		@Value("${asi.signing.key-id:}") String keyId, @Value("${asi.signing.ed25519-public-key-base64:}") String publicKeyBase64, ObjectMapper mapper) {
		this.privateKeyBase64 = privateKeyBase64; this.hmacKeyBase64 = hmacKeyBase64; this.keyId = keyId; this.mapper = mapper;
		this.publicKeyBase64 = resolvePublicKey(privateKeyBase64, publicKeyBase64);
	}

	/**
	 * Verification keys. The top-level fields describe the mission key (unchanged contract); {@code keys} lists every key
	 * with its {@code purpose} ({@code mission} or {@code command}).
	 */
	public Map<String, Object> publicKey() {
		if (keyId.isBlank() || publicKeyBase64.isBlank()) throw new IllegalStateException("Mission public key is not configured.");
		Map<String, Object> mission = Map.of("keyId", keyId, "algorithm", "Ed25519", "publicKey", publicKeyBase64, "purpose", "mission");
		java.util.List<Map<String, Object>> keys = new java.util.ArrayList<>(java.util.List.of(mission));
		CommandKey command = commandKey();
		if (command != null) keys.add(Map.of("keyId", command.keyId(), "algorithm", "Ed25519", "publicKey", command.publicKeyBase64(), "purpose", "command"));
		Map<String, Object> body = new java.util.LinkedHashMap<>(mission);
		body.put("keys", keys);
		return body;
	}

	@Value("${asi.signing.command-ed25519-private-key-base64:}")
	public void setCommandPrivateKey(String value) { this.commandPrivateKeyConfigured = value == null ? "" : value.trim(); this.commandKey = null; }

	@Value("${asi.signing.command-key-id:}")
	public void setCommandKeyId(String value) { this.commandKeyIdConfigured = value == null ? "" : value.trim(); this.commandKey = null; }

	/** Fails start-up when the command key is invalid or not separated from the mission key. */
	@jakarta.annotation.PostConstruct
	void validateCommandKey() {
		CommandKey key = commandKey();
		if (key != null && key.derived()) LOGGER.warn("No command signing key configured: using a key derived from the mission key (key id {}). Provision ASI_COMMAND_ED25519_PRIVATE_KEY_BASE64 for production.", key.keyId());
	}

	public boolean canSignCommands() { return commandKey() != null; }

	/** Signs a command authorisation with the command key (never the mission key). */
	public SignedDocument signCommandDocument(Map<String, ?> document) {
		CommandKey key = commandKey();
		if (key == null) throw new IllegalStateException("Command signing is not configured.");
		try {
			byte[] canonical = mapper.writeValueAsBytes(sortJson(mapper.valueToTree(document)));
			return new SignedDocument(new String(canonical, StandardCharsets.UTF_8), Base64.getEncoder().encodeToString(ed25519(key.privateKeyBase64(), canonical)), key.keyId());
		} catch (IllegalStateException ex) { throw ex; }
		catch (Exception ex) { throw new IllegalStateException("Command signing failed.", ex); }
	}

	private CommandKey commandKey() {
		CommandKey key = commandKey;
		if (key != null) return key;
		synchronized (this) {
			if (commandKey != null) return commandKey;
			String privateKey = commandPrivateKeyConfigured;
			boolean derived = false;
			if (privateKey.isBlank()) {
				if (privateKeyBase64.isBlank()) return null;
				privateKey = deriveCommandPrivateKey(privateKeyBase64);
				derived = true;
			}
			String id = !commandKeyIdConfigured.isBlank() ? commandKeyIdConfigured : (keyId.isBlank() ? "" : keyId + "-cmd");
			if (id.isBlank()) return null;
			if (id.equals(keyId)) throw new IllegalStateException("asi.signing.command-key-id must differ from the mission key id.");
			String publicKey = resolvePublicKey(privateKey, "");
			if (publicKey.equals(publicKeyBase64)) throw new IllegalStateException("The command signing key must differ from the mission signing key.");
			commandKey = new CommandKey(id, privateKey, publicKey, derived);
			return commandKey;
		}
	}

	static String deriveCommandPrivateKey(String missionPrivateKeyBase64) {
		try {
			PrivateKey mission = KeyFactory.getInstance("Ed25519").generatePrivate(new PKCS8EncodedKeySpec(Base64.getDecoder().decode(missionPrivateKeyBase64)));
			byte[] seed = ((EdECPrivateKey) mission).getBytes().orElseThrow();
			Mac mac = Mac.getInstance("HmacSHA256"); mac.init(new SecretKeySpec(seed, "HmacSHA256"));
			byte[] commandSeed = mac.doFinal("asi.command-signing.v1".getBytes(StandardCharsets.UTF_8));
			byte[] pkcs8 = new byte[ED25519_PKCS8_PREFIX.length + 32];
			System.arraycopy(ED25519_PKCS8_PREFIX, 0, pkcs8, 0, ED25519_PKCS8_PREFIX.length);
			System.arraycopy(commandSeed, 0, pkcs8, ED25519_PKCS8_PREFIX.length, 32);
			return Base64.getEncoder().encodeToString(pkcs8);
		} catch (Exception ex) { throw new IllegalStateException("Command key derivation failed.", ex); }
	}

	private record CommandKey(String keyId, String privateKeyBase64, String publicKeyBase64, boolean derived) { }

	public SignedManifest sign(String missionId, String payloadJson, String geofenceVersion) {
		if (privateKeyBase64.isBlank() || hmacKeyBase64.isBlank() || keyId.isBlank()) throw new IllegalStateException("Mission signing is not configured.");
		try {
			byte[] hmacKey = Base64.getDecoder().decode(hmacKeyBase64);
			if (hmacKey.length < 32) throw new IllegalStateException("Mission HMAC key must be at least 256 bits.");
			JsonNode payload = mapper.readTree(payloadJson);
			TreeMap<String, Object> manifest = new TreeMap<>();
			manifest.put("geofenceVersion", geofenceVersion); manifest.put("issuedAt", java.time.Instant.now().toString()); manifest.put("missionId", missionId);
			manifest.put("payload", sortJson(payload)); manifest.put("schemaVersion", 1);
			byte[] canonical = mapper.writeValueAsBytes(manifest);
			byte[] signature = ed25519(canonical);
			Mac mac = Mac.getInstance("HmacSHA256"); mac.init(new SecretKeySpec(hmacKey, "HmacSHA256"));
			return new SignedManifest(new String(canonical, StandardCharsets.UTF_8), signature, mac.doFinal(canonical), keyId);
		} catch (IllegalStateException ex) { throw ex; }
		catch (Exception ex) { throw new IllegalStateException("Mission signing failed.", ex); }
	}

	/**
	 * Signs a device-facing document: canonical JSON (keys sorted at every level, Jackson compact form) and an Ed25519
	 * signature over exactly those UTF-8 bytes. Signing is deterministic, so the same document always yields the same bytes
	 * and signature (sync ETags stay stable).
	 */
	public SignedDocument signDocument(Map<String, ?> document) {
		if (!canSignDocuments()) throw new IllegalStateException("Mission signing is not configured.");
		try {
			byte[] canonical = mapper.writeValueAsBytes(sortJson(mapper.valueToTree(document)));
			return new SignedDocument(new String(canonical, StandardCharsets.UTF_8), Base64.getEncoder().encodeToString(ed25519(canonical)), keyId);
		} catch (IllegalStateException ex) { throw ex; }
		catch (Exception ex) { throw new IllegalStateException("Document signing failed.", ex); }
	}

	/** Validity of a signed mission assignment, counted from the assignment time. */
	public java.time.Duration assignmentTtl() { return assignmentTtl; }

	@Value("${asi.signing.assignment-ttl:PT24H}")
	public void setAssignmentTtl(java.time.Duration ttl) {
		if (ttl == null || ttl.isNegative() || ttl.isZero()) throw new IllegalStateException("asi.signing.assignment-ttl must be positive.");
		this.assignmentTtl = ttl;
	}

	public boolean isConfigured() { return !privateKeyBase64.isBlank() && !hmacKeyBase64.isBlank() && !keyId.isBlank(); }

	public boolean canSignDocuments() { return !privateKeyBase64.isBlank() && !keyId.isBlank(); }

	private byte[] ed25519(byte[] data) throws Exception { return ed25519(privateKeyBase64, data); }

	private static byte[] ed25519(String privateKey, byte[] data) throws Exception {
		PrivateKey signingKey = KeyFactory.getInstance("Ed25519").generatePrivate(new PKCS8EncodedKeySpec(Base64.getDecoder().decode(privateKey)));
		Signature signer = Signature.getInstance("Ed25519"); signer.initSign(signingKey); signer.update(data);
		return signer.sign();
	}

	private Object sortJson(JsonNode node) {
		if (node.isObject()) {
			TreeMap<String, Object> sorted = new TreeMap<>(); node.fields().forEachRemaining(e -> sorted.put(e.getKey(), sortJson(e.getValue()))); return sorted;
		}
		if (node.isArray()) { java.util.ArrayList<Object> values = new java.util.ArrayList<>(); node.forEach(v -> values.add(sortJson(v))); return values; }
		return node;
	}

	static String resolvePublicKey(String privateKeyBase64, String configuredPublicKeyBase64) {
		if (privateKeyBase64 == null || privateKeyBase64.isBlank()) return configuredPublicKeyBase64 == null ? "" : configuredPublicKeyBase64;
		String derived;
		try { derived = Base64.getEncoder().encodeToString(derivePublicKey(privateKeyBase64).getEncoded()); }
		catch (Exception ex) { throw new IllegalStateException("Configured mission Ed25519 private key is invalid.", ex); }
		if (configuredPublicKeyBase64 != null && !configuredPublicKeyBase64.isBlank()) {
			byte[] configured;
			try { configured = Base64.getDecoder().decode(configuredPublicKeyBase64.trim()); }
			catch (IllegalArgumentException ex) { throw new IllegalStateException("Configured mission Ed25519 public key is not Base64."); }
			if (!java.security.MessageDigest.isEqual(configured, Base64.getDecoder().decode(derived)))
				throw new IllegalStateException("Configured mission Ed25519 public key does not match the private key.");
		}
		return derived;
	}

	/** Ed25519 public key for a PKCS#8 private key: regenerates the key pair from the private seed (RFC 8032 key generation). */
	static PublicKey derivePublicKey(String privateKeyBase64) throws Exception {
		PrivateKey privateKey = KeyFactory.getInstance("Ed25519").generatePrivate(new PKCS8EncodedKeySpec(Base64.getDecoder().decode(privateKeyBase64)));
		byte[] seed = ((EdECPrivateKey) privateKey).getBytes().orElseThrow(() -> new IllegalStateException("Private key bytes are unavailable."));
		KeyPairGenerator generator = KeyPairGenerator.getInstance("Ed25519");
		generator.initialize(255, new SeedRandom(seed));
		PublicKey publicKey = generator.generateKeyPair().getPublic();
		// Self-check: a signature by the configured private key must verify with the derived public key.
		byte[] probe = "asi-ed25519-key-check".getBytes(StandardCharsets.UTF_8);
		Signature signer = Signature.getInstance("Ed25519"); signer.initSign(privateKey); signer.update(probe);
		Signature verifier = Signature.getInstance("Ed25519");
		verifier.initVerify(KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(publicKey.getEncoded())));
		verifier.update(probe);
		if (!verifier.verify(signer.sign())) throw new IllegalStateException("Derived Ed25519 public key failed verification.");
		return publicKey;
	}

	/** Supplies the private seed to the key pair generator exactly once. */
	private static final class SeedRandom extends SecureRandom {
		private static final long serialVersionUID = 1L;
		private final byte[] seed;
		private boolean used;
		SeedRandom(byte[] seed) { this.seed = seed.clone(); }
		@Override public void nextBytes(byte[] bytes) {
			if (used || bytes.length != seed.length) throw new IllegalStateException("Unexpected key generation request.");
			System.arraycopy(seed, 0, bytes, 0, seed.length); used = true;
		}
	}

	public record SignedManifest(String manifestJson, byte[] signature, byte[] hmac, String keyId) { }

	public record SignedDocument(String json, String signatureBase64, String keyId) { }
}
