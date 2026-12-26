// A stand-in for `gcloud`, so test/run-tests.sh can run tools/hide-look.sh
// against the mock GCS in test/mock-gemini.mjs instead of a real bucket.
//
// run-tests.sh puts a `gcloud` wrapper that execs this file first on PATH for
// those calls only, and checks that `command -v gcloud` resolves to it before
// running anything. It speaks only to FAKE_GCLOUD_MOCK (the local mock) and
// implements only what hide-look.sh's hide / unhide / purge / list use:
//
//   storage ls [-l] gs://B/<object | prefix/ | glob with *>
//   storage cp - gs://B/<name> [--content-type=...]     (body from stdin)
//   storage rm gs://B/<name>
//   storage rm -r gs://B/<prefix>
//
// Exit codes follow gcloud's: 1 when a URL matches nothing. Anything else —
// `functions deploy` (panic) above all — is refused with exit 99, so a test can
// never reach for a real deployment through this.
const MOCK = process.env.FAKE_GCLOUD_MOCK;
const argv = process.argv.slice(2);

function refuse(why) {
  process.stderr.write(`fake gcloud: refusing ${why}: ${argv.join(" ")}\n`);
  process.exit(99);
}
if (!MOCK || !/^http:\/\/127\.0\.0\.1:\d+$/.test(MOCK)) refuse("without a local FAKE_GCLOUD_MOCK");
if (argv[0] !== "storage") refuse("a non-storage command");

const flags = argv.filter((a) => a.startsWith("-") && a !== "-");
const args = argv.slice(2).filter((a) => !a.startsWith("-") || a === "-");
const verb = argv[1];

function parseUrl(u) {
  const m = /^gs:\/\/([^/]+)\/(.*)$/.exec(u || "");
  if (!m) refuse("a non-gs:// URL");
  return { bucket: m[1], name: m[2] };
}
const enc = encodeURIComponent;
const noMatch = () => { process.stderr.write("ERROR: (gcloud) One or more URLs matched no objects.\n"); process.exit(1); };

async function getMeta(bucket, name) {
  const r = await fetch(`${MOCK}/b/${enc(bucket)}/o/${enc(name)}`);
  return r.ok ? r.json() : null;
}
async function list(bucket, { prefix = "", glob = "" } = {}) {
  const out = [];
  let token = "";
  do {
    const qs = new URLSearchParams({ prefix, maxResults: "1000" });
    if (glob) qs.set("matchGlob", glob);
    if (token) qs.set("pageToken", token);
    const r = await fetch(`${MOCK}/b/${enc(bucket)}/o?${qs}`);
    const body = await r.json();
    out.push(...(body.items || []));
    token = body.nextPageToken || "";
  } while (token);
  return out;
}
async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks);
}

if (verb === "ls") {
  const { bucket, name } = parseUrl(args[0]);
  const long = flags.includes("-l");
  let items;
  if (name.includes("*")) items = await list(bucket, { prefix: name.split("*")[0], glob: name });
  else if (name.endsWith("/")) items = await list(bucket, { prefix: name });
  else {
    const one = await getMeta(bucket, name);
    items = one ? [one] : await list(bucket, { prefix: name + "/" });
  }
  if (!items.length) noMatch();
  for (const it of items) {
    const url = `gs://${bucket}/${it.name}`;
    process.stdout.write(long ? `  ${it.size}  ${it.timeCreated}  ${url}\n` : `${url}\n`);
  }
  if (long) process.stdout.write(`TOTAL: ${items.length} objects\n`);
} else if (verb === "cp") {
  if (args[0] !== "-") refuse("cp from anything but stdin");
  const { bucket, name } = parseUrl(args[1]);
  const body = await readStdin();
  const qs = new URLSearchParams({ bucket, name, at: new Date().toISOString() });
  const r = await fetch(`${MOCK}/__put?${qs}`, { method: "POST", body });
  if (!r.ok) process.exit(1);
} else if (verb === "rm") {
  const { bucket, name } = parseUrl(args[0]);
  const names = flags.includes("-r")
    ? (await list(bucket, { prefix: name.replace(/\/?$/, "/") })).map((it) => it.name)
    : ((await getMeta(bucket, name)) ? [name] : []);
  if (!names.length) noMatch();
  for (const n of names) await fetch(`${MOCK}/b/${enc(bucket)}/o/${enc(n)}`, { method: "DELETE" });
} else {
  refuse(`storage ${verb}`);
}
