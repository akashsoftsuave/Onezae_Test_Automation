const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 2147483647;
const DEFAULT_OFFER_TIMEOUT_MS = 45000;
const DEFAULT_OFFER_POLL_INTERVAL_MS = 1000;
const DEFAULT_DRIVER_ACTIVE_RIDE_TIMEOUT_MS = 15000;
const DRIVER_ACTIVE_STATUSES = ['assigned', 'arrived', 'in_progress'];

class ApiError extends Error {
  constructor(message, { status, code, path, method, responseBody, responseText, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.path = path;
    this.method = method;
    this.responseBody = responseBody;
    this.responseText = responseText;
  }
}

function extractErrorCode(body) {
  if (!body || typeof body !== 'object') return undefined;
  if (typeof body.error === 'string') return body.error;
  if (typeof body.code === 'string') return body.code;
  return undefined;
}

function extractErrorMessage(body, rawText) {
  if (body && typeof body === 'object') {
    if (typeof body.message === 'string' && body.message.length > 0) return body.message;
    if (typeof body.detail === 'string' && body.detail.length > 0) return body.detail;
    if (Array.isArray(body.detail) && typeof body.detail[0]?.msg === 'string') {
      return body.detail[0].msg;
    }
  }
  return rawText ? rawText.slice(0, 300) : '';
}

function readPositiveInteger(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

class OnezaeApiClient {
  constructor(baseUrl, log = () => {}) {
    this.baseUrl = baseUrl;
    this.log = log;
  }

  async authenticateAdmin(email, password) {
    if (typeof email !== 'string' || email.length === 0) {
      throw new Error('QA_ADMIN_EMAIL must be configured for the Active Rides API scenario');
    }
    if (typeof password !== 'string' || password.length === 0) {
      throw new Error('QA_ADMIN_PASSWORD must be configured for the Active Rides API scenario');
    }

    const response = await this.request('/api/auth/admin/login', {
      method: 'POST',
      body: { email, password }
    });
    if (typeof response.access_token !== 'string' || response.access_token.length === 0) {
      throw new Error('Admin API login response did not contain an access_token');
    }

    return response.access_token;
  }

  async requestOtp(role, phoneNumber) {
    const path = role === 'driver'
      ? '/api/auth/driver/otp/request'
      : '/api/auth/user/otp/request';
    if (role !== 'driver' && role !== 'user') {
      throw new Error(`Unsupported OTP role: ${role}`);
    }
    if (typeof phoneNumber !== 'string' || phoneNumber.length === 0) {
      throw new Error(`A ${role} phone number is required to request an OTP`);
    }

    const { status } = await this.requestDetailed(path, {
      method: 'POST',
      body: { phone_number: phoneNumber }
    });
    if (![200, 204].includes(status)) {
      throw new Error(`${path} returned unexpected HTTP ${status}`);
    }

    return status;
  }

  async verifyOtp(role, phoneNumber, code) {
    const path = role === 'driver'
      ? '/api/auth/driver/otp/verify'
      : '/api/auth/user/otp/verify';
    if (role !== 'driver' && role !== 'user') {
      throw new Error(`Unsupported OTP role: ${role}`);
    }
    if (typeof phoneNumber !== 'string' || phoneNumber.length === 0) {
      throw new Error(`A ${role} phone number is required to verify an OTP`);
    }
    if (typeof code !== 'string' || code.length === 0) {
      throw new Error(`${role === 'driver' ? 'QA_DRIVER_OTP' : 'QA_RIDER_OTP'} must be configured`);
    }

    const response = await this.request(path, {
      method: 'POST',
      body: { phone_number: phoneNumber, code }
    });
    if (typeof response.access_token !== 'string' || response.access_token.length === 0) {
      throw new Error(`${role} OTP verification did not return an access_token`);
    }
    if (typeof response.refresh_token !== 'string' || response.refresh_token.length === 0) {
      throw new Error(`${role} OTP verification did not return a refresh_token`);
    }

    return {
      accessToken: response.access_token,
      refreshToken: response.refresh_token
    };
  }

  async authenticateRider(phoneNumber, code) {
    await this.requestOtp('user', phoneNumber);
    return this.verifyOtp('user', phoneNumber, code);
  }

  async authenticateDriver(phoneNumber, code) {
    await this.requestOtp('driver', phoneNumber);
    return this.verifyOtp('driver', phoneNumber, code);
  }

  async checkConnectivity() {
    const path = '/api/admin/dispatch/overview';
    const response = await fetch(this.getRequestUrl(path), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)
    });
    this.log(`GET ${path} -> HTTP ${response.status}`);
    if (![401, 403].includes(response.status)) {
      throw new Error(
        `Unauthenticated GET ${path} should return HTTP 401 or 403, received ${response.status}`
      );
    }

    return response.status;
  }

  async getDispatchOverview(accessToken, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    if (typeof accessToken !== 'string' || accessToken.length === 0) {
      throw new Error('An admin access token is required to read the dispatch overview');
    }

    return this.request('/api/admin/dispatch/overview?driver_status=all', {
      accessToken,
      timeoutMs
    });
  }

  async getActiveRidesCount(accessToken, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    const response = await this.getDispatchOverview(accessToken, timeoutMs);
    if (!Number.isSafeInteger(response.active_rides_count) || response.active_rides_count < 0) {
      throw new Error(
        'Dispatch overview response must contain a non-negative integer active_rides_count'
      );
    }

    return response.active_rides_count;
  }

  async findDriverByPhone(accessToken, phoneNumber) {
    if (typeof phoneNumber !== 'string' || phoneNumber.length === 0) {
      throw new Error('A driver phone number is required');
    }

    const response = await this.request(
      `/api/admin/drivers?limit=100&search=${encodeURIComponent(phoneNumber)}`,
      { accessToken }
    );
    if (!Array.isArray(response.items)) {
      throw new Error('Admin driver search response did not contain an items array');
    }

    const digits = phoneNumber.replace(/\D/g, '');
    const exactMatches = response.items.filter((driver) =>
      typeof driver.phone_number === 'string' &&
      driver.phone_number.replace(/\D/g, '') === digits
    );
    const matches = exactMatches.length > 0
      ? exactMatches
      : response.items.filter((driver) =>
        typeof driver.phone_number === 'string' &&
        driver.phone_number.replace(/\D/g, '').endsWith(digits.slice(-4))
      );

    if (matches.length === 0) {
      throw new ApiError(
        `DISPATCH/DRIVER AVAILABILITY ISSUE - No driver record matches QA_DRIVER_PHONE (ending ${digits.slice(-4)})`,
        { code: 'driver_not_found' }
      );
    }
    if (matches.length > 1) {
      throw new Error(
        `TEST DATA ISSUE - More than one driver record matches QA_DRIVER_PHONE (ending ${digits.slice(-4)})`
      );
    }

    return matches[0];
  }

  async checkServiceability(accessToken, lat, lng, service = 'ride') {
    if (typeof accessToken !== 'string' || accessToken.length === 0) {
      throw new Error('A rider access token is required to check serviceability');
    }

    const query = new URLSearchParams({
      lat: String(lat),
      lng: String(lng),
      service
    });
    const response = await this.request(`/api/geofence/check?${query}`, { accessToken });
    if (typeof response.serviceable !== 'boolean') {
      throw new Error('Geofence response must contain a boolean serviceable field');
    }

    return response;
  }

  async listAddresses(accessToken) {
    const { body } = await this.requestDetailed('/api/identity/me/addresses', { accessToken });
    if (!Array.isArray(body)) {
      throw new Error('Address list response must be an array');
    }

    return body;
  }

  async createAddress(accessToken, address) {
    const { status, body } = await this.requestDetailed('/api/identity/me/addresses', {
      method: 'POST',
      accessToken,
      body: address
    });
    if (status !== 201) {
      throw new Error(`Address creation should return HTTP 201, received ${status}`);
    }
    if (!body || typeof body.id !== 'string' || body.id.length === 0) {
      throw new Error('Address creation response did not contain an id');
    }

    return body;
  }

  async createRide(accessToken, payload) {
    const { status, body } = await this.requestDetailed('/api/rides', {
      method: 'POST',
      accessToken,
      body: payload
    });
    if (status !== 201) {
      throw new Error(`Ride creation should return HTTP 201, received ${status}`);
    }
    if (!body || typeof body.id !== 'string' || body.id.length === 0) {
      throw new Error('Ride creation response did not contain an id');
    }
    if (typeof body.status !== 'string' || body.status.length === 0) {
      throw new Error('Ride creation response did not contain a status');
    }

    return { status, ride: body };
  }

  async getAdminJob(accessToken, jobId, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    if (typeof jobId !== 'string' || jobId.length === 0) {
      throw new Error('A job id is required');
    }

    const response = await this.request(`/api/admin/jobs/${encodeURIComponent(jobId)}`, {
      accessToken,
      timeoutMs
    });
    if (!response.job || response.job.id !== jobId) {
      throw new Error(`Admin job response did not return job ${jobId}`);
    }

    return response.job;
  }

  async getDriverProfile(accessToken) {
    const response = await this.request('/api/driver/me', { accessToken });
    if (typeof response.id !== 'string' || response.id.length === 0) {
      throw new Error('Driver profile response did not contain an id');
    }

    return response;
  }

  async getDriverActiveRide(accessToken, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    const { status, body } = await this.requestDetailed('/api/rides/mine/active', {
      accessToken,
      timeoutMs
    });
    if (status !== 200) {
      throw new Error(`Driver active ride should return HTTP 200, received ${status}`);
    }
    if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
      throw new Error('Driver active ride response must be an object or null');
    }

    return body;
  }

  async acceptOffer(accessToken, jobId) {
    if (typeof jobId !== 'string' || jobId.length === 0) {
      throw new Error('A job id is required to accept an offer');
    }

    const response = await this.request(
      `/api/dispatch/offers/${encodeURIComponent(jobId)}/accept`,
      { method: 'POST', accessToken }
    );
    if (response.job_id !== jobId) {
      throw new Error(`Offer acceptance returned job_id ${response.job_id} instead of ${jobId}`);
    }
    if (response.status !== 'assigned') {
      throw new Error(`Offer acceptance should return status assigned, received ${response.status}`);
    }
    if (typeof response.assigned_driver_id !== 'string' || response.assigned_driver_id.length === 0) {
      throw new Error('Offer acceptance response did not contain an assigned_driver_id');
    }

    return response;
  }

  async adminCancelJob(accessToken, jobId, reason = 'Automated Active Rides verification cleanup') {
    if (typeof jobId !== 'string' || jobId.length === 0) {
      throw new Error('A job id is required to cancel a ride');
    }
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new Error('A non-empty cancellation reason is required');
    }

    const { status, body } = await this.requestDetailed(
      `/api/admin/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST', accessToken, body: { reason: reason.trim() } }
    );
    if (status !== 200) {
      throw new Error(`Admin job cancellation should return HTTP 200, received ${status}`);
    }
    if (!body || body.id !== jobId) {
      throw new Error(`Admin job cancellation did not return job ${jobId}`);
    }
    if (body.status !== 'cancelled') {
      throw new Error(
        `Admin job cancellation should return status cancelled, received ${body.status}`
      );
    }

    return body;
  }

  async waitForDispatchOffer(accessToken, jobId, options = {}) {
    const timeoutMs = options.timeoutMs ??
      readPositiveInteger('DISPATCH_OFFER_TIMEOUT_MS', DEFAULT_OFFER_TIMEOUT_MS);
    const intervalMs = options.intervalMs ??
      readPositiveInteger('DISPATCH_OFFER_POLL_INTERVAL_MS', DEFAULT_OFFER_POLL_INTERVAL_MS);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('Dispatch offer timeout must be a positive integer');
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
      throw new Error('Dispatch offer poll interval must be a positive integer');
    }

    const deadline = Date.now() + timeoutMs;
    let lastStatus = 'unknown';
    let lastError;

    while (Date.now() < deadline) {
      let job;
      try {
        const remainingMs = Math.max(1, deadline - Date.now());
        job = await this.getAdminJob(accessToken, jobId, { timeoutMs: remainingMs });
        lastError = undefined;
      } catch (error) {
        lastError = error;
        if (error.status === 401 || error.status === 403) throw error;
      }

      if (job) {
        lastStatus = job.status;
        this.log(`Dispatch status for job ${jobId}: ${job.status}`);

        if (job.status === 'no_driver_found') {
          throw new ApiError(
            `DISPATCH/DRIVER AVAILABILITY ISSUE - Job ${jobId} reached no_driver_found before Driver acceptance`,
            { code: 'no_driver_found' }
          );
        }
        if (job.status === 'cancelled' || job.status === 'completed') {
          throw new ApiError(
            `DISPATCH/DRIVER AVAILABILITY ISSUE - Job ${jobId} reached terminal status ${job.status} before Driver acceptance`,
            { code: 'dispatch_terminal_status' }
          );
        }
        if (job.status === 'offered' || job.status === 'assigned') {
          return job;
        }
      }

      const delayMs = Math.min(intervalMs, deadline - Date.now());
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw new ApiError(
      `DISPATCH TIMEOUT - Job ${jobId} was not offered within ${timeoutMs}ms; ` +
      `last observed status: ${lastStatus}${lastError ? `; last error: ${lastError.message}` : ''}`,
      { code: 'dispatch_timeout', cause: lastError }
    );
  }

  async waitForDriverActiveRide(accessToken, jobId, options = {}) {
    const timeoutMs = options.timeoutMs ??
      readPositiveInteger('DRIVER_ACTIVE_RIDE_TIMEOUT_MS', DEFAULT_DRIVER_ACTIVE_RIDE_TIMEOUT_MS);
    const intervalMs = options.intervalMs ??
      readPositiveInteger('DISPATCH_OFFER_POLL_INTERVAL_MS', DEFAULT_OFFER_POLL_INTERVAL_MS);
    const deadline = Date.now() + timeoutMs;
    let lastObserved = 'no active ride';

    while (Date.now() < deadline) {
      const remainingMs = Math.max(1, deadline - Date.now());
      const ride = await this.getDriverActiveRide(accessToken, { timeoutMs: remainingMs });
      if (ride) {
        lastObserved = `${ride.id} (${ride.status})`;
        if (ride.id === jobId && DRIVER_ACTIVE_STATUSES.includes(ride.status)) {
          return ride;
        }
      }

      const delayMs = Math.min(intervalMs, deadline - Date.now());
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw new ApiError(
      `Timed out waiting for Driver active ride ${jobId}; last observed: ${lastObserved}`,
      { code: 'driver_active_ride_timeout' }
    );
  }

  async waitForActiveRidesCount(accessToken, expectedCount, {
    timeoutMs = Number(process.env.ACTIVE_RIDES_POLL_TIMEOUT_MS || 60000),
    intervalMs = Number(process.env.ACTIVE_RIDES_POLL_INTERVAL_MS || 1000)
  } = {}) {
    if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) {
      throw new Error('Expected Active Rides count must be a non-negative integer');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error('ACTIVE_RIDES_POLL_TIMEOUT_MS must be a positive integer');
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > MAX_TIMEOUT_MS) {
      throw new Error('ACTIVE_RIDES_POLL_INTERVAL_MS must be a positive integer');
    }

    const deadline = Date.now() + timeoutMs;
    let actualCount;
    let lastError;
    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      try {
        actualCount = await this.getActiveRidesCount(accessToken, remainingMs);
        lastError = undefined;
      } catch (error) {
        lastError = error;
        if (error.status === 401 || error.status === 403) throw error;
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for Active Rides count ${expectedCount}; ` +
            `last observed count: ${actualCount ?? 'unavailable'}; last error: ${error.message}`,
            { cause: error }
          );
        }
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for Active Rides count ${expectedCount}; last observed count: ${actualCount}`
        );
      }
      if (actualCount === expectedCount) return actualCount;

      const delayMs = Math.min(intervalMs, deadline - Date.now());
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw new Error(
      `Timed out waiting for Active Rides count ${expectedCount}; ` +
      `last observed count: ${actualCount ?? 'unavailable'}` +
      `${lastError ? `; last error: ${lastError.message}` : ''}`
    );
  }

  async requestDetailed(path, {
    method = 'GET',
    accessToken,
    body,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
  } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error('API request timeout must be a positive integer');
    }

    const headers = { Accept: 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const url = this.getRequestUrl(path);

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        ...(body !== undefined && { body: JSON.stringify(body) })
      });
    } catch (error) {
      throw new ApiError(`${method} ${path} request failed: ${error.message}`, {
        method,
        path,
        code: 'network_error'
      });
    }
    this.log(`${method} ${path} -> HTTP ${response.status}`);

    const rawText = await response.text();
    let responseBody = null;
    if (rawText && response.headers.get('content-type')?.includes('application/json')) {
      try {
        responseBody = JSON.parse(rawText);
      } catch (error) {
        if (response.ok) {
          throw new ApiError(`${method} ${path} returned invalid JSON`, {
            method,
            path,
            status: response.status,
            code: 'invalid_json'
          });
        }
      }
    }

    if (!response.ok) {
      const code = extractErrorCode(responseBody);
      const detail = extractErrorMessage(responseBody, rawText);
      throw new ApiError(
        `${method} ${path} failed with HTTP ${response.status}` +
        `${code ? ` (${code})` : ''}${detail ? `: ${detail}` : ''}`,
        {
          method,
          path,
          status: response.status,
          code,
          responseBody,
          responseText: rawText.slice(0, 500)
        }
      );
    }

    return { status: response.status, body: responseBody, text: rawText };
  }

  async request(path, options = {}) {
    const { body } = await this.requestDetailed(path, options);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error(`${options.method || 'GET'} ${path} returned an invalid JSON object`);
    }

    return body;
  }

  getBaseUrl() {
    if (typeof this.baseUrl !== 'string' || this.baseUrl.length === 0) {
      throw new Error('ONEZAE_API_BASE_URL must be configured before calling the Onezae API');
    }

    let baseUrl;
    try {
      baseUrl = new URL(this.baseUrl);
    } catch (error) {
      throw new Error('ONEZAE_API_BASE_URL must be a valid HTTP(S) API origin', { cause: error });
    }

    const apiPath = baseUrl.pathname.replace(/\/+$/, '');
    if (!['http:', 'https:'].includes(baseUrl.protocol) ||
      baseUrl.username ||
      baseUrl.password ||
      baseUrl.search ||
      baseUrl.hash ||
      !['', '/api'].includes(apiPath)) {
      throw new Error('ONEZAE_API_BASE_URL must be an HTTP(S) origin, optionally ending in /api/');
    }

    baseUrl.pathname = apiPath === '/api' ? '/api/' : '/';
    return baseUrl;
  }

  getRequestUrl(path) {
    const baseUrl = this.getBaseUrl();
    if (baseUrl.pathname !== '/api/') return new URL(path, baseUrl);

    const relativePath = path.replace(/^\/+/, '').replace(/^api\//, '');
    return new URL(relativePath, baseUrl);
  }
}

OnezaeApiClient.ApiError = ApiError;

module.exports = OnezaeApiClient;
