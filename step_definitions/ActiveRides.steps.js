const assert = require('node:assert/strict');
const { Given, When, Then } = require('@cucumber/cucumber');

const PHONE_PATTERN = /^\+[1-9]\d{6,14}$/;
const RIDE_CREATED_STATUSES = ['searching', 'requested', 'offered', 'assigned'];
const ADMIN_ACTIVE_RIDE_STATUSES = ['assigned'];

function requireEnv(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name} must be configured`);
  }
  return value.trim();
}

function readCoordinate(name, minimum, maximum) {
  const value = Number(requireEnv(name));
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be a number between ${minimum} and ${maximum}`);
  }
  return value;
}

function readOptionalNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return value;
}

function readLocation(prefix) {
  return {
    lat: readCoordinate(`${prefix}_LAT`, -90, 90),
    lng: readCoordinate(`${prefix}_LNG`, -180, 180)
  };
}

function haversineDistanceMeters(first, second) {
  const earthRadiusMeters = 6371000;
  const toRadians = (degrees) => degrees * (Math.PI / 180);
  const latDelta = toRadians(second.lat - first.lat);
  const lngDelta = toRadians(second.lng - first.lng);
  const firstLat = toRadians(first.lat);
  const secondLat = toRadians(second.lat);
  const a = Math.sin(latDelta / 2) ** 2 +
    Math.cos(firstLat) * Math.cos(secondLat) * Math.sin(lngDelta / 2) ** 2;
  return earthRadiusMeters * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function scenarioValue(step, key) {
  const value = step.scenarioContext.get(key);
  if (value === undefined || value === null) {
    throw new Error(`Scenario context value "${key}" is not available`);
  }
  return value;
}

function classifyRideCreationFailure(error) {
  const code = typeof error.code === 'string' ? error.code : '';
  const testDataCodes = [
    'pickup_dropoff_too_close',
    'out_of_zone',
    'pickup_not_serviceable',
    'dropoff_not_serviceable',
    'address_not_found',
    'active_ride_exists',
    'unpaid_ride_exists'
  ];
  if (testDataCodes.includes(code)) return 'TEST DATA ISSUE';
  if (code === 'unauthorized_error' || code === 'forbidden_error') return 'AUTHENTICATION ISSUE';
  return 'APPLICATION DEFECT or ENVIRONMENT ISSUE';
}

async function captureAdminOverview(step) {
  const status = await step.onezaeApiClient.checkConnectivity();
  step.log(`Onezae API connectivity confirmed (unauthenticated overview returned HTTP ${status})`);
  const accessToken = await step.onezaeApiClient.authenticateAdmin(
    process.env.QA_ADMIN_EMAIL,
    process.env.QA_ADMIN_PASSWORD
  );
  step.scenarioContext.set('adminAccessToken', accessToken);
  const activeRidesCount = await step.onezaeApiClient.getActiveRidesCount(accessToken);
  step.scenarioContext.set('initialActiveRidesCount', activeRidesCount);
  step.log(`Initial API Active Rides count: ${activeRidesCount}`);
}

async function resolveRideAddress(step, accessToken, kind, location) {
  const key = kind.toUpperCase();
  const configuredId = process.env[`RIDE_${key}_ADDRESS_ID`]?.trim();
  const addresses = await step.onezaeApiClient.listAddresses(accessToken);
  const matchRadiusMeters = readOptionalNumber('RIDE_ADDRESS_MATCH_RADIUS_METERS', 25);
  let address;

  const createMatchingAddress = async () => {
    const city = process.env.RIDE_ADDRESS_CITY?.trim();
    const state = process.env.RIDE_ADDRESS_STATE?.trim();
    const pincode = process.env.RIDE_ADDRESS_PINCODE?.trim();
    if (!city || !state || !pincode) {
      throw new Error(
        `TEST DATA ISSUE - No saved ${kind} address matches the QA coordinates. ` +
        `Configure RIDE_${key}_ADDRESS_ID or RIDE_ADDRESS_CITY, RIDE_ADDRESS_STATE and RIDE_ADDRESS_PINCODE.`
      );
    }

    step.log(
      `Configured ${kind} address ID ${configuredId ? `(${configuredId}) ` : ''}was not found; creating a matching Rider address for ${location.lat}, ${location.lng}`
    );

    return step.onezaeApiClient.createAddress(accessToken, {
      label: `QA Ride ${kind}`,
      full_address: process.env[`RIDE_${key}_ADDRESS_FULL`]?.trim() ||
        `QA ${kind} location ${location.lat}, ${location.lng}`,
      city,
      state,
      pincode,
      latitude: location.lat,
      longitude: location.lng
    });
  };

  if (configuredId) {
    address = addresses.find((candidate) => candidate.id === configuredId);
    if (!address) {
      address = await createMatchingAddress();
    }
  } else {
    address = addresses.find((candidate) =>
      Number.isFinite(candidate.latitude) &&
      Number.isFinite(candidate.longitude) &&
      haversineDistanceMeters(
        { lat: candidate.latitude, lng: candidate.longitude },
        location
      ) <= matchRadiusMeters
    );
  }

  if (!address) {
    address = await createMatchingAddress();
  }

  const savedLocation = {
    lat: Number(address.latitude),
    lng: Number(address.longitude)
  };
  assert.ok(
    Number.isFinite(savedLocation.lat) && Number.isFinite(savedLocation.lng),
    `TEST DATA ISSUE - Saved ${kind} address does not contain valid coordinates`
  );
  const distanceFromConfiguredLocation = haversineDistanceMeters(savedLocation, location);
  assert.ok(
    distanceFromConfiguredLocation <= matchRadiusMeters,
    `TEST DATA ISSUE - Saved ${kind} address ${address.id} is ${distanceFromConfiguredLocation.toFixed(1)}m ` +
    `from the configured QA coordinates (maximum ${matchRadiusMeters}m)`
  );

  return address;
}

Given('the Onezae API and Admin Dashboard URLs are configured', function () {
  assert.ok(process.env.ONEZAE_API_BASE_URL, 'ONEZAE_API_BASE_URL must be configured');
  assert.ok(process.env.ONEZAE_ADMIN_URL, 'ONEZAE_ADMIN_URL must be configured');
});

Given('the QA ride dispatch test data is configured', function () {
  const riderSettings = ['QA_RIDER_PHONE', 'QA_RIDER_OTP'];
  const driverSettings = ['QA_DRIVER_PHONE', 'QA_DRIVER_OTP'];
  const missingRiderSettings = riderSettings.filter((name) => !process.env[name]?.trim());
  const missingDriverSettings = driverSettings.filter((name) => !process.env[name]?.trim());
  if (missingRiderSettings.length > 0 || missingDriverSettings.length > 0) {
    const blockers = [];
    if (missingRiderSettings.length > 0) {
      blockers.push(`Rider: ${missingRiderSettings.join(', ')}`);
    }
    if (missingDriverSettings.length > 0) {
      blockers.push(`Driver: ${missingDriverSettings.join(', ')}`);
    }
    throw new Error(
      `BLOCKED - QA ride dispatch credentials are not configured (${blockers.join('; ')})`
    );
  }

  for (const name of ['QA_RIDER_PHONE', 'QA_DRIVER_PHONE']) {
    assert.match(
      requireEnv(name),
      PHONE_PATTERN,
      `${name} must use the E.164 format, for example +91XXXXXXXXXX`
    );
  }

  const pickup = readLocation('RIDE_PICKUP');
  const dropoff = readLocation('RIDE_DROPOFF');
  const minimumDistanceMeters = readOptionalNumber('RIDE_MIN_DISTANCE_METERS', 50);
  const distanceMeters = haversineDistanceMeters(pickup, dropoff);
  assert.ok(
    distanceMeters > minimumDistanceMeters,
    `TEST DATA ISSUE - Pickup and drop-off are ${distanceMeters.toFixed(1)}m apart; ` +
    `the backend minimum is ${minimumDistanceMeters}m`
  );
});

Given('the initial Admin active rides count is captured', async function () {
  await captureAdminOverview(this);
});

When('I record the current Active Rides count from the admin overview API', async function () {
  await captureAdminOverview(this);
});

Given('a valid Rider is authenticated', async function () {
  const phoneNumber = requireEnv('QA_RIDER_PHONE');
  const otp = requireEnv('QA_RIDER_OTP');
  let tokens;
  try {
    tokens = await this.onezaeApiClient.authenticateRider(phoneNumber, otp);
  } catch (error) {
    if (error.code === 'not_registered_error') {
      throw new Error(`TEST DATA ISSUE - Rider phone number is not registered: ${error.message}`, {
        cause: error
      });
    }
    if (error.status === 401 || error.status === 403 || error.status === 422) {
      throw new Error(`AUTHENTICATION ISSUE - Rider OTP authentication failed: ${error.message}`, {
        cause: error
      });
    }
    throw error;
  }

  this.scenarioContext.set('riderAccessToken', tokens.accessToken);
  this.scenarioContext.set('riderRefreshToken', tokens.refreshToken);
  this.log(`Rider authentication: PASS (phone ending ${phoneNumber.slice(-4)})`);
});

Given('valid serviceable pickup and drop-off locations are available', async function () {
  const accessToken = scenarioValue(this, 'riderAccessToken');
  const pickup = readLocation('RIDE_PICKUP');
  const dropoff = readLocation('RIDE_DROPOFF');
  const minimumDistanceMeters = readOptionalNumber('RIDE_MIN_DISTANCE_METERS', 50);
  const distanceMeters = haversineDistanceMeters(pickup, dropoff);
  assert.ok(
    distanceMeters > minimumDistanceMeters,
    `TEST DATA ISSUE - Pickup and drop-off are ${distanceMeters.toFixed(1)}m apart; ` +
    `the backend minimum is ${minimumDistanceMeters}m`
  );

  const pickupServiceability = await this.onezaeApiClient.checkServiceability(
    accessToken,
    pickup.lat,
    pickup.lng,
    'ride'
  );
  assert.equal(
    pickupServiceability.serviceable,
    true,
    `TEST DATA ISSUE - Pickup is outside the ride service zone: ${JSON.stringify(pickupServiceability)}`
  );

  const dropoffServiceability = await this.onezaeApiClient.checkServiceability(
    accessToken,
    dropoff.lat,
    dropoff.lng,
    'ride'
  );
  assert.equal(
    dropoffServiceability.serviceable,
    true,
    `TEST DATA ISSUE - Drop-off is outside the ride service zone: ${JSON.stringify(dropoffServiceability)}`
  );

  const pickupAddress = await resolveRideAddress(this, accessToken, 'pickup', pickup);
  const dropoffAddress = await resolveRideAddress(this, accessToken, 'dropoff', dropoff);

  this.scenarioContext.set('pickupAddressId', pickupAddress.id);
  this.scenarioContext.set('dropoffAddressId', dropoffAddress.id);
  this.scenarioContext.set('pickupZone', pickupServiceability.zone_name);
  this.scenarioContext.set('dropoffZone', dropoffServiceability.zone_name);
  this.scenarioContext.set('pickupDropoffDistanceMeters', distanceMeters);

  this.log(
    `Pickup serviceable: PASS (zone ${pickupServiceability.zone_name ?? 'unknown'}, ` +
    `address ${pickupAddress.id})`
  );
  this.log(
    `Drop-off serviceable: PASS (zone ${dropoffServiceability.zone_name ?? 'unknown'}, ` +
    `address ${dropoffAddress.id})`
  );
  this.log(`Pickup/drop-off separation: ${distanceMeters.toFixed(1)}m`);
});

Given('the configured QA Driver is eligible, online, and available for dispatch', async function () {
  const accessToken = scenarioValue(this, 'adminAccessToken');
  const phoneNumber = requireEnv('QA_DRIVER_PHONE');
  const driver = await this.onezaeApiClient.findDriverByPhone(accessToken, phoneNumber);

  if (driver.status !== 'active' || driver.eligible_rides !== true) {
    throw new Error(
      `DISPATCH/DRIVER AVAILABILITY ISSUE - Driver ${driver.id} is not eligible for rides ` +
      `(status=${driver.status}, eligible_rides=${driver.eligible_rides})`
    );
  }
  if (!driver.vehicle || driver.vehicle.is_active !== true) {
    throw new Error(
      `DISPATCH/DRIVER AVAILABILITY ISSUE - Driver ${driver.id} does not have an active vehicle`
    );
  }

  const overview = await this.onezaeApiClient.getDispatchOverview(accessToken);
  const liveDriver = Array.isArray(overview.drivers)
    ? overview.drivers.find((candidate) => candidate.driver_id === driver.id)
    : undefined;
  if (!liveDriver) {
    throw new Error(
      'BLOCKED - DRIVER ONLINE SETUP NOT AUTOMATABLE WITH CURRENT SUPPORTED INTERFACE - ' +
      `Driver ${driver.id} is not in the Admin dispatch online set. ` +
      'The Driver app/WebSocket must put the driver online before this scenario runs.'
    );
  }
  if (liveDriver.status !== 'idle') {
    throw new Error(
      `DISPATCH/DRIVER AVAILABILITY ISSUE - Driver ${driver.id} is online but ${liveDriver.status}` +
      `${liveDriver.job_id ? ` on job ${liveDriver.job_id}` : ''}`
    );
  }

  this.scenarioContext.set('expectedDriverId', driver.id);
  this.scenarioContext.set('expectedDriverName', driver.full_name);
  this.log(
    `QA Driver eligibility and online status: PASS (driver ${driver.id}, status ${liveDriver.status})`
  );
});

When('the Rider creates an immediate ride', async function () {
  const accessToken = scenarioValue(this, 'riderAccessToken');
  const payload = {
    pickup_address_id: scenarioValue(this, 'pickupAddressId'),
    dropoff_address_id: scenarioValue(this, 'dropoffAddressId')
  };
  const vehicleTypeId = process.env.RIDE_VEHICLE_TYPE_ID?.trim();
  if (vehicleTypeId) payload.vehicle_type_id = vehicleTypeId;

  let result;
  try {
    result = await this.onezaeApiClient.createRide(accessToken, payload);
  } catch (error) {
    throw new Error(
      `${classifyRideCreationFailure(error)} - Ride creation failed: ${error.message}`,
      { cause: error }
    );
  }

  this.scenarioContext.set('createRideHttpStatus', result.status);
  this.scenarioContext.set('createdRide', result.ride);
  this.scenarioContext.set('jobId', result.ride.id);
  this.scenarioContext.set('initialRideStatus', result.ride.status);
  this.scenarioContext.set('cleanupRidePending', true);
  this.log(`Ride creation HTTP status: ${result.status}`);
  this.log(`Created JOB_ID: ${result.ride.id}`);
  this.log(`Initial ride status: ${result.ride.status}`);
});

Then('the ride should be created successfully', function () {
  const status = scenarioValue(this, 'createRideHttpStatus');
  const jobId = scenarioValue(this, 'jobId');
  const initialStatus = scenarioValue(this, 'initialRideStatus');

  assert.equal(status, 201, 'Ride creation HTTP status should be 201');
  assert.ok(jobId.length > 0, 'Ride creation should return a JOB_ID');
  assert.ok(
    RIDE_CREATED_STATUSES.includes(initialStatus),
    `Initial ride status should be one of ${RIDE_CREATED_STATUSES.join(', ')}; received ${initialStatus}`
  );
  this.log(`Ride creation: PASS (JOB_ID ${jobId}, status ${initialStatus})`);
});

Then('the created ride should enter dispatch', async function () {
  const adminAccessToken = scenarioValue(this, 'adminAccessToken');
  const jobId = scenarioValue(this, 'jobId');
  const job = await this.onezaeApiClient.getAdminJob(adminAccessToken, jobId);

  if (job.status === 'no_driver_found') {
    throw new Error(
      `DISPATCH/DRIVER AVAILABILITY ISSUE - Job ${jobId} reached no_driver_found immediately after creation`
    );
  }
  assert.ok(
    RIDE_CREATED_STATUSES.includes(job.status),
    `Job ${jobId} should be in dispatch; received status ${job.status}`
  );
  this.log(`Created ride entered dispatch: PASS (status ${job.status})`);
});

When('an eligible Driver receives and accepts the ride', async function () {
  const adminAccessToken = scenarioValue(this, 'adminAccessToken');
  const jobId = scenarioValue(this, 'jobId');
  const expectedDriverId = scenarioValue(this, 'expectedDriverId');
  const phoneNumber = requireEnv('QA_DRIVER_PHONE');
  const otp = requireEnv('QA_DRIVER_OTP');

  let tokens;
  try {
    tokens = await this.onezaeApiClient.authenticateDriver(phoneNumber, otp);
  } catch (error) {
    if (error.code === 'not_registered_error') {
      throw new Error(
        `DISPATCH/DRIVER AVAILABILITY ISSUE - Driver phone number is not registered: ${error.message}`,
        { cause: error }
      );
    }
    if (error.status === 401 || error.status === 403 || error.status === 422) {
      throw new Error(`AUTHENTICATION ISSUE - Driver OTP authentication failed: ${error.message}`, {
        cause: error
      });
    }
    throw error;
  }

  const driverAccessToken = tokens.accessToken;
  this.scenarioContext.set('driverAccessToken', driverAccessToken);
  this.scenarioContext.set('driverRefreshToken', tokens.refreshToken);

  const driverProfile = await this.onezaeApiClient.getDriverProfile(driverAccessToken);
  assert.equal(
    driverProfile.id,
    expectedDriverId,
    'Authenticated Driver should match the configured QA Driver'
  );
  assert.equal(driverProfile.status, 'active', 'Driver profile status should be active');
  assert.equal(driverProfile.eligible_rides, true, 'Driver should be eligible for rides');
  assert.ok(
    driverProfile.vehicle && driverProfile.vehicle.is_active === true,
    'Driver should have an active in-service vehicle'
  );

  const offeredJob = await this.onezaeApiClient.waitForDispatchOffer(
    adminAccessToken,
    jobId
  );
  this.log(`Driver offer: RECEIVED for JOB_ID ${jobId} (status ${offeredJob.status})`);

  const acceptance = await this.onezaeApiClient.acceptOffer(driverAccessToken, jobId);
  this.scenarioContext.set('acceptOfferHttpStatus', 200);
  this.scenarioContext.set('assignedDriverId', acceptance.assigned_driver_id);
  this.scenarioContext.set('acceptedRideStatus', acceptance.status);

  this.log(`Driver accept: PASS (JOB_ID ${acceptance.job_id})`);
  this.log(`Assigned Driver ID: ${acceptance.assigned_driver_id}`);
  this.log(`Ride status after acceptance: ${acceptance.status}`);
});

Then('the ride should be assigned to that Driver', function () {
  const jobId = scenarioValue(this, 'jobId');
  const expectedDriverId = scenarioValue(this, 'expectedDriverId');
  const assignedDriverId = scenarioValue(this, 'assignedDriverId');
  const acceptanceStatus = scenarioValue(this, 'acceptedRideStatus');

  assert.equal(scenarioValue(this, 'acceptOfferHttpStatus'), 200);
  assert.equal(assignedDriverId, expectedDriverId);
  assert.equal(acceptanceStatus, 'assigned');
  this.log(`Ride assignment: PASS (JOB_ID ${jobId}, status assigned)`);
});

Then('the Driver active ride should match the created ride', async function () {
  const driverAccessToken = scenarioValue(this, 'driverAccessToken');
  const jobId = scenarioValue(this, 'jobId');
  const activeRide = await this.onezaeApiClient.waitForDriverActiveRide(
    driverAccessToken,
    jobId
  );

  assert.equal(activeRide.id, jobId, 'Driver active ride should be the created JOB_ID');
  assert.equal(activeRide.status, 'assigned', 'Driver active ride status should be assigned');
  this.log(
    `Driver active ride API: PASS (JOB_ID ${activeRide.id}, status ${activeRide.status})`
  );
});

Then('the Admin should identify the created ride as active', async function () {
  const adminAccessToken = scenarioValue(this, 'adminAccessToken');
  const jobId = scenarioValue(this, 'jobId');
  const assignedDriverId = scenarioValue(this, 'assignedDriverId');
  const job = await this.onezaeApiClient.getAdminJob(adminAccessToken, jobId);

  assert.equal(job.id, jobId);
  assert.equal(job.assigned_driver_id, assignedDriverId);
  assert.ok(
    ADMIN_ACTIVE_RIDE_STATUSES.includes(job.status),
    `Admin job status should be ${ADMIN_ACTIVE_RIDE_STATUSES.join(', ')}; received ${job.status}`
  );
  this.log(
    `Admin job verification: PASS (JOB_ID ${job.id}, driver ${job.assigned_driver_id}, ` +
    `status ${job.status})`
  );
});

Then('the Admin active rides count should reflect the newly active ride', async function () {
  const adminAccessToken = scenarioValue(this, 'adminAccessToken');
  const initialCount = scenarioValue(this, 'initialActiveRidesCount');
  const jobId = scenarioValue(this, 'jobId');
  const assignedDriverId = scenarioValue(this, 'assignedDriverId');
  const expectedCount = initialCount + 1;
  let finalCount;

  try {
    finalCount = await this.onezaeApiClient.waitForActiveRidesCount(
      adminAccessToken,
      expectedCount,
      {
        timeoutMs: 30000,
        intervalMs: Number(process.env.ACTIVE_RIDES_POLL_INTERVAL_MS || 1000)
      }
    );
  } catch (error) {
    let observedCount = null;
    try {
      observedCount = await this.onezaeApiClient.getActiveRidesCount(adminAccessToken);
    } catch {
      observedCount = null;
    }
    throw new Error(
      'FLAKY / CONCURRENT DATA ISSUE or APPLICATION DEFECT - ' +
      `JOB_ID ${jobId} was verified as assigned to ${assignedDriverId}, but Active Rides count ` +
      `did not reach ${expectedCount} (initial ${initialCount}, observed ${observedCount ?? 'unavailable'}). ` +
      error.message,
      { cause: error }
    );
  }

  this.scenarioContext.set('finalActiveRidesCount', finalCount);
  this.log(`Initial Active Rides: ${initialCount}`);
  this.log(`Final Active Rides: ${finalCount}`);
  this.log(`Expected Active Rides: ${expectedCount}`);
  this.log(`Created JOB_ID: ${jobId}`);
  this.log('Ride status: assigned');
  assert.equal(finalCount, expectedCount, 'Final Active Rides count should equal initial count + 1');
});

When('I authenticate to the configured Admin Dashboard once', async function () {
  const dashboardUrl = await this.adminLoginPage.authenticateToDashboard(
    process.env.QA_ADMIN_EMAIL,
    process.env.QA_ADMIN_PASSWORD,
    process.env.ONEZAE_ADMIN_URL,
    Number(process.env.LOGIN_NAVIGATION_TIMEOUT_MS || 15000)
  );
  this.scenarioContext.set('adminLandingUrl', dashboardUrl);
});

Then('the Active Rides KPI should match the captured API count', async function () {
  await this.dashboardPage.expectDashboardHeadingVisible();
  await this.dashboardPage.expectActiveRidesKpiCount(
    this.scenarioContext.get('initialActiveRidesCount')
  );
});

Then('the Admin Dashboard Active Rides card should match the API count', async function () {
  const expectedCount = scenarioValue(this, 'finalActiveRidesCount');
  await this.dashboardPage.expectActiveRidesKpiCount(expectedCount);
  const displayedCount = await this.dashboardPage.getActiveRidesKpiCount();

  assert.equal(
    displayedCount,
    expectedCount,
    'Admin Dashboard Active Rides UI count should match the Admin API count'
  );
  this.log(`Admin UI Active Rides: ${displayedCount}`);
  this.log(`Admin Active Rides UI/API match: PASS (expected ${expectedCount}, displayed ${displayedCount})`);
});

Then('the created test ride should be cleaned up', async function () {
  const jobId = scenarioValue(this, 'jobId');
  const adminAccessToken = scenarioValue(this, 'adminAccessToken');
  const cancelledRide = await this.onezaeApiClient.adminCancelJob(
    adminAccessToken,
    jobId,
    'Automated RIDE_ACTIVE_001 verification cleanup'
  );

  assert.equal(cancelledRide.id, jobId);
  assert.equal(cancelledRide.status, 'cancelled');
  this.scenarioContext.set('cleanupRidePending', false);
  this.log(`Cleanup: PASS (JOB_ID ${jobId}, status ${cancelledRide.status})`);
});
