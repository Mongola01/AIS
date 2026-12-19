package com.asi.asi_backend.config;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.HttpStatusEntryPoint;
import org.springframework.security.web.authentication.AnonymousAuthenticationFilter;
import com.asi.asi_backend.dronesync.DeviceAuthenticationFilter;
import org.springframework.boot.web.servlet.FilterRegistrationBean;

@Configuration
public class SecurityConfiguration {
	@Bean
	FilterRegistrationBean<DeviceAuthenticationFilter> disableContainerRegistration(DeviceAuthenticationFilter filter) {
		FilterRegistrationBean<DeviceAuthenticationFilter> registration = new FilterRegistrationBean<>(filter);
		registration.setEnabled(false);
		return registration;
	}

	@Bean
	UserDetailsService noDefaultUserAccounts() {
		return new InMemoryUserDetailsManager();
	}

	@Bean
	SecurityFilterChain apiSecurity(HttpSecurity http, DeviceAuthenticationFilter deviceAuthenticationFilter) throws Exception {
		JwtAuthenticationConverter jwtConverter = new JwtAuthenticationConverter();
		jwtConverter.setPrincipalClaimName("sub");
		jwtConverter.setJwtGrantedAuthoritiesConverter((Jwt jwt) -> {
			Object claim = jwt.getClaims().get("permissions");
			if (!(claim instanceof java.util.Collection<?> permissions)) return java.util.List.of();
			java.util.Collection<GrantedAuthority> authorities = permissions.stream()
				.filter(String.class::isInstance)
				.map(String.class::cast)
				.map(permission -> (GrantedAuthority) new SimpleGrantedAuthority(permission))
				.toList();
			return authorities;
		});
		return http
			.csrf(csrf -> csrf.disable())
			.cors(org.springframework.security.config.Customizer.withDefaults())
			.sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
			.authorizeHttpRequests(authorize -> authorize
				.requestMatchers("/api/v1/health", "/api/v1/auth/login", "/api/v1/signing/keys").permitAll()
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/health/ready").hasAuthority("mission:view")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/stream").permitAll()
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/stream/ticket").hasAuthority("mission:view")
				.requestMatchers("/v3/api-docs/**", "/swagger-ui/**", "/swagger-ui.html").permitAll()
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/aircraft").hasAuthority("mission:view")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/places/**").hasAuthority("mission:view")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/missions/sync").hasAuthority("DEVICE")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/missions/**").hasAuthority("mission:view")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/missions/*/submit").hasAuthority("mission:approve")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/missions/*/assign").hasAuthority("mission:approve")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/missions/*/cancel").hasAuthority("mission:approve")
				.requestMatchers(org.springframework.http.HttpMethod.PUT, "/api/v1/missions/**").hasAuthority("mission:create")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/missions/**").hasAuthority("mission:create")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/geofences/**").hasAuthority("mission:view")
				.requestMatchers(org.springframework.http.HttpMethod.PUT, "/api/v1/geofences/**").hasAuthority("geofence:manage")
				.requestMatchers(org.springframework.http.HttpMethod.DELETE, "/api/v1/geofences/**").hasAuthority("geofence:manage")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/commands/**").hasAuthority("mission:execute")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/commands/**").hasAuthority("mission:view")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/telemetry/missions/*/rf/*/review").hasAuthority("rf:review")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/telemetry/missions/*/rf").hasAuthority("rf:record")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/telemetry/missions/*/camera").hasAuthority("rf:record")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/telemetry/ingest", "/api/v1/drone/ack").hasAuthority("DEVICE")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/drone/status").hasAuthority("DEVICE")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/telemetry/**").hasAuthority("mission:view")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/reports/**").hasAuthority("report:view")
				.requestMatchers(org.springframework.http.HttpMethod.POST, "/api/v1/reports/*/export").hasAuthority("report:export")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/devices").hasAuthority("mission:view")
				.requestMatchers(org.springframework.http.HttpMethod.GET, "/api/v1/audit-events").hasAuthority("audit:view")
				.requestMatchers("/api/v1/drone/**").denyAll()
				.anyRequest().denyAll())
			.exceptionHandling(exceptions -> exceptions
				.authenticationEntryPoint(new HttpStatusEntryPoint(HttpStatus.UNAUTHORIZED)))
			.addFilterBefore(deviceAuthenticationFilter, AnonymousAuthenticationFilter.class)
			.oauth2ResourceServer(oauth -> oauth.jwt(jwt -> jwt.jwtAuthenticationConverter(jwtConverter)))
			.build();
	}
}
