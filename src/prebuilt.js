// Prebuilt pieces for Test, so a preview does not install and build the whole
// site from nothing on every run (a fresh GitHub runner has no cache, and the
// public builder repo is not allowed one).
//
// Three kinds of image, all in the builder repo's own package on ghcr.io:
//
//   server-deps-<hash>   server/node_modules for one server/package.json + yarn.lock
//   client-deps-<hash>   client/node_modules for one client/package.json + yarn.lock
//   client-dist-<sha>    client/dist of main at <sha>, built exactly as a preview
//                        builds it (VITE_PREVIEW=1, no source maps)
//
// What is in them is safe to be public: third-party npm packages, and the
// built client bundle, which the live site already serves to anyone (without
// source maps). No XCEED source code, no .env, no secret.
//
// `node run.js --prebuild` (workflow prebuild.yml, every 20 minutes) makes any
// that main is missing. A Test uses them when they match and otherwise does
// what it always did, so a missing or stale image only costs time:
//   - node_modules: the hash covers package.json and yarn.lock, and the preview
//     still runs `yarn install --frozen-lockfile` afterwards. Yarn sees its
//     integrity file matches and finishes in seconds; if anything differs it
//     installs as before.
//   - client/dist: only when the change touches nothing under client/, and
//     only the build of the exact main commit the change was applied to.
//
// Each image holds one uncompressed tar at /bundle.tar (the registry
// compresses layers itself).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { run } = require("./exec");

const BUNDLE = "/bundle.tar";

/** ghcr.io/<owner>/<builder repo>, or null when prebuilt images are off. */
function imageRepo(env = process.env) {
  if (env.PREBUILT_IMAGE === "off") return null;
  if (env.PREBUILT_IMAGE) return env.PREBUILT_IMAGE.toLowerCase();
  if (env.GITHUB_REPOSITORY) return `ghcr.io/${env.GITHUB_REPOSITORY.toLowerCase()}`;
  return null;
}

/**
 * A short hash of what decides a node_modules folder: the package.json and
 * lockfile, plus the Node ABI and platform (native modules differ by them).
 * null when there is no lockfile to key it by.
 */
function depsHash(appDir, part, runtime = `${process.platform}-${process.arch}-${process.versions.modules}`) {
  const lock = path.join(appDir, part, "yarn.lock");
  const pkg = path.join(appDir, part, "package.json");
  if (!fs.existsSync(lock) || !fs.existsSync(pkg)) return null;
  const h = crypto.createHash("sha256");
  h.update(runtime).update("\0");
  h.update(fs.readFileSync(pkg)).update("\0");
  h.update(fs.readFileSync(lock));
  return h.digest("hex").slice(0, 20);
}

function tags(appDir, mainSha) {
  return {
    serverDeps: depsHash(appDir, "server") && `server-deps-${depsHash(appDir, "server")}`,
    clientDeps: depsHash(appDir, "client") && `client-deps-${depsHash(appDir, "client")}`,
    clientDist: /^[0-9a-f]{40}$/.test(String(mainSha)) ? `client-dist-${mainSha}` : null,
  };
}

/** Whether a change can alter the client build. Anything under client/ does. */
function touchesClient(changedFiles) {
  return changedFiles.some((f) => f === "client" || String(f).startsWith("client/"));
}

/**
 * Private images: when PREBUILT_PULL_TOKEN is set (a read-only token; in
 * GitHub Actions, the job's own GITHUB_TOKEN with packages: read), logs in to
 * the registry with it for the pulls that follow. The login lives in a private
 * docker config folder of its own, so it never touches another job's pulls and
 * is deleted by done(). Never throws: without a token, or if the login fails,
 * pulls are anonymous (public images still work) and a missing image just
 * means building here, as before.
 * Returns { env, done }: pass env to exists / fetchBundle.
 */
async function pullLogin(ctx, image, env = process.env) {
  const token = env.PREBUILT_PULL_TOKEN;
  if (!token || !image) return { env: process.env, done: async () => {} };
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(ctx.dir, "docker-"));
    const dockerEnv = { ...process.env, DOCKER_CONFIG: dir };
    const user = env.PREBUILT_PULL_USER || env.GITHUB_ACTOR || "devws-builder";
    const r = await run("docker", ["login", image.split("/")[0], "-u", user, "--password-stdin"], { env: dockerEnv, log: ctx.log, input: token, check: false });
    if (r.code !== 0) throw new Error("login refused");
    return { env: dockerEnv, done: async () => fs.rmSync(dir, { recursive: true, force: true }) };
  } catch {
    ctx.log.line("Could not log in to the image registry; pulling without a login");
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    return { env: process.env, done: async () => {} };
  }
}

/** Whether image:tag exists in the registry. */
async function exists(ctx, image, tag, env) {
  const r = await run("docker", ["manifest", "inspect", `${image}:${tag}`], { env, check: false, log: null, timeoutMs: 60 * 1000 });
  return r.code === 0;
}

/**
 * Pulls image:tag and copies its bundle to `file`. Resolves false (never
 * throws) when the image is missing or anything goes wrong: the caller then
 * builds the usual way.
 */
async function fetchBundle(ctx, image, tag, file, env) {
  const ref = `${image}:${tag}`;
  const name = `devws-prebuilt-${crypto.randomBytes(4).toString("hex")}`;
  try {
    const pulled = await run("docker", ["pull", "-q", ref], { env, check: false, log: ctx.log, timeoutMs: 10 * 60 * 1000 });
    if (pulled.code !== 0) return false;
    // A scratch image has no program to run; create (never start) a container
    // just to copy the file out of it.
    const made = await run("docker", ["create", "--name", name, ref, "/none"], { env, check: false, log: ctx.log });
    if (made.code !== 0) return false;
    const copied = await run("docker", ["cp", `${name}:${BUNDLE}`, file], { env, check: false, log: ctx.log, timeoutMs: 10 * 60 * 1000 });
    return copied.code === 0 && fs.existsSync(file);
  } catch {
    return false;
  } finally {
    await run("docker", ["rm", "-f", name], { env, check: false, log: null }).catch(() => {});
    // The image layers are no longer needed once the bundle is out.
    await run("docker", ["rmi", ref], { env, check: false, log: null }).catch(() => {});
  }
}

/**
 * Builds image:tag holding `bundleFile` and pushes it. The bundle's folder is
 * the whole build context, so nothing else is sent.
 */
async function pushBundle(ctx, image, tag, bundleFile, sourceRepo) {
  const ref = `${image}:${tag}`;
  const dockerfile = [
    "FROM scratch",
    // Links the package to the builder repo on GitHub.
    sourceRepo ? `LABEL org.opencontainers.image.source="https://github.com/${sourceRepo}"` : "",
    `COPY ${path.basename(bundleFile)} ${BUNDLE}`,
    "",
  ].join("\n");
  await run("docker", ["build", "-q", "-f", "-", "-t", ref, path.dirname(bundleFile)], { log: ctx.log, input: dockerfile, timeoutMs: 15 * 60 * 1000 });
  await run("docker", ["push", "-q", ref], { log: ctx.log, timeoutMs: 15 * 60 * 1000 });
  await run("docker", ["rmi", ref], { check: false, log: null });
}

module.exports = { pullLogin, imageRepo, depsHash, tags, touchesClient, exists, fetchBundle, pushBundle, BUNDLE };
