// Remix 2 uses React Router 6, whose matchers live in @remix-run/router.
// Backport the upstream linear scan for CVE-2026-139998 (MIT):
// https://github.com/remix-run/react-router/commit/6cc6f7a657e5808a510627ac6d9c0456ddeda9f0
// Remove with the Trivy exception when upgrading to a fixed router release.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { argv } from "node:process";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const router = require.resolve("@remix-run/router");
assert.equal(require("react-router/package.json").version, "6.30.6");
assert.equal(require("@remix-run/router/package.json").version, "1.23.4");
for (const consumer of ["react-router", "react-router-dom", "@remix-run/react", "@remix-run/server-runtime"]) {
  assert.equal(createRequire(require.resolve(consumer)).resolve("@remix-run/router"), router, consumer);
}

function trimRouterSlashes(path, minLength = 0) {
  let end = path.length;
  while (end > minLength && path.charCodeAt(end - 1) === 47) end--;
  return end === path.length ? path : path.slice(0, end);
}

const checkOnly = argv.includes("--check");
for (const file of ["router.js", "router.cjs.js", "router.umd.js", "router.umd.min.js"]) {
  const path = join(dirname(router), file);
  const source = readFileSync(path, "utf8");
  let patched = source;
  if (!checkOnly && !source.includes(trimRouterSlashes.toString())) {
    const minified = file === "router.umd.min.js";
    const base = minified ? "i" : "matchedPathname";
    const splat = minified ? "i.slice(0,i.length-e.length)" :
      "matchedPathname.slice(0, matchedPathname.length - splatValue.length)";
    const space = minified ? "" : " ";
    for (const expression of [base, splat]) {
      const old = expression + '.replace(/(.)\\/+$/,' + space + '"$1")';
      patched = patched.replace(old, () => "trimRouterSlashes(" + expression + ", 1)");
    }
    for (const expression of minified ? ["t", "e"] : ["fromPathname", "pathname"]) {
      const old = expression + '.replace(/\\/+$/,' + space + '"")';
      patched = patched.replace(old, () => "trimRouterSlashes(" + expression + ")");
    }
    // Function declarations are hoisted. Leave the bundle's strict-mode directive intact.
    patched += "\n" + trimRouterSlashes.toString() + "\n";
  }
  assert.ok(patched.includes(trimRouterSlashes.toString()), file);
  assert.equal(patched.split("trimRouterSlashes(").length - 1, 5, file);
  assert.ok(!patched.includes("\\/+$"), file);
  if (patched !== source) writeFileSync(path, patched);
}

const { matchPath, matchRoutes, resolvePath } = require("react-router");
assert.equal(matchPath("/", "///").pathnameBase, "/");
assert.equal(matchPath("/orders/*", "/orders/42///").pathnameBase, "/orders");
assert.equal(matchRoutes([{ path: "/orders/:id" }], "/orders/42///")[0].params.id, "42");
assert.equal(resolvePath("42", "/orders///").pathname, "/orders/42");
