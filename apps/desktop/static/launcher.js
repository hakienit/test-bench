"use strict";

const MIN_LENGTH = 12;
const TOO_SHORT = "The passphrase must have at least 12 characters.";
const MISMATCH = "This passphrase does not match this data directory. Try again.";

const screens = ["starting", "passphrase", "error"];
const input = document.getElementById("passphrase-input");
const passphraseError = document.getElementById("passphrase-error");
let current = null;

function show(name) {
  for (const id of screens) document.getElementById(id).hidden = id !== name;
  const root = document.getElementById(name);
  document.title = root.querySelector("h1").textContent + " - Test Bench";
  // Move focus only on a screen change, not when the same screen gets a new error.
  if (current !== name) (name === "passphrase" ? input : root.querySelector("h1")).focus();
  current = name;
}

function render(state) {
  if (state.screen === "passphrase") {
    passphraseError.textContent = state.error === "mismatch" ? MISMATCH : state.error === "too-short" ? TOO_SHORT : "";
    show("passphrase");
    if (state.error) input.focus();
  } else if (state.screen === "error") {
    document.getElementById("error-message").textContent = state.message;
    const detail = document.getElementById("error-detail");
    detail.hidden = state.detail == null;
    detail.open = false;
    document.getElementById("error-detail-text").textContent = state.detail ?? "";
    show("error");
  } else {
    show("starting");
  }
}

document.getElementById("passphrase-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (input.value.length < MIN_LENGTH) {
    passphraseError.textContent = TOO_SHORT;
    input.focus();
    return;
  }
  const value = input.value;
  input.value = "";
  passphraseError.textContent = "";
  window.testBench.submitPassphrase(value);
});

for (const button of document.querySelectorAll("[data-quit]")) {
  button.addEventListener("click", () => window.testBench.quit());
}

window.testBench.onState(render);
