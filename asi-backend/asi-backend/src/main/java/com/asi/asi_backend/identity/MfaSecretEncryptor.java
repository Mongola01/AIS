package com.asi.asi_backend.identity;

import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

import org.springframework.stereotype.Component;

@Component
public class MfaSecretEncryptor {
	private static final int NONCE_BYTES = 12;
	private static final int TAG_BITS = 128;
	private final SecretKeySpec key;
	private final SecureRandom secureRandom = new SecureRandom();

	public MfaSecretEncryptor(AuthProperties properties) {
		try {
			byte[] material = Base64.getDecoder().decode(properties.getMfaEncryptionKeyBase64());
			if (material.length != 32) throw new IllegalStateException("ASI_MFA_ENCRYPTION_KEY_BASE64 must decode to exactly 32 bytes.");
			this.key = new SecretKeySpec(material, "AES");
			Arrays.fill(material, (byte) 0);
		} catch (IllegalArgumentException ex) {
			throw new IllegalStateException("ASI_MFA_ENCRYPTION_KEY_BASE64 must be valid Base64 and exactly 32 bytes.");
		}
	}

	public byte[] encrypt(byte[] plaintext) {
		byte[] nonce = new byte[NONCE_BYTES];
		secureRandom.nextBytes(nonce);
		try {
			Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
			cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, nonce));
			byte[] ciphertext = cipher.doFinal(plaintext);
			byte[] output = Arrays.copyOf(nonce, nonce.length + ciphertext.length);
			System.arraycopy(ciphertext, 0, output, nonce.length, ciphertext.length);
			return output;
		} catch (GeneralSecurityException ex) {
			throw new IllegalStateException("MFA secret encryption failed.", ex);
		}
	}
}
