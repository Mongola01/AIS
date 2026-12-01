package com.asi.asi_backend.mission;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;

public record MissionAssignmentRequest(@NotBlank @Pattern(regexp = "[A-Za-z0-9._-]{1,64}") String aircraftId) { }
