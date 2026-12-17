import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import vm from "node:vm";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

const source = readFileSync(new URL("./index.js", import.meta.url), "utf8");
function handlers(overrides = {}) {
  const prefix = source.slice(source.indexOf("async function handleTool("), source.indexOf("const server = new Server("));
  const calls = [];
  let paused = false;
  const ctx = {
    process, path, setTimeout, ensureMpv: async () => {},
    mpv: async (...args) => calls.push(["mpv", ...args]),
    isMpvRunning: async () => true,
    getProperty: async (prop) => ({ pause: paused, "idle-active": false, "core-idle": false, path: "sample.mp4" })[prop],
    setProperty: async (prop, val) => { calls.push([prop, val]); if (prop === "pause") paused = val; },
    info: (text) => ({ text }), ok: (text) => ({ text }), fail: (text) => ({ text, isError: true }),
    readPlaylist: () => ["a.mp4", "b.mp4"], writePlaylist: (...args) => calls.push(["write", ...args]),
    ...overrides,
  };
  return { run: vm.runInNewContext(prefix + "\nhandleTool", ctx), calls };
}
function restart(events) {
  const prefix = source.slice(source.indexOf("function ipcCommand("), source.indexOf("let reqId"));
  const client = new EventEmitter();
  client.setEncoding = () => {};
  client.destroy = () => {};
  client.write = () => {
    for (const e of events) client.emit("data", JSON.stringify(e) + "\n");
  };
  const run = vm.runInNewContext(prefix + "\nipcCommand", {
    net: { createConnection: () => { queueMicrotask(() => client.emit("connect")); return client; } },
    PIPE_PATH: "fake", setTimeout, clearTimeout,
  });
  return run({command:["loadfile","sample.mp4","replace"],request_id:7},{waitForFile:true});
}
test("pause and resume are idempotent", async () => {
  const { run,calls }=handlers();
  for (let i=0;i<2;i++) assert.equal((await run("player_pause",{})).text,"Paused");
  for (let i=0;i<2;i++) assert.equal((await run("player_resume",{})).text,"Resumed");
  assert.deepEqual(calls,[["pause",true],["pause",true],["pause",false],["pause",false]]);
});
test("append only queues; it never changes pause or reports playing", async () => {
  const { run,calls }=handlers();
  assert.equal((await run("player_play",{path:"sample.mp4",append:true})).text, "Queued: sample.mp4");
  assert.deepEqual(calls.map(([kind, command, args]) => [kind, command, Array.from(args)]), [["mpv","loadfile",["sample.mp4","append"]]]);
});
test("playing requires loaded file and active playback", async () => {
  const { run,calls }=handlers();
  assert.equal((await run("player_play",{path:"sample.mp4"})).text,"Playing: sample.mp4");
  assert.equal(calls[0][3].waitForFile,true);
  assert.equal((await run("player_play",{path:"wrong.mp4"})).isError,true);
});
test("load failure doesn't report playing", async () => {
  const { run }=handlers({mpv:async()=>{throw new Error("load failed");}});
  assert.equal((await run("player_play",{path:"sample.mp4"})).isError,true);
});
test("editing a saved playlist never accesses the live queue", async () => {
  const { run,calls }=handlers({isMpvRunning:async()=>{throw new Error("live queue accessed");}});
  assert.match((await run("playlist_remove",{name:"list",index:0})).text,/Live queue unchanged/);
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],"write");
  assert.deepEqual(calls[0][2],["b.mp4"]);
});
test("IPC ignores unrelated replies and waits for file-loaded", async () => {
  assert.equal(await restart([
    {request_id:6,error:"unrelated"},
    {request_id:7,error:"success",data:"ack"},
    {event:"start-file",playlist_entry_id:42},
    {event:"file-loaded"},
  ]),"ack");
});
test("IPC reports the media-open error even after a loadfile acknowledgement", async () => {
  await assert.rejects(restart([
    {request_id:7,error:"success"},
    {event:"start-file",playlist_entry_id:42},
    {event:"end-file",playlist_entry_id:42,reason:"error",file_error:"file not found"},
  ]),/file not found/);
});
