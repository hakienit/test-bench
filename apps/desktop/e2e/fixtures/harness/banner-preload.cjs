"use strict";
// Stub of the banner bridge (apps/desktop/banner-preload.cjs): the page's calls are recorded, and the test pushes states.
// `fit` records its height argument too, so a test can see that the page sends a number.
const { contextBridge } = require("electron");

let callback = () => {};
const calls = [];
const record = (name) => (value) => void calls.push(value === undefined ? [name] : [name, value]);

contextBridge.exposeInMainWorld("testBenchBanner", {
  onState(next) {
    callback = next;
  },
  update: record("update"),
  cancel: record("cancel"),
  later: record("later"),
  skip: record("skip"),
  copyCommand: record("copyCommand"),
  fit: record("fit"),
});
contextBridge.exposeInMainWorld("harness", {
  push: (state) => callback(state),
  calls: () => JSON.parse(JSON.stringify(calls)),
});
