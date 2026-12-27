import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { finisher } from "../src/finish.ts";

test("waits for the work, whatever else goes wrong, and keeps the first exit code", async () => {
  const codes: number[] = [];
  const work = Promise.withResolvers<void>();
  let started = 0;
  const finish = finisher(
    () => {
      started += 1;
      return work.promise;
    },
    60_000,
    (code) => codes.push(code),
  );
  finish(1);
  finish();
  await setImmediate();
  assert.deepEqual(codes, []);
  work.resolve();
  await setImmediate();
  assert.deepEqual(codes, [1]);
  assert.equal(started, 1);
});

test("doesn't wait forever, or for work that failed", async () => {
  const exited = Promise.withResolvers<number>();
  finisher(() => new Promise(() => {}), 10, exited.resolve)();
  assert.equal(await exited.promise, 0);
  const failed = Promise.withResolvers<number>();
  finisher(() => Promise.reject(new Error("x")), 60_000, failed.resolve)(1);
  assert.equal(await failed.promise, 1);
});
