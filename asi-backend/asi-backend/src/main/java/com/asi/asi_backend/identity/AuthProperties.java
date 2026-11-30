package com.asi.asi_backend.identity;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties(prefix = "asi.auth")
public class AuthProperties {
	private String issuer;
	private String audience;
	private String jwtSecretBase64;
	private String mfaEncryptionKeyBase64;
	private Duration accessTokenTtl = Duration.ofMinutes(10);
	private List<Operator> operators = new ArrayList<>();

	public String getIssuer() { return issuer; }
	public void setIssuer(String issuer) { this.issuer = issuer; }
	public String getAudience() { return audience; }
	public void setAudience(String audience) { this.audience = audience; }
	public String getJwtSecretBase64() { return jwtSecretBase64; }
	public void setJwtSecretBase64(String jwtSecretBase64) { this.jwtSecretBase64 = jwtSecretBase64; }
	public String getMfaEncryptionKeyBase64() { return mfaEncryptionKeyBase64; }
	public void setMfaEncryptionKeyBase64(String mfaEncryptionKeyBase64) { this.mfaEncryptionKeyBase64 = mfaEncryptionKeyBase64; }
	public Duration getAccessTokenTtl() { return accessTokenTtl; }
	public void setAccessTokenTtl(Duration accessTokenTtl) { this.accessTokenTtl = accessTokenTtl; }
	public List<Operator> getOperators() { return operators; }
	public void setOperators(List<Operator> operators) { this.operators = operators; }

	public static class Operator {
		private String username;
		private String password;
		private String role;
		private String totpSecret;

		public String getUsername() { return username; }
		public void setUsername(String username) { this.username = username; }
		public String getPassword() { return password; }
		public void setPassword(String password) { this.password = password; }
		public String getRole() { return role; }
		public void setRole(String role) { this.role = role; }
		public String getTotpSecret() { return totpSecret; }
		public void setTotpSecret(String totpSecret) { this.totpSecret = totpSecret; }
	}
}
