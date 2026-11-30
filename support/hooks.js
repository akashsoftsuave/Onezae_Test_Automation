require('dotenv').config({ quiet: true });

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const {
  After,
  AfterAll,
  Before,
  BeforeAll,
  Status,
  setDefaultTimeout,
  setWorldConstructor
} = require('@cucumber/cucumber');
const { chromium, firefox, webkit } = require('@playwright/test');
const ScenarioContext = require('../utils/scenarioContext');
const OnezaeApiClient = require('../utils/OnezaeApiClient');
const AdminLoginPage = require('../pages/AdminLoginPage');
const DashboardPage = require('../pages/DashboardPage');

setDefaultTimeout(60000);

const browsers = { chromium, firefox, webkit };
let browser;
let artifacts;

class AutomationWorld {
  constructor(options) {
    this.attach = options.attach;
    this.log = options.log;
    this.parameters = options.parameters;
  }
}

setWorldConstructor(AutomationWorld);

function readBoolean(name, defaultValue) {
  const value = process.env[name];
  if (value === undefined) return defaultValue;
  if (value.toLowerCase() === 'true') return true;
  if (value.toLowerCase() === 'false') return false;
  throw new Error(`${name} must be "true" or "false"`);
}

function readSlowMo() {
  const value = Number(process.env.SLOW_MO || 0);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('SLOW_MO must be a non-negative number');
  }
  return value;
}

function artifactPath(environmentName, fallback) {
  return path.resolve(process.env[environmentName] || fallback);
}

async function prepareDirectory(directory) {
  await fs.mkdir(directory, { recursive: true });
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name === '.gitkeep') continue;
    await fs.rm(path.join(directory, entry.name), { recursive: true, force: true });
  }
}

function safeName(value) {
  return value.replace(/[^a-zA-Z0-9-_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'scenario';
}

function isSensitiveScenario(pickle) {
  return pickle.tags.some((tag) => tag.name === '@SensitiveArtifacts');
}

function requiresApiScenario(pickle) {
  return pickle.tags.some((tag) =>
    ['@APIUI', '@ActiveRides', '@RIDE_ACTIVE_001'].includes(tag.name)
  );
}

async function cleanupScenarioRide(world) {
  if (world.scenarioContext?.get('cleanupRidePending') !== true) return;

  const jobId = world.scenarioContext.get('jobId');
  if (!jobId) return;

  try {
    let accessToken = world.scenarioContext.get('adminAccessToken');
    if (!accessToken) {
      accessToken = await world.onezaeApiClient.authenticateAdmin(
        process.env.QA_ADMIN_EMAIL,
        process.env.QA_ADMIN_PASSWORD
      );
    }
    const ride = await world.onezaeApiClient.adminCancelJob(
      accessToken,
      jobId,
      'Automated RIDE_ACTIVE_001 fallback cleanup'
    );
    world.scenarioContext.set('cleanupRidePending', false);
    world.log(`Fallback cleanup: PASS (JOB_ID ${jobId}, status ${ride.status})`);
  } catch (error) {
    world.log(`Fallback cleanup: WARNING - JOB_ID ${jobId} could not be cancelled: ${error.message}`);
    try {
      await world.attach(
        `<p>Fallback cleanup warning for JOB_ID ${jobId}: ${error.message}</p>`,
        'text/html'
      );
    } catch {
      // The original scenario result remains authoritative.
    }
  }
}

BeforeAll(async function () {
  const browserName = (process.env.BROWSER || 'chromium').toLowerCase();
  const browserType = browsers[browserName];
  if (!browserType) {
    throw new Error(`Unsupported BROWSER "${browserName}". Choose chromium, firefox, or webkit.`);
  }

  artifacts = {
    screenshots: artifactPath('SCREENSHOT_PATH', 'screenshots'),
    videos: artifactPath('VIDEO_PATH', 'videos')
  };
  await Promise.all([
    prepareDirectory(artifacts.screenshots),
    prepareDirectory(artifacts.videos),
    fs.mkdir(path.resolve('reports'), { recursive: true })
  ]);

  browser = await browserType.launch({
    headless: readBoolean('HEADLESS', true),
    slowMo: readSlowMo()
  });
});

Before(async function ({ pickle }) {
  this.scenarioContext = new ScenarioContext();
  if (requiresApiScenario(pickle)) {
    this.onezaeApiClient = new OnezaeApiClient(
      process.env.ONEZAE_API_BASE_URL,
      (message) => this.log(message)
    );
  }
  const sensitiveScenario = isSensitiveScenario(pickle);
  if (!sensitiveScenario) {
    this.videoRecordingDirectory = await fs.mkdtemp(
      path.join(artifacts.videos, '.recording-')
    );
  }
  this.context = await browser.newContext({
    ...(!sensitiveScenario && {
      recordVideo: { dir: this.videoRecordingDirectory, size: { width: 1920, height: 1080 } }
    })
  });
  this.page = await this.context.newPage();
  this.adminLoginPage = new AdminLoginPage(this.page);
  this.dashboardPage = new DashboardPage(this.page);
});

After(async function ({ pickle, result }) {
  const isSensitive = isSensitiveScenario(pickle);
  const failed = result?.status === Status.FAILED;
  const video = !isSensitive && this.page ? this.page.video() : undefined;
  const screenshotFile = path.join(
    artifacts.screenshots,
    `${safeName(pickle.name)}-${randomUUID()}.png`
  );

  try {
    if (failed && !isSensitive && this.page && !this.page.isClosed()) {
      const screenshot = await this.page.screenshot({ path: screenshotFile, fullPage: true });
      await this.attach(screenshot, 'image/png');
    }
  } finally {
    await cleanupScenarioRide(this);
    try {
      if (this.context) await this.context.close();
    } finally {
      if (this.videoRecordingDirectory) {
        try {
          if (failed && video) {
            const videoFile = path.join(
              artifacts.videos,
              `${safeName(pickle.name)}-${randomUUID()}.webm`
            );
            await video.saveAs(videoFile);
            await this.attach(
              `<a href="${pathToFileURL(videoFile).href}">Scenario video</a>`,
              'text/html'
            );
          }
        } finally {
          await fs.rm(this.videoRecordingDirectory, { recursive: true, force: true });
        }
      }
    }
  }
});

AfterAll(async function () {
  if (browser) await browser.close();
});
