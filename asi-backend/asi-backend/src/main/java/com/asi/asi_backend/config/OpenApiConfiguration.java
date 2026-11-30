package com.asi.asi_backend.config;

import io.swagger.v3.oas.models.Components;
import io.swagger.v3.oas.models.OpenAPI;
import io.swagger.v3.oas.models.info.Info;
import io.swagger.v3.oas.models.security.SecurityScheme;
import io.swagger.v3.oas.models.security.SecurityRequirement;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class OpenApiConfiguration {
	@Bean
	OpenAPI asiOpenApi() {
		return new OpenAPI()
			.info(new Info().title("ASI-AIHS Ground Control Station API").description("Versioned API for operator authentication, mission planning, aircraft synchronization, telemetry, geofences, commands, and compliance reports. Operator endpoints use a JWT bearer token. Aircraft endpoints use signed device headers. Use the Authorize button to enter a JWT for operator operations.").version("v1"))
			.components(new Components()
				.addSecuritySchemes("OperatorBearer", new SecurityScheme().type(SecurityScheme.Type.HTTP).scheme("bearer").bearerFormat("JWT"))
				.addSecuritySchemes("AircraftId", new SecurityScheme().type(SecurityScheme.Type.APIKEY).in(SecurityScheme.In.HEADER).name("X-Device-Id"))
				.addSecuritySchemes("AircraftTimestamp", new SecurityScheme().type(SecurityScheme.Type.APIKEY).in(SecurityScheme.In.HEADER).name("X-Device-Timestamp"))
				.addSecuritySchemes("AircraftSignature", new SecurityScheme().type(SecurityScheme.Type.APIKEY).in(SecurityScheme.In.HEADER).name("X-Device-Signature")));
	}
}
