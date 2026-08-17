/* ============================================================
   Suite 8 — packaging integrity

   Cheap checks for the failures that do not show up in any behavioural
   test but do show up the moment the extension is loaded: a manifest
   pointing at an icon that is a 1x1 placeholder, or version strings that
   disagree with each other so `client_version` no longer tells you which
   build produced which rows.
   ============================================================ */
const fs = require("fs");
const path = require("path");
const { assert, assertEq, section, summary } = require("./harness");

const SRC = process.env.LL_SRC || path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(SRC, f), "utf8");

/** width/height straight out of the PNG IHDR chunk */
function pngSize(file) {
  const b = fs.readFileSync(file);
  const isPng = b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (!isPng) return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), bytes: b.length };
}

(async () => {

  const manifest = JSON.parse(read("manifest.json"));
  const config = read("config.js");
  const VERSION = manifest.version;

  // ------------------------------------------------------------
  section("Versions agree across every file");
  {
    assert(/^\d+\.\d+\.\d+$/.test(VERSION), `manifest version is well-formed (${VERSION})`);
    const m = config.match(/CLIENT_VERSION:\s*"([^"]+)"/);
    assertEq(m && m[1], VERSION, "config CLIENT_VERSION matches the manifest");
    assert(read("content.js").includes(VERSION), "content.js carries the same version");
    assert(read("background.js").includes(VERSION), "background.js carries the same version");
    assert(read("inject.js").includes("inject_ready"), "inject.js still announces itself");
  }

  // ------------------------------------------------------------
  section("Icons are real images at the declared sizes");
  {
    const declared = manifest.icons;
    assert(!!declared, "the manifest declares icons");
    for (const size of Object.keys(declared)) {
      const rel = declared[size];
      const abs = path.join(SRC, rel);
      assert(fs.existsSync(abs), `${rel} exists on disk`);
      if (!fs.existsSync(abs)) continue;
      const p = pngSize(abs);
      assert(!!p, `${rel} is a real PNG`);
      if (!p) continue;
      assertEq(p.w, Number(size), `${rel} is ${size}px wide as declared`);
      assertEq(p.h, Number(size), `${rel} is ${size}px tall as declared`);
      // A 1x1 placeholder is ~70 bytes; anything with actual artwork is far
      // larger. This is the check that would have caught the blank icon.
      assert(p.bytes > 200, `${rel} contains real artwork, not a placeholder (${p.bytes} bytes)`);
    }
  }
  {
    const action = manifest.action && manifest.action.default_icon;
    assert(!!action, "the toolbar action declares its own icons");
    for (const size of Object.keys(action || {})) {
      assert(fs.existsSync(path.join(SRC, action[size])), `toolbar icon ${action[size]} exists`);
    }
  }

  // ------------------------------------------------------------
  section("Manifest wiring is intact");
  {
    assertEq(manifest.manifest_version, 3, "still MV3");
    assert(fs.existsSync(path.join(SRC, manifest.background.service_worker)), "the service worker file exists");
    assertEq(manifest.background.type, "module", "the worker is a module, so config.js can be imported");
    assert(manifest.permissions.includes("storage"), "storage permission is present");

    const cs = manifest.content_scripts[0];
    assert(fs.existsSync(path.join(SRC, cs.js[0])), "the content script file exists");
    assertEq(cs.run_at, "document_start", "it still runs at document_start, before the page can act");

    const war = manifest.web_accessible_resources[0];
    assert(war.resources.includes("inject.js"), "inject.js is web-accessible, or it cannot reach the page world");

    const hosts = manifest.host_permissions.join(" ");
    for (const h of ["chatgpt.com", "claude.ai", "gemini.google.com", "supabase.co"]) {
      assert(hosts.includes(h), `host permission for ${h} is present`);
    }
    assert(fs.existsSync(path.join(SRC, manifest.options_page)), "the options page exists");
    assert(fs.existsSync(path.join(SRC, manifest.action.default_popup)), "the popup exists");
  }

  // ------------------------------------------------------------
  section("Config is coherent");
  {
    assert(/CONSENT_VERSION:\s*"3\.0"/.test(config),
      "consent version is 3.0, matching the attachment-storage wording");
    assert(/STUDY_ID:\s*"[^"]+"/.test(config), "a study id is set");
    // Check the VALUES, not the whole file — isConfigured() legitimately
    // mentions the placeholder strings as the thing it guards against.
    const url = (config.match(/SUPABASE_URL:\s*"([^"]*)"/) || [])[1] || "";
    const key = (config.match(/SUPABASE_ANON_KEY:\s*"([^"]*)"/) || [])[1] || "";
    assert(/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(url), `a real project URL is set (${url})`);
    assert(key.split(".").length === 3 && key.length > 100, "a real JWT anon key is set");
    assert(!url.includes("YOUR_PROJECT") && !key.includes("YOUR_ANON"),
      "neither credential is still a placeholder");
    // The seed list must still exist: it is the fallback before the first
    // successful fetch of the server-side list.
    assert(/CONTEXTS:\s*\[/.test(config), "the context seed list is present for first-run fallback");
    for (const id of ["tutorial", "self_study", "lab", "lecture"]) {
      assert(config.includes(`"${id}"`), `the ${id} context id is in the seed`);
    }
  }

  summary("Suite 8 — packaging");
  process.exit(process.exitCode || 0);
})();
