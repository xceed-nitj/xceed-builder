// `node run.js --prebuild`: makes the prebuilt images (prebuilt.js) that the
// latest main is missing, so the next Tests skip installing and building.
//
// Runs only main's own code, never a developer's change. Installs and builds
// as the preview account of a slot, at that slot's folder, with the same
// commands as a preview, so the result is what a preview would have made.
// The org token (to read main) and the push token stay with the builder; the
// preview account never sees them.
const fs = require("fs");
const path = require("path");
const { run } = require("./exec");
const { cloneMain } = require("./workspace");
const prebuilt = require("./prebuilt");
const { slotSetup, installDeps, buildClient, ensureUser, killAccount } = require("./preview");

async function login(ctx, image, actor, token) {
  const registry = image.split("/")[0];
  await run("docker", ["login", registry, "-u", actor, "--password-stdin"], { log: ctx.log, input: token });
  return registry;
}

/**
 * Returns { mainSha, built: [tags], had: [tags] }. Throws on failure; what
 * failed is in ctx.log, which is never printed.
 */
async function prebuild(ctx, { image, actor, pushToken, sourceRepo, slot = 1 }) {
  if (!image) throw new Error("No image repository (PREBUILT_IMAGE or GITHUB_REPOSITORY)");
  const registry = await login(ctx, image, actor, pushToken);
  const mainDir = path.join(ctx.dir, "main");
  const { user, appDir, asUser } = slotSetup(ctx, slot);
  try {
    const mainSha = await cloneMain(ctx, mainDir, { skip: ["python-ml-service"] }); // only server and client are built
    const t = prebuilt.tags(mainDir, mainSha);
    const want = { server: t.serverDeps, client: t.clientDeps, dist: t.clientDist };
    const missing = {};
    const had = [];
    for (const [part, tag] of Object.entries(want)) {
      if (!tag) continue;
      if (await prebuilt.exists(ctx, image, tag)) had.push(tag);
      else missing[part] = tag;
    }
    if (!Object.keys(missing).length) return { mainSha, built: [], had };

    await ensureUser(ctx, user);
    await killAccount(ctx, user);
    await run("sudo", ["-n", "rm", "-rf", appDir], { check: false, log: ctx.log });
    fs.cpSync(mainDir, appDir, { recursive: true, filter: (p) => path.basename(p) !== ".git" });
    const out = path.join(appDir, ".prebuilt");
    fs.mkdirSync(out, { recursive: true });
    await run("sudo", ["-n", "chown", "-R", `${user}:`, appDir], { log: ctx.log });

    // Tar as the preview account (it owns the files), one folder per bundle so
    // each image's build context is that bundle alone.
    const pack = async (part, cwdPart, what) => {
      const dir = path.join(out, part);
      await asUser("mkdir", ["-p", dir], appDir);
      const file = path.join(dir, `${part}.tar`);
      await asUser("tar", ["-cf", file, "-C", path.join(appDir, cwdPart), what], appDir);
      return file;
    };

    const built = [];
    ctx.log.line("Installing server dependencies");
    if (missing.server) {
      await installDeps(asUser, appDir, "server");
      await prebuilt.pushBundle(ctx, image, missing.server, await pack("server", "server", "node_modules"), sourceRepo);
      built.push(missing.server);
    }
    if (missing.client || missing.dist) {
      ctx.log.line("Installing client dependencies");
      await installDeps(asUser, appDir, "client");
      if (missing.client) {
        // Packed before the build, which writes caches into node_modules.
        await prebuilt.pushBundle(ctx, image, missing.client, await pack("client", "client", "node_modules"), sourceRepo);
        built.push(missing.client);
      }
      if (missing.dist) {
        ctx.log.line("Building the client");
        await buildClient(asUser, appDir);
        await prebuilt.pushBundle(ctx, image, missing.dist, await pack("dist", "client", "dist"), sourceRepo);
        built.push(missing.dist);
      }
    }
    return { mainSha, built, had };
  } finally {
    await killAccount(ctx, user);
    await run("sudo", ["-n", "rm", "-rf", appDir], { check: false, log: ctx.log });
    await run("docker", ["logout", registry], { check: false, log: null });
  }
}

module.exports = { prebuild };
