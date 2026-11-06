import assert from "node:assert/strict";
import test from "node:test";
import { serverArgs } from "./server-args.ts";

test("start passes the shell's SSH agent socket as one argument, unless it is unset or already given", () => {
  assert.deepEqual(serverArgs(["--port", "4400"], { SSH_AUTH_SOCK: "/tmp/agent.sock" }), ["--port", "4400", "--ssh-auth-sock=/tmp/agent.sock"]);
  assert.deepEqual(serverArgs(["--port", "4400"], {}), ["--port", "4400"]);
  assert.deepEqual(serverArgs([], { SSH_AUTH_SOCK: " " }), []);
  assert.deepEqual(serverArgs(["--ssh-auth-sock", "/mine"], { SSH_AUTH_SOCK: "/tmp/agent.sock" }), ["--ssh-auth-sock", "/mine"]);
  assert.deepEqual(serverArgs(["--ssh-auth-sock=/mine"], { SSH_AUTH_SOCK: "/tmp/agent.sock" }), ["--ssh-auth-sock=/mine"]);
  assert.deepEqual(serverArgs([], { SSH_AUTH_SOCK: "-x" }), ["--ssh-auth-sock=-x"], "a value like an option stays a value");
});
