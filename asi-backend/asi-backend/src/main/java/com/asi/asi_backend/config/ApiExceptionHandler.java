package com.asi.asi_backend.config;

import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.server.ResponseStatusException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import jakarta.servlet.http.HttpServletRequest;

@RestControllerAdvice
public class ApiExceptionHandler {
	private static final Logger LOGGER = LoggerFactory.getLogger(ApiExceptionHandler.class);

	@ExceptionHandler({MethodArgumentNotValidException.class, HttpMessageNotReadableException.class})
	ResponseEntity<Map<String, String>> invalidRequest(Exception ignored) {
		return ResponseEntity.badRequest().body(Map.of("error", "invalid_request"));
	}

	@ExceptionHandler(ResponseStatusException.class)
	ResponseEntity<Map<String, String>> expectedFailure(ResponseStatusException exception) {
		// Every 400 is an invalid request (DEVICE_API.md), whether raised by binding or by an explicit check.
		String code = exception.getStatusCode().value() == 400 ? "invalid_request" : "request_rejected";
		return ResponseEntity.status(exception.getStatusCode()).body(Map.of("error", code));
	}

	@ExceptionHandler(Exception.class)
	ResponseEntity<Map<String, String>> unexpectedFailure(Exception exception, HttpServletRequest request) {
		LOGGER.error("Unhandled API failure correlationId={}", request.getAttribute("correlationId"), exception);
		return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).body(Map.of("error", "internal_error"));
	}
}
