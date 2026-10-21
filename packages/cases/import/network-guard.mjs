import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";

function blocked() {
  throw new Error("Network access is disabled in the import worker");
}

for (const target of [dns, dnsPromises]) {
  for (const name of [
    "lookup",
    "lookupService",
    "resolve",
    "resolve4",
    "resolve6",
    "resolveAny",
    "resolveCname",
    "resolveMx",
    "resolveNaptr",
    "resolveNs",
    "resolvePtr",
    "resolveSoa",
    "resolveSrv",
    "resolveTxt",
    "reverse",
  ]) {
    if (typeof target[name] === "function") target[name] = blocked;
  }
}
for (const name of ["createSocket"]) dgram[name] = blocked;
for (const name of ["connect", "createConnection"]) net[name] = blocked;
net.Socket.prototype.connect = blocked;
for (const name of ["connect", "request", "get"]) {
  if (typeof tls[name] === "function") tls[name] = blocked;
  if (typeof http[name] === "function") http[name] = blocked;
  if (typeof https[name] === "function") https[name] = blocked;
}
globalThis.fetch = blocked;
if (typeof globalThis.WebSocket === "function") globalThis.WebSocket = blocked;
syncBuiltinESMExports();
