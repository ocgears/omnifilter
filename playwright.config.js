// End-to-end tests (`npm run test:e2e`): a real browser drives the built
// client, served by the API server itself, against a real database and the
// OpenCL device: at desktop size, as an Android phone (Chromium), as an
// iPhone (WebKit, Safari's engine), and in desktop Firefox and WebKit. See
// e2e/.
const { defineConfig, devices } = require('@playwright/test');
const system = require('./server/lib/system');

const PORT = Number(process.env.E2E_PORT) || 3930;
const CLOUD_PORT = Number(process.env.E2E_CLOUD_PORT) || 3931;

// The test servers' settings, with `own` added.
function serverEnv(own) {
  return Object.assign({
    MONGOLAB_URI: process.env.E2E_MONGO_URI || 'mongodb://localhost/omnifilter_e2e',
    APP_SECRET: 'e2e-only-secret-not-for-production',
    AUTH_RATE_BURST: '100',
    // Every project's accounts come from the same address too.
    OMNIFILTER_SIGNUPS_PER_DAY: '1000',
    // Every project's guest tests come from the same address.
    GUEST_RATE_BURST: '100'
  }, own);
}

// Playwright has no Chromium build for macOS 12 (Darwin 21) or older, so use
// the installed Google Chrome there.
const oldMac = system.isLegacyMac();

// WebGPU, for the live preview (e2e/gpu.spec.js). Chrome has it on macOS and
// Windows; on Linux it's behind a flag, and machines without a GPU (CI) use
// SwiftShader, Chrome's software GPU, through the full Chromium build.
// The live camera tests use Chrome's fake camera, a moving test pattern.
const args = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
let browser = { launchOptions: { args: args } };
if (oldMac) browser = Object.assign(browser, { channel: 'chrome' });
if (process.platform === 'linux') {
  browser = {
    channel: 'chromium',
    launchOptions: {
      args: args.concat(['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader',
        '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'])
    }
  };
}
// Playwright can only grant the camera in Chromium.
browser.permissions = ['camera'];

module.exports = defineConfig({
  testDir: 'e2e',
  globalSetup: require.resolve('./e2e/global_setup'),
  // The tests share one account's photos, so they run in order.
  workers: 1,
  fullyParallel: false,
  // Filters run on the CPU in CI, which is slower.
  timeout: 60000,
  expect: { timeout: 20000 },
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://localhost:' + PORT,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure'
  },
  projects: [
    { name: 'desktop', use: Object.assign({}, devices['Desktop Chrome'], browser), testIgnore: /mobile\.spec/ },
    // Touch screens. The WebGPU comparisons don't depend on the screen.
    { name: 'phone', use: Object.assign({}, devices['Pixel 7'], browser), testIgnore: /gpu\.spec/ },
    // Safari's engine, at an iPhone's size, with touch. It's WebKit's Linux
    // build, not iOS, so it catches WebKit's layout, storage and missing
    // features (it may have no WebGPU or camera), not iOS's own behaviour.
    // Playwright has no WebKit for macOS 12 or older.
    ...(oldMac ? [] : [{ name: 'iphone', use: devices['iPhone 15'], testIgnore: /gpu\.spec/ }]),
    // Desktop Firefox and Safari's engine (WebKit's Linux build again, not
    // macOS Safari). On a machine without a GPU they have no WebGPU, so they
    // test the WebGL2 engine. Firefox's fake camera stands in for the
    // Chromium one above. Neither runs on macOS 12 or older.
    ...(oldMac ? [] : [
      {
        name: 'firefox',
        use: Object.assign({}, devices['Desktop Firefox'], {
          launchOptions: {
            firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true }
          }
        }),
        testIgnore: /mobile\.spec/
      },
      { name: 'safari', use: devices['Desktop Safari'], testIgnore: /mobile\.spec/ }
    ])
  ],
  webServer: [{
    // Builds the client into dist/ (installing its packages the first time),
    // which the API serves when it exists.
    command: 'npm run build && node server/server.js',
    url: 'http://localhost:' + PORT + '/device',
    timeout: 180000,
    reuseExistingServer: false,
    env: serverEnv({ PORT: String(PORT) })
  }, {
    // The hosted demo's mode, for e2e/cloud.spec.js, serving the same build.
    command: 'node e2e/wait-for-build.js && node server/server.js',
    url: 'http://localhost:' + CLOUD_PORT + '/settings',
    timeout: 180000,
    reuseExistingServer: false,
    env: serverEnv({
      PORT: String(CLOUD_PORT),
      OMNIFILTER_MODE: 'cloud',
      E2E_BUILD_URL: 'http://localhost:' + PORT + '/device'
    })
  }]
});
