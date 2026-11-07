// A project's config with two Playwright projects of its own (TB-052): each keeps its name and gets the run's base URL.
export default {
  testDir: "specs",
  testMatch: "projects.check.mjs",
  workers: 1,
  use: { trace: "off", video: "off", screenshot: "off" },
  projects: [{ name: "alpha", use: { baseURL: "http://alpha.invalid" } }, { name: "beta" }],
};
