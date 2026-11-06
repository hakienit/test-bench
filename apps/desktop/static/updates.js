"use strict";

const api = window.testBenchUpdates;
const $ = (id) => document.getElementById(id);

const SECTIONS = ["checking", "not-configured", "up-to-date", "available", "no-installer", "progress", "installer-opened", "failed"];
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

const FAILED_TEXT = {
  offline: "Test Bench cannot reach the release page. Check your network connection and try again.",
  timeout: "Test Bench cannot reach the release page: it did not answer within 10 seconds. Try again later.",
  "sign-in": "The release page needs sign-in. Store a GitLab access token under Settings, then try again.",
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
let saving = false; // a token was sent and its result has not come back yet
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
    case "installer-opened":
      return ["installer-opened", "Finish the install in a terminal"];
    case "failed":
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
  $("download").hidden = !view.installable;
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
    $("ready-text").textContent = READY_TEXT[state.os] ?? READY_TEXT.linux;
    $("install").textContent = INSTALL_LABEL[state.os] ?? INSTALL_LABEL.linux;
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
  const unavailable = state.token === "unavailable";
  $("token-state").textContent = state.token === "stored" ? "stored" : unavailable ? "unavailable" : "not set";
  $("token-unavailable").hidden = !unavailable;
  $("token-input").disabled = unavailable;
  $("token-save").disabled = unavailable || $("token-input").value === "";
  $("token-remove").hidden = state.token !== "stored";
  if (state.token !== "stored") endRemove();
  const invalid = state.tokenError === "invalid";
  $("token-error").textContent = invalid ? "That token is not valid. Use 1 to 512 characters, with no spaces." : "";
  $("token-input").setAttribute("aria-invalid", String(invalid));
  if (saving && (invalid || state.token === "stored")) {
    $("token-saved").textContent = invalid ? "" : "Token saved";
    saving = false;
  }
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
    if (current !== key) $("copied").textContent = "";
  } else if (view.screen === "failed") {
    failedStep = view.step;
    $("add-token").hidden = view.reason !== "sign-in" || state.token === "unavailable";
    $("retry").classList.toggle("secondary", !$("add-token").hidden);
    $("failed-text").textContent = FAILED_TEXT[view.reason] ?? FAILED_TEXT.unexpected;
  }
  renderSettings(state);

  // Move focus only on a screen change (heading text or step), not on every progress update.
  if (current !== key) heading.focus();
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
    $("copied").textContent = "Command copied";
  },
  retry: () => (failedStep === "check" ? api.check() : api.download()),
  "add-token": () => {
    $("settings").open = true;
    $("token-input").focus();
  },
};

for (const button of document.querySelectorAll("[data-action]")) {
  button.addEventListener("click", ACTIONS[button.dataset.action]);
}

$("auto-check").addEventListener("change", (event) => api.setOptions({ autoCheck: event.target.checked }));
$("prerelease").addEventListener("change", (event) => api.setOptions({ includePrerelease: event.target.checked }));

// Removing asks first, in place, instead of a dialog.
function endRemove() {
  $("token-confirm").hidden = true;
  $("token-actions").hidden = false;
}

$("token-remove").addEventListener("click", () => {
  $("token-actions").hidden = true;
  $("token-confirm").hidden = false;
  $("token-remove-no").focus();
});
$("token-remove-no").addEventListener("click", () => {
  endRemove();
  $("token-remove").focus();
});
$("token-remove-yes").addEventListener("click", () => {
  endRemove();
  $("token-saved").textContent = "";
  api.removeToken();
  $("token-input").focus(); // the Remove button disappears
});
$("token-input").addEventListener("input", (event) => {
  $("token-save").disabled = event.target.value === "";
  $("token-saved").textContent = "";
});
$("token-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("token-input");
  const value = input.value;
  if (value === "") return;
  input.value = "";
  $("token-save").disabled = true;
  saving = true;
  api.storeToken(value);
  input.focus();
});

api.onState(render);
