"use strict";

const api = window.testBenchBanner;
const $ = (id) => document.getElementById(id);
const MB = 1024 * 1024;

// After "Update failed: " and before ". You are still on <installed>." (no full stop at the end).
const REASON_TEXT = {
  offline: "Test Bench cannot reach the release page",
  timeout: "the release page did not answer within 10 seconds",
  "rate-limited": "GitHub is limiting requests from this network",
  unexpected: "the release page gave an unexpected answer",
  interrupted: "the download was interrupted",
  stalled: "no data arrived for 30 seconds",
  "disk-full": "the disk is full",
  "not-writable": "Test Bench cannot write to its updates folder",
  mismatch: "the download does not match the published checksum",
  unchecked: "the published checksum could not be read",
  mount: "the disk image could not be opened",
  copy: "the new version could not be copied next to the app",
  check: "the new version did not pass its checks",
  swap: "the app could not be replaced",
  launch: "the new version could not be started",
  stuck: "Test Bench did not close in time",
  helper: "the update could not start",
};

// The buttons each view shows, in page order; the label of "update" changes on a failure.
const BUTTONS = ["update", "copy", "cancel", "later", "skip"];

let key = "";

function show(buttons) {
  for (const name of BUTTONS) $(name).hidden = !buttons.includes(name);
}

// Heading, text, progress and buttons per view. Views the banner is never shown for (the shell hides it) render nothing.
function render(state) {
  const view = state.view;
  const title = $("title");
  const text = $("text");
  const bar = $("progress");
  let buttons = [];
  let shown = true;
  let heading = "";
  let message = "";
  let manual = false;
  let progress = false;
  let updateLabel = "Update";

  switch (view.screen) {
    case "available":
      heading = `Test Bench ${view.version} is available${view.prerelease ? " (pre-release)" : ""}`;
      manual = !state.replaceable;
      buttons = manual ? ["later", "skip"] : ["update", "later", "skip"];
      if (manual && state.installCommand) buttons.unshift("copy");
      break;
    case "checking":
      message = "Checking for updates…";
      break;
    case "downloading": {
      const known = typeof view.total === "number" && view.total > 0;
      const percent = known ? Math.min(100, Math.floor((view.received / view.total) * 100)) : 0;
      message = `Downloading Test Bench ${view.version}: ${known ? `${percent}%` : `${(view.received / MB).toFixed(1)} MB`}`;
      progress = true;
      buttons = ["cancel"];
      bar.classList.toggle("indeterminate", !known);
      if (known) {
        // The value read out by a screen reader moves in steps of 10 percent; the fill and the text are exact.
        const announced = String(Math.floor(percent / 10) * 10);
        bar.setAttribute("aria-valuenow", announced);
        bar.setAttribute("aria-valuetext", `${announced} percent`);
        $("bar-fill").style.width = `${percent}%`;
      } else {
        bar.removeAttribute("aria-valuenow");
        bar.setAttribute("aria-valuetext", "Size unknown");
        $("bar-fill").style.width = "";
      }
      break;
    }
    case "verifying":
      message = "Checking the download…";
      break;
    case "ready":
      message = `Test Bench ${view.version} is downloaded and checked.`;
      buttons = ["update", "later"];
      break;
    case "installing":
      message = `Installing Test Bench ${view.version}. Test Bench will close and open again.`;
      break;
    case "failed":
      message = `Update failed: ${REASON_TEXT[view.reason] ?? REASON_TEXT.unexpected}. You are still on ${state.installed}.`;
      buttons = ["update", "later"];
      updateLabel = "Update again";
      break;
    default:
      shown = false;
  }

  const next = `${view.screen}/${view.step ?? ""}/${view.reason ?? ""}/${view.version ?? ""}`;
  if (next !== key) $("copied").textContent = "";
  key = next;

  $("card").hidden = !shown;
  title.hidden = !heading;
  title.textContent = heading;
  text.hidden = !message;
  text.textContent = message;
  $("cancelled").hidden = !(view.screen === "available" && view.notice === "cancelled");
  $("manual").hidden = !manual;
  $("command").textContent = manual ? state.installCommand : "";
  $("command").hidden = !(manual && state.installCommand);
  bar.hidden = !progress;
  $("update").textContent = updateLabel;
  // A download changes the text many times a second: the progress bar speaks for it, so the region stays quiet.
  $("live").setAttribute("aria-live", view.screen === "downloading" ? "off" : "polite");
  show(buttons);
  // body, not documentElement: the root never reports less than the view's own height, so the card could never shrink.
  api.fit(document.body.scrollHeight);
}

const ACTIONS = {
  update: () => api.update(),
  cancel: () => api.cancel(),
  later: () => api.later(),
  skip: () => api.skip(),
  copy: () => {
    api.copyCommand();
    $("copied").textContent = "Command copied";
    api.fit(document.body.scrollHeight);
  },
};

for (const button of document.querySelectorAll("[data-action]")) {
  button.addEventListener("click", ACTIONS[button.dataset.action]);
}

api.onState(render);
