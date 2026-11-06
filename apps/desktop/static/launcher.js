"use strict";

const MIN_LENGTH = 12;
const TOO_SHORT = "The passphrase must have at least 12 characters.";
const MISMATCH = "This passphrase does not match this data directory. Try again.";

// Messages of a slow start, after this many milliseconds on the starting screen.
const SLOW = [
  [10_000, "This is taking longer than usual. The first start after an update can be slow."],
  [45_000, "Still starting. If this does not finish, quit and open Test Bench again. If it keeps happening, send the details to your team."],
];

// What to do, per kind of start failure. The cause itself is the message of the shell or the server.
const ADVICE = {
  port: "Close the programs that use these ports, then try again.",
  "data-dir": "Check that the data folder exists, that you can write to it and that no other program uses it. Then try again.",
  keystore: "The key that protects your secrets cannot be used. Open Test Bench with the same computer account as before, then try again.",
  stopped: "Restart Test Bench to continue. If this keeps happening, copy the details and send them to your team.",
  generic: "Try again. If this keeps happening, copy the details and send them to your team.",
};

const screens = ["starting", "stopping", "passphrase", "error"];
const $ = (id) => document.getElementById(id);
const input = $("passphrase-input");
const passphraseError = $("passphrase-error");
const toggle = $("passphrase-toggle");
let current = null;
let timers = [];
let copyText = "";

function show(name) {
  for (const id of screens) $(id).hidden = id !== name;
  const root = $(name);
  document.title = root.querySelector("h1").textContent + " - Test Bench";
  // Move focus only on a screen change, not when the same screen gets a new error.
  if (current !== name) (name === "passphrase" ? input : root.querySelector("h1")).focus();
  if (current !== name) {
    timers.forEach(clearTimeout);
    timers = [];
    $("starting-slow").textContent = "";
    if (name === "starting") for (const [after, text] of SLOW) timers.push(setTimeout(() => ($("starting-slow").textContent = text), after));
  }
  current = name;
}

function setPassphraseError(text) {
  passphraseError.textContent = text;
  input.setAttribute("aria-invalid", text ? "true" : "false");
}

function render(state) {
  if (state.screen === "passphrase") {
    setPassphraseError(state.error === "mismatch" ? MISMATCH : state.error === "too-short" ? TOO_SHORT : "");
    show("passphrase");
    if (state.error) input.focus();
  } else if (state.screen === "error") {
    const kind = state.kind in ADVICE ? state.kind : "generic";
    $("error-message").textContent = state.message;
    $("error-advice").textContent = ADVICE[kind];
    const detail = $("error-detail");
    detail.hidden = state.detail == null;
    detail.open = false;
    $("error-detail-text").textContent = state.detail ?? "";
    copyText = state.detail == null ? state.message : `${state.message}\n\n${state.detail}`;
    $("error-copied").textContent = "";
    $("error-retry").textContent = kind === "stopped" ? "Restart" : "Try again";
    // A keystore mismatch fails the same way again; the advice says what to do instead.
    $("error-retry").hidden = typeof window.testBench.retry !== "function" || kind === "keystore";
    show("error");
  } else if (state.screen === "stopping") {
    show("stopping");
  } else {
    show("starting");
  }
}

$("passphrase-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (input.value.length < MIN_LENGTH) {
    setPassphraseError(TOO_SHORT);
    input.focus();
    return;
  }
  const value = input.value;
  input.value = "";
  input.type = "password";
  toggle.textContent = "Show";
  setPassphraseError("");
  window.testBench.submitPassphrase(value);
});

input.addEventListener("input", () => {
  if (input.getAttribute("aria-invalid") === "true") setPassphraseError("");
});

toggle.addEventListener("click", () => {
  const reveal = input.type === "password";
  input.type = reveal ? "text" : "password";
  toggle.textContent = reveal ? "Hide" : "Show";
  input.focus();
});

$("error-retry").addEventListener("click", () => window.testBench.retry());

$("error-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(copyText);
    $("error-copied").textContent = "Details copied.";
  } catch {
    // No clipboard access: show the text, selected, so that Ctrl+C works.
    const detail = $("error-detail");
    detail.hidden = false;
    detail.open = true;
    $("error-detail-text").textContent = copyText;
    getSelection().selectAllChildren($("error-detail-text"));
    $("error-copied").textContent = "Could not copy. The details are selected: press Ctrl+C.";
  }
});

for (const button of document.querySelectorAll("[data-quit]")) {
  button.addEventListener("click", () => window.testBench.quit());
}

window.testBench.onState(render);
