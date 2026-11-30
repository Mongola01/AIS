package com.asi.asi_backend.command;

import java.util.UUID;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;

public record CreateCommandRequest(@NotNull UUID missionId,
	@NotNull @Pattern(regexp = "loiter|rtl|abort") String type, @NotNull UUID requestId) { }
