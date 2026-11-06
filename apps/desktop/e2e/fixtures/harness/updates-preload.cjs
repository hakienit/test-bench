"use strict";
// Stub of the Updates bridge (apps/desktop/updates-preload.cjs): the page's calls are recorded, and the test pushes states.
const { contextBridge } = require("electron");

let callback = () => {};
const calls = [];
const record = (name) => (value) => void calls.push(value === undefined ? [name] : [name, value]);

contextBridge.exposeInMainWorld("testBenchUpdates", {
  onState(next) {
    callback = next;
  },
  check: record("check"),
  download: record("download"),
  cancel: record("cancel"),
  later: record("later"),
  skip: record("skip"),
  install: record("install"),
  setOptions: record("setOptions"),
  storeToken: (value) => void calls.push(["storeToken", String(value)]),
  removeToken: record("removeToken"),
  openReleasePage: record("openReleasePage"),
  copyCommand: record("copyCommand"),
});
contextBridge.exposeInMainWorld("harness", {
  push: (state) => callback(state),
  calls: () => JSON.parse(JSON.stringify(calls)),
});
