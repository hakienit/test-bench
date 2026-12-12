"use strict";

const api = window.testBenchUpdates;
const $ = (id) => document.getElementById(id);

const SECTIONS = ["checking", "not-configured", "up-to-date", "available", "no-installer", "progress", "installing", "installer-opened", "failed"];
const MB = 1024 * 1024;

// The primary button of the ready screen says what happens on this system.
const INSTALL_LABEL = { macos: "Open disk image", windows: "Close and install", linux: "Open installer" };

const READY_TEXT = {
  macos:
    "Install opens the downloaded disk image. Drag Test Bench to Applications, choose Replace, then open it again. Test Bench closes first.",
  windows: "Install starts the setup program and Test Bench closes. The setup then installs the new version.",
  linux:
    "Install opens the package in your system's installer. Test Bench stays open. The next screen shows one command to finish the install in a terminal.",
};

// Self-install mode (macOS): the ready screen says what the install does.
const SELF_INSTALL_LABEL = "Install and restart";
const SELF_INSTALL_TEXT =
  "Install closes Test Bench, replaces it in its folder with the new version and opens it again. Your data stays. The app is not signed by Apple and macOS shows no warning for it; the install guide explains what this means.";

// After "Update failed: " and before ". You are still on <installed>." (no full stop at the end).
const REASON_TEXT = {
  mount: "the disk image could not be opened",
  copy: "the new version could not be copied next to the app",
  check: "the new version did not pass its checks",
  swap: "the app could not be replaced",
  launch: "the new version could not be started",
  stuck: "Test Bench did not close in time",
  helper: "the update could not start",
};

const FAILED_TEXT = {
  mount: "The disk image could not be opened.",
  copy: "The new version could not be copied next to the app.",
  check: "The new version did not pass its checks.",
  swap: "The app could not be replaced.",
  launch: "The new version could not be started.",
  stuck: "Test Bench did not close in time.",
  helper: "The update could not start.",
  offline: "Test Bench cannot reach the release page. Check your network connection and try again.",
  timeout: "Test Bench cannot reach the release page: it did not answer within 10 seconds. Try again later.",
  "rate-limited": "GitHub is limiting requests from this network. Try again in a few minutes.",
  unexpected: "The release page gave an unexpected answer. Try again later.",
  interrupted: "The download was interrupted. Nothing was installed. Try again: it starts from zero.",
  stalled: "No data arrived for 30 seconds, so the download stopped. Nothing was installed. Try again: it starts from zero.",
  "disk-full": "The disk is full, so the download stopped. Free some space. Nothing was installed. Try again: it starts from zero.",
  "not-writable":
    "Test Bench cannot write to its updates folder, so the download stopped. Nothing was installed. Try again: it starts from zero.",
  mismatch:
    "The downloaded file does not match the published checksum, so it was deleted. Nothing was installed. Try again downloads it from zero.",
  unchecked:
    "The published checksum could not be read or has no entry for this file, so the file was deleted. Nothing was installed. Try again downloads it from zero.",
};

let current = null;
let failedStep = "check";
let stallTimer = null;
let lastBytes = -1;
let lastMove = 0;

function size(bytes) {
  return (bytes / MB).toFixed(1);
}

function speed(bytesPerSecond) {
  return bytesPerSecond >= MB ? `${size(bytesPerSecond)} MB/s` : `${Math.round(bytesPerSecond / 1024)} KB/s`;
}

function timeLeft(seconds) {
  if (seconds == null) return "Time left: calculating…";
  return seconds < 60 ? `Time left: about ${Math.max(1, Math.round(seconds))} s` : `Time left: about ${Math.ceil(seconds / 60)} min`;
}

// Heading text and the section to show, per view.
function describe(state) {
  const view = state.view;
  switch (view.screen) {
    case "not-configured":
      return ["not-configured", "Updates are not set up in this build"];
    case "up-to-date":
      return ["up-to-date", `Test Bench ${state.installed} is up to date`];
    case "available":
      return ["available", "Update available"];
    case "no-installer":
      return ["no-installer", `Test Bench ${view.version} has no installer for this computer yet`];
    case "downloading":
      return ["progress", "Downloading"];
    case "verifying":
      return ["progress", "Checking the file"];
    case "ready":
      return ["progress", "Ready to install"];
    case "installing":
      return ["installing", "Installing the update"];
    case "installer-opened":
      return ["installer-opened", "Finish the install in a terminal"];
    case "failed":
      if (view.step === "install") return ["failed", "The update could not be installed"];
      if (view.step === "check") return ["failed", "Could not check for updates"];
      if (view.step === "download") return ["failed", "Download interrupted"];
      return [
        "failed",
        view.reason === "mismatch" ? "The file does not match the published checksum" : "The file could not be checked",
      ];
    default:
      return ["checking", "Checking for updates…"];
  }
}

function renderAvailable(state) {
  const view = state.view;
  $("available-prerelease").hidden = !view.prerelease;
  $("available-version").textContent = view.version;
  $("available-cancelled").textContent = view.notice === "cancelled" ? "Download cancelled" : "";
  $("notes").textContent = view.notes || "No release notes.";
  $("notes-cut").hidden = !view.notesCut;
  // Self-install mode, folder not writable: no download, the page shows the command to run instead.
  const manual = state.selfInstall && !state.replaceable;
  $("download").hidden = !view.installable || manual;
  $("not-replaceable").hidden = !manual;
  $("available-command").textContent = manual ? state.installCommand : "";
  $("available-command").hidden = !state.installCommand;
  $("available-no-installer").hidden = view.installable;
  $("available-page").hidden = !view.releasePage;
}

// "Waiting for data…" when a download shows no new bytes for this long.
const STALL_MS = 10_000;

function watchStall(downloading, received) {
  if (!downloading) {
    clearInterval(stallTimer);
    stallTimer = null;
    lastBytes = -1;
    $("progress-waiting").textContent = "";
    return;
  }
  if (received !== lastBytes) {
    lastBytes = received;
    lastMove = Date.now();
    $("progress-waiting").textContent = "";
  }
  stallTimer ??= setInterval(() => {
    if (Date.now() - lastMove >= STALL_MS) $("progress-waiting").textContent = "Waiting for data…";
  }, 1000);
}

function renderProgress(state) {
  const view = state.view;
  const step = { downloading: 0, verifying: 1, ready: 2 }[view.screen];
  $("progress-version").textContent = view.version;
  for (const name of ["downloading", "verifying", "ready"]) $(`icon-${name}`).toggleAttribute("hidden", name !== view.screen);
  [...$("steps").children].forEach((item, index) => {
    if (index === step) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
    item.classList.toggle("done", index < step);
    item.querySelector(".sr-only").textContent = index < step ? " (done)" : "";
  });
  $("download-block").hidden = view.screen !== "downloading";
  $("verify-block").hidden = view.screen !== "verifying";
  $("ready-block").hidden = view.screen !== "ready";
  if (view.screen === "ready") {
    $("ready-text").textContent = state.selfInstall ? SELF_INSTALL_TEXT : (READY_TEXT[state.os] ?? READY_TEXT.linux);
    $("install").textContent = state.selfInstall ? SELF_INSTALL_LABEL : (INSTALL_LABEL[state.os] ?? INSTALL_LABEL.linux);
    // The self-install text already says what the missing signature means.
    $("ready-callout").hidden = state.selfInstall;
  }
  watchStall(view.screen === "downloading", view.received);
  if (view.screen !== "downloading") return;

  const bar = $("bar");
  const known = typeof view.total === "number" && view.total > 0;
  $("progress-size").textContent = known
    ? `${size(view.received)} of ${size(view.total)} MB`
    : `${size(view.received)} MB downloaded`;
  $("progress-speed").textContent = `Speed: ${speed(view.bytesPerSecond)}`;
  $("progress-percent").hidden = !known;
  $("progress-left").hidden = !known;
  bar.classList.toggle("indeterminate", !known);
  if (known) {
    const percent = Math.min(100, Math.floor((view.received / view.total) * 100));
    // The value read out by a screen reader moves in steps of 10 percent; the fill and the text are exact.
    const announced = String(Math.floor(percent / 10) * 10);
    bar.setAttribute("aria-valuenow", announced);
    bar.setAttribute("aria-valuetext", `${announced} percent`);
    $("bar-fill").style.width = `${percent}%`;
    $("progress-percent").textContent = `${percent}%`;
    $("progress-left").textContent = timeLeft(view.secondsLeft);
  } else {
    bar.removeAttribute("aria-valuenow");
    bar.setAttribute("aria-valuetext", "Size unknown");
    $("bar-fill").style.width = "";
  }
}

function renderSettings(state) {
  $("installed").textContent = state.installed;
  $("auto-check").checked = state.options.autoCheck;
  $("prerelease").checked = state.options.includePrerelease;
}

function render(state) {
  const [section, title] = describe(state);
  const view = state.view;
  const key = `${view.screen}/${view.step ?? ""}/${view.reason ?? ""}`;
  for (const id of SECTIONS) $(id).hidden = id !== section;
  const root = $(section);
  const heading = root.querySelector("h1");
  heading.textContent = title;
  document.title = `${title} - Test Bench Updates`;

  if (section !== "progress") watchStall(false);
  if (view.screen === "available") renderAvailable(state);
  else if (section === "progress") renderProgress(state);
  else if (view.screen === "no-installer") $("no-installer-page").hidden = !view.releasePage;
  else if (view.screen === "installer-opened") {
    $("command").textContent = view.command;
  } else if (view.screen === "installing") {
    $("installing-text").textContent = `Installing Test Bench ${view.version}. Test Bench will close and open again.`;
  } else if (view.screen === "failed") {
    failedStep = view.step;
    $("failed-text").textContent =
      view.step === "install"
        ? `Update failed: ${REASON_TEXT[view.reason] ?? REASON_TEXT.helper}. You are still on ${state.installed}.`
        : (FAILED_TEXT[view.reason] ?? FAILED_TEXT.unexpected);
  }
  renderSettings(state);

  // Move focus only on a screen change (heading text or step), not on every progress update.
  if (current !== key) {
    $("copied").textContent = "";
    $("available-copied").textContent = "";
    heading.focus();
  }
  current = key;
}

const ACTIONS = {
  check: () => api.check(),
  download: () => api.download(),
  cancel: () => api.cancel(),
  later: () => api.later(),
  skip: () => api.skip(),
  install: () => api.install(),
  "release-page": () => api.openReleasePage(),
  copy: () => {
    api.copyCommand();
    // Only one of the two copy buttons is on screen; the other message is cleared on a screen change.
    $("copied").textContent = "Command copied";
    $("available-copied").textContent = "Command copied";
  },
  // A failed install may not offer the file any more: it checks again, as the contract says.
  retry: () => (failedStep === "check" || failedStep === "install" ? api.check() : api.download()),
};

for (const button of document.querySelectorAll("[data-action]")) {
  button.addEventListener("click", ACTIONS[button.dataset.action]);
}

$("auto-check").addEventListener("change", (event) => api.setOptions({ autoCheck: event.target.checked }));
$("prerelease").addEventListener("change", (event) => api.setOptions({ includePrerelease: event.target.checked }));

api.onState(render);
