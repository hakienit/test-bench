"use strict";
// Stub of the launcher bridge (apps/desktop/preload.cjs): the page's calls are recorded, and the test pushes states.
const { contextBridge } = require("electron");

let callback = () => {};
const calls = [];

contextBridge.exposeInMainWorld("testBench", {
  onState(next) {
    callback = next;
  },
  submitPassphrase: (value) => void calls.push(["submitPassphrase", String(value)]),
  retry: () => void calls.push(["retry"]),
  quit: () => void calls.push(["quit"]),
});
contextBridge.exposeInMainWorld("harness", {
  push: (state) => callback(state),
  calls: () => calls.map((call) => [...call]),
});
