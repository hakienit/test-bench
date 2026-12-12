"use strict";
// A bare Electron app that opens one static page of apps/desktop/static (launcher, updates or banner) in a window of the same
// kind as the shell's, with a stub of its bridge (see the preloads here). No server and no shell logic: the pages
// are driven with states from the test (TB-045). Environment: TB_HARNESS_PAGE, TB_HARNESS_SIZE ("520x420"), TB_HARNESS_STATIC.
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");

const page = process.env.TB_HARNESS_PAGE;
const [width, height] = process.env.TB_HARNESS_SIZE.split("x").map(Number);

app.on("window-all-closed", () => app.quit());
app.whenReady().then(() => {
  const window = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    // The shell's windows: the launcher is fixed, Updates may be narrowed down to 480 wide, the banner is a card of 280-420 wide (a view of the dashboard in the shell).
    ...(page === "launcher" ? { resizable: false, maximizable: false } : page === "banner" ? {} : { minWidth: 480 }),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: join(__dirname, page + "-preload.cjs") },
  });
  window.setMenuBarVisibility(false);
  // Hiding the menu bar after the window exists changes the content height on Windows: ask for the size again.
  window.setContentSize(width, height);
  void window.loadFile(join(process.env.TB_HARNESS_STATIC, page + ".html"));
});
