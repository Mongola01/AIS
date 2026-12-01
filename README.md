# ASI Aircraft Information System

This repository contains the ASI frontend prototype and the Spring Boot API.
The frontend currently runs its live operations simulator locally; it is not an
end-to-end PX4 aircraft client.

Backend setup, environment variables, and local deployment are documented in
[`asi-backend/asi-backend/BACKEND_MODULES.md`](asi-backend/asi-backend/BACKEND_MODULES.md)
and `asi-backend/asi-backend/.env.example`. The aircraft-facing API contract,
request signing, telemetry units, altitude references, TLS expectations, and
retry semantics are in
[`asi-backend/asi-backend/DEVICE_API.md`](asi-backend/asi-backend/DEVICE_API.md).

Do not commit `.env` files. The frontend uses `VITE_` values in a public client
bundle, so they must never contain secrets.
