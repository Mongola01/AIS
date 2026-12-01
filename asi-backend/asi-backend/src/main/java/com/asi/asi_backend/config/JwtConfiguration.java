package com.asi.asi_backend.config;

import java.util.Base64;

import javax.crypto.SecretKey;
import javax.crypto.spec.SecretKeySpec;

import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.oauth2.core.OAuth2Error;
import org.springframework.security.oauth2.core.OAuth2TokenValidator;
import org.springframework.security.oauth2.core.OAuth2TokenValidatorResult;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.oauth2.jwt.NimbusJwtEncoder;

import com.asi.asi_backend.identity.AuthProperties;

import com.nimbusds.jose.jwk.JWKSet;
import com.nimbusds.jose.jwk.OctetSequenceKey;
import com.nimbusds.jose.jwk.source.ImmutableJWKSet;
import com.nimbusds.jose.proc.SecurityContext;

@Configuration
@EnableConfigurationProperties(AuthProperties.class)
public class JwtConfiguration {
	private static final String KEY_ID = "asi-hmac-sha256-v1";
	private final AuthProperties properties;

	public JwtConfiguration(AuthProperties properties) {
		this.properties = properties;
	}

	@Bean
	SecretKey jwtSecretKey() {
		try {
			byte[] key = Base64.getDecoder().decode(properties.getJwtSecretBase64());
			if (key.length < 32) {
				throw new IllegalStateException("ASI_JWT_SECRET_BASE64 must decode to at least 32 bytes.");
			}
			return new SecretKeySpec(key, "HmacSHA256");
		} catch (IllegalArgumentException ex) {
			throw new IllegalStateException("ASI_JWT_SECRET_BASE64 must be valid Base64 and at least 32 bytes.");
		}
	}

	@Bean
	JwtEncoder jwtEncoder(SecretKey jwtSecretKey) {
		OctetSequenceKey jwk = new OctetSequenceKey.Builder(jwtSecretKey)
			.keyID(KEY_ID)
			.algorithm(com.nimbusds.jose.JWSAlgorithm.HS256)
			.build();
		return new NimbusJwtEncoder(new ImmutableJWKSet<SecurityContext>(new JWKSet(jwk)));
	}

	@Bean
	JwtDecoder jwtDecoder(SecretKey jwtSecretKey) {
		NimbusJwtDecoder decoder = NimbusJwtDecoder.withSecretKey(jwtSecretKey)
			.macAlgorithm(MacAlgorithm.HS256)
			.build();
		OAuth2TokenValidator<Jwt> issuerValidator = JwtValidators.createDefaultWithIssuer(properties.getIssuer());
		OAuth2TokenValidator<Jwt> audienceValidator = jwt -> jwt.getAudience().contains(properties.getAudience())
			? OAuth2TokenValidatorResult.success()
			: OAuth2TokenValidatorResult.failure(new OAuth2Error("invalid_token", "Invalid token audience.", null));
		decoder.setJwtValidator(jwt -> {
			OAuth2TokenValidatorResult issuerResult = issuerValidator.validate(jwt);
			if (issuerResult.hasErrors()) return issuerResult;
			return audienceValidator.validate(jwt);
		});
		return decoder;
	}
}
