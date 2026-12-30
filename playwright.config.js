import { defineConfig, devices } from '@playwright/test';
export default defineConfig({
  testDir: './test/browser', timeout: 30000, fullyParallel: false, workers: 1,
  use: { baseURL: 'http://127.0.0.1:18877', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', testIgnore: /mobile-safari\.spec\.js/, use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile-dark-reduced', testIgnore: /mobile-safari\.spec\.js/, use: { ...devices['Pixel 7'], colorScheme: 'dark', reducedMotion: 'reduce' } },
    { name: 'mobile-safari', testMatch: /mobile-safari\.spec\.js/, use: { ...devices['iPhone 13'], browserName: 'webkit' } },
  ],
  webServer: { command: 'node test/browser-server.js', url: 'http://127.0.0.1:18877/test', reuseExistingServer: false },
});
