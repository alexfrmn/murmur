import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix } from "node:path";

test("the file deployment list includes the daemon's local runtime imports", () => {
  const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
  const list = read("deploy/production-file-deploy.sh").match(/^FILES=\(([\s\S]*?)^\)/m);
  assert.ok(list);
  const files = new Set(Array.from(list[1].matchAll(/^\s*"([^"]+)"/gm), ([, file]) => file));
  assert.ok(files.has("scripts/murmur-daemon.mjs"));
  assert.ok(files.has("packages/core/dist/src/index.js"));
  const missing = [];
  for (const file of files) {
    if (!/\.m?js$/.test(file)) continue;
    for (const [, relative] of read(file).matchAll(/\bfrom\s+["'](\.\.?\/[^"']+)["']/g)) {
      const dependency = posix.join(posix.dirname(file), relative);
      if (!files.has(dependency)) missing.push({ file, dependency });
    }
  }
  assert.deepEqual(missing, []);
});
