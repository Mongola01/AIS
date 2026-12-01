package com.asi.asi_backend.dronesync;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Base64;
import java.util.regex.Pattern;
import org.springframework.beans.factory.InitializingBean;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@Component
@ConfigurationProperties(prefix = "asi")
public class DeviceRegistry implements InitializingBean {
	private static final Logger LOGGER = LoggerFactory.getLogger(DeviceRegistry.class);
	private static final Pattern ID = Pattern.compile("[A-Za-z0-9._-]{1,64}");
	private List<Device> devices = new java.util.ArrayList<>();
	private Map<String, byte[]> keys = Map.of();
	private String deviceKeysFile = "";
	public List<Device> getDevices() { return devices; }
	public void setDevices(List<Device> devices) { this.devices = devices == null ? List.of() : List.copyOf(devices); }
	public String getDeviceKeysFile() { return deviceKeysFile; }
	public void setDeviceKeysFile(String deviceKeysFile) { this.deviceKeysFile = deviceKeysFile == null ? "" : deviceKeysFile; }
	@Override public void afterPropertiesSet() { keys = loadKeys(); }

	public Map<String, byte[]> activeKeys() {
		if (deviceKeysFile.isBlank()) return keys;
		try {
			Device[] fileDevices = new com.fasterxml.jackson.databind.ObjectMapper().readValue(java.nio.file.Path.of(deviceKeysFile).toFile(), Device[].class);
			if (fileDevices.length > 10_000) throw new IllegalStateException("Device key file exceeds the configured fleet size limit.");
			return loadKeys(List.of(fileDevices));
		} catch (Exception ex) {
			LOGGER.error("Aircraft key file could not be loaded; device authentication is failing closed.", ex);
			return Map.of();
		}
	}

	private Map<String, byte[]> loadKeys() { return loadKeys(devices); }
	private Map<String, byte[]> loadKeys(List<Device> configuredDevices) {
		Map<String, byte[]> result = new HashMap<>();
		for (Device device : configuredDevices) {
			boolean hasId = device.getId() != null && !device.getId().isBlank();
			boolean hasKey = device.getHmacKeyBase64() != null && !device.getHmacKeyBase64().isBlank();
			if (!hasId && !hasKey) continue;
			if (!hasId || !hasKey || !ID.matcher(device.getId()).matches()) throw new IllegalStateException("Aircraft identity configuration is incomplete or invalid.");
			byte[] key;
			try { key = Base64.getDecoder().decode(device.getHmacKeyBase64()); }
			catch (IllegalArgumentException ex) { throw new IllegalStateException("Configured aircraft HMAC key is invalid."); }
			if (key.length < 32) throw new IllegalStateException("Configured aircraft HMAC key must be at least 256 bits.");
			if (result.putIfAbsent(device.getId(), key) != null) throw new IllegalStateException("Configured aircraft IDs must be unique.");
		}
		return Map.copyOf(result);
	}

	public static class Device {
		private String id;
		private String hmacKeyBase64;
		public String getId() { return id; }
		public void setId(String id) { this.id = id; }
		public String getHmacKeyBase64() { return hmacKeyBase64; }
		public void setHmacKeyBase64(String hmacKeyBase64) { this.hmacKeyBase64 = hmacKeyBase64; }
	}
}
