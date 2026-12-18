package com.asi.asi_backend.telemetry;

import java.util.List;
import java.util.UUID;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

public record TelemetryBatchRequest(UUID missionId,
	@NotNull @Size(max = 500) List<Telemetry> telemetry,
	@NotNull @Size(max = 1000) List<RadioDetection> rfDetections,
	@NotNull @Size(max = 500) List<VisualDetection> cameraDetections,
	@Size(max = 100) List<OperationalEvent> events) {
	public record Telemetry(@NotNull @DecimalMin("0") Long seq, @NotNull @DecimalMin("946684800000") Long t,
		@NotNull @DecimalMin("-90") @DecimalMax("90") Double lat, @NotNull @DecimalMin("-180") @DecimalMax("180") Double lng,
		@NotNull @DecimalMin("-1000") @DecimalMax("10000") Double alt, @NotNull @Pattern(regexp = "AGL|HOME_RELATIVE|AMSL|unknown") String altitudeReference,
		@DecimalMin("0") @DecimalMax("359.999") Double heading,
		@DecimalMin("0") @DecimalMax("100") Double speed, @DecimalMin("0") @DecimalMax("100") Double battery,
		@DecimalMin("0") @DecimalMax("100") Double voltage, @DecimalMin("-80") @DecimalMax("200") Double tempC,
		@DecimalMin("-180") @DecimalMax("0") Double lteDbm,
		@NotNull @Pattern(regexp = "live|recovered|historical") String source) { }
	public record RadioDetection(@NotBlank @Size(max = 64) String id, @NotNull @DecimalMin("0") Long seq,
		@NotNull @DecimalMin("100") @DecimalMax("6000") Double freqMHz, @NotNull @DecimalMin("-160") @DecimalMax("30") Double dbm,
		@NotNull @DecimalMin("-90") @DecimalMax("90") Double lat, @NotNull @DecimalMin("-180") @DecimalMax("180") Double lng,
		@NotNull @DecimalMin("946684800000") Long t, @NotNull @DecimalMin("0") @DecimalMax("1") Double confidence,
		@NotBlank @Size(max = 120) String classification) { }
	public record VisualDetection(@NotBlank @Size(max = 64) String id, @NotBlank @Pattern(regexp = "Human|Antenna|Obstacle|Structure|Radio equipment") String label,
		@NotNull @DecimalMin("0") @DecimalMax("1") Double confidence, @NotNull @DecimalMin("-90") @DecimalMax("90") Double lat,
		@NotNull @DecimalMin("-180") @DecimalMax("180") Double lng, @NotNull @DecimalMin("946684800000") Long t) { }
	public record OperationalEvent(@NotNull UUID id, @NotNull @DecimalMin("946684800000") Long t,
		@NotBlank @Pattern(regexp = "info|ok|warn|crit") String level, @NotBlank @Size(max = 500) String text) { }
}
