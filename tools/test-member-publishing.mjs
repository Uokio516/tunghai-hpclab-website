import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import sqlite3 from "sqlite3";
import { open } from "sqlite";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const tempRoot = path.resolve(os.tmpdir());
const dataDir = await mkdtemp(path.join(tempRoot, "hpclab-members-test-"));
const token = randomBytes(32).toString("hex");
const port = await new Promise((resolve, reject) => {
  const socket = net.createServer();
  socket.once("error", reject);
  socket.listen(0, "127.0.0.1", () => {
    const address = socket.address();
    socket.close(() => resolve(address.port));
  });
});
const base = `http://127.0.0.1:${port}`;
let service;
let output = "";

async function start() {
  service = spawn(process.execPath, ["--import", "tsx", "member-service.ts"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), MEMBER_DATA_DIR: dataDir, MEMBER_SERVICE_TOKEN: token, PUBLICATION_SYNC_DISABLED: "true" },
  });
  service.stdout.on("data", chunk => { output += chunk.toString(); });
  service.stderr.on("data", chunk => { output += chunk.toString(); });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (service.exitCode !== null) throw new Error(`Member service stopped: ${output.slice(-1200)}`);
    try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* Starting. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Member service did not start: ${output.slice(-1200)}`);
}

async function stop() {
  if (!service || service.exitCode !== null) return;
  const exited = new Promise(resolve => service.once("exit", resolve));
  service.kill();
  await exited;
  service = undefined;
}

async function api(route, { method = "GET", body, cookie, expected = 200, contentType = "application/json" } = {}) {
  const response = await fetch(`${base}${route}`, {
    method, headers: {
      Authorization: `Bearer ${token}`,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": contentType } : {}),
    },
    body: body ? (Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
  });
  const data = await response.json().catch(() => null);
  assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(data)}`);
  return { data, response };
}

const profile = (overrides = {}) => ({
  displayNameZh: "測試成員", displayNameEn: "Test Member", entryYear: "2025",
  graduationYear: "", degree: "", interests: ["高效能運算"], bio: "初次填寫",
  affiliation: "", link: "", background: [
    { kind: "education", organization: "測試高中", detail: "電子科", period: "" },
    { kind: "education", organization: "測試大學", detail: "", period: "" },
  ], publishConsent: true, avatarConsent: false,
  selfAttested: true, ...overrides,
});

try {
  await start();
  const invite = (await api("/admin/invites", {
    method: "POST", expected: 201,
    body: { entries: [{ name: "測試成員", email: "member@example.test", role: "master1" }] },
  })).data.invites[0].invite;
  const activation = await api("/activate", { method: "POST", expected: 201, body: { invite, password: "test-password-2026" } });
  const cookie = activation.response.headers.get("set-cookie").split(";")[0];
  await api("/me", { method: "PUT", cookie, body: profile() });
  let publicList = (await api("/public")).data.members;
  assert.equal(publicList.length, 1, "Consent should publish without admin approval");
  assert.equal(publicList[0].bio, "初次填寫");
  assert.equal(publicList[0].background[0].organization, "測試高中");
  assert.equal(publicList[0].background[1].organization, "測試大學");
  assert.equal(publicList[0].avatarUrl, null);
  assert.ok(!("email" in publicList[0]) && !("publishConsent" in publicList[0]));

  assert.equal((await api("/me", { cookie })).data.badgeLimit, 2);
  await api("/me", { method: "PUT", cookie, body: profile({ displayNameZh: "網站管理者", interests: ["AIoT／邊緣運算"] }) });
  assert.deepEqual((await api("/public")).data.members[0].rgbBadges, [
    { kind: "custom", value: "這個網站是我用AI做的" },
    { kind: "interest", value: "AIoT／邊緣運算" },
  ], "Existing creator profile keeps its two RGB labels until edited");
  await api("/me", { method: "PUT", cookie, body: profile() });
  const twoBadges = [{ kind: "custom", value: "GPU 運算" }, { kind: "interest", value: "高效能運算" }];
  await api("/me", { method: "PUT", cookie, body: profile({ rgbBadges: twoBadges }) });
  assert.deepEqual((await api("/public")).data.members[0].rgbBadges, twoBadges);
  await api("/me", { method: "PUT", cookie, expected: 400, body: profile({ rgbBadges: [...twoBadges, { kind: "custom", value: "第三個" }] }) });
  await api("/me", { method: "PUT", cookie, expected: 400, body: profile({ rgbBadges: [{ kind: "interest", value: "未選的方向" }] }) });
  await api("/me", { method: "PUT", cookie, body: profile({ rgbBadges: [] }) });
  assert.deepEqual((await api("/public")).data.members[0].rgbBadges, [], "Owner can turn RGB effects off");

  await api("/me", { method: "PUT", cookie, expected: 400, body: profile({ background: [{ kind: "education", organization: "", detail: "", period: "" }] }) });
  await api("/me", { method: "PUT", cookie, expected: 400, body: profile({ background: Array(9).fill({ kind: "education", organization: "測試", detail: "", period: "" }) }) });
  await api("/me", { method: "PUT", cookie, expected: 400, body: profile({ background: [{ kind: "other", organization: "測試", detail: "", period: "" }] }) });
  await api("/me", { method: "PUT", cookie, body: profile({ background: undefined }) });
  assert.deepEqual((await api("/public")).data.members[0].background, [], "Older profiles without background remain valid");

  await api("/me", { method: "PUT", cookie, body: profile({ bio: "本人即時更新", avatarConsent: true }) });
  publicList = (await api("/public")).data.members;
  assert.equal(publicList[0].bio, "本人即時更新");
  const picture = await sharp({ create: { width: 420, height: 420, channels: 3, background: "#123456" } }).png().toBuffer();
  await api("/me/avatar", { method: "POST", cookie, body: picture, contentType: "image/png" });
  publicList = (await api("/public")).data.members;
  assert.match(publicList[0].avatarUrl, /^\/api\/members\/avatar\/1\?v=\d+$/);
  const avatar = await fetch(`${base}${publicList[0].avatarUrl.replace("/api/members", "")}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(avatar.status, 200);
  assert.equal(avatar.headers.get("cache-control"), "private, no-store");
  const image = await sharp(Buffer.from(await avatar.arrayBuffer())).metadata();
  assert.equal(image.format, "webp");
  assert.equal(image.width, 640);
  assert.equal(image.height, 640);

  await api("/me", { method: "PUT", cookie, body: profile({ publishConsent: false, avatarConsent: true }) });
  assert.equal((await api("/public")).data.members.length, 0, "Consent withdrawal should immediately unpublish");
  await api("/me", { method: "PUT", cookie, body: profile({ avatarConsent: false }) });
  assert.equal((await api("/public")).data.members[0].avatarUrl, null, "Avatar needs separate consent");
  await api("/me", { method: "PUT", cookie, body: profile({ avatarConsent: true }) });
  assert.ok((await api("/public")).data.members[0].avatarUrl);

  await api("/admin/profiles/1/hide", { method: "POST" });
  assert.equal((await api("/public")).data.members.length, 0);
  await api("/me", { method: "PUT", cookie, body: profile({ bio: "撤下期間更新", avatarConsent: true }) });
  assert.equal((await api("/public")).data.members.length, 0, "Admin hide should survive a member edit");
  await api("/admin/profiles/1/restore", { method: "POST" });
  assert.equal((await api("/public")).data.members[0].bio, "撤下期間更新");

  await stop();
  const db = await open({ filename: path.join(dataDir, "members.sqlite"), driver: sqlite3.Database });
  await db.run("UPDATE profiles SET status='pending',published_json=NULL,published_avatar=NULL WHERE account_id=1");
  await db.close();
  await start();
  assert.equal((await api("/public")).data.members[0].bio, "撤下期間更新", "Legacy pending consent should migrate on startup");

  const alumniInvite = (await api("/admin/invites", {
    method: "POST", expected: 201,
    body: { entries: [{ name: "畢業成員", email: "alumni@example.test", role: "alumni" }] },
  })).data.invites[0].invite;
  const alumniActivation = await api("/activate", { method: "POST", expected: 201, body: { invite: alumniInvite, password: "alumni-password-2026" } });
  const alumniCookie = alumniActivation.response.headers.get("set-cookie").split(";")[0];
  const alumniProfile = { entryYear: "2023", graduationYear: String(new Date().getFullYear()), graduationTerm: "下", degree: "碩士" };
  await api("/me", { method: "PUT", cookie: alumniCookie, expected: 400, body: profile({ ...alumniProfile, graduationYear: "待確認" }) });
  await api("/me", { method: "PUT", cookie: alumniCookie, expected: 400, body: profile({ ...alumniProfile, graduationTerm: "春" }) });
  await api("/me", { method: "PUT", cookie: alumniCookie, expected: 400, body: profile({ ...alumniProfile, graduationTerm: "" }) });
  await api("/me", { method: "PUT", cookie: alumniCookie, body: profile(alumniProfile) });
  assert.equal((await api("/me", { cookie: alumniCookie })).data.badgeLimit, 1);
  await api("/me", { method: "PUT", cookie: alumniCookie, expected: 400, body: profile({ ...alumniProfile, rgbBadges: twoBadges }) });
  await api("/me", { method: "PUT", cookie: alumniCookie, body: profile({ ...alumniProfile, rgbBadges: [{ kind: "interest", value: "高效能運算" }] }) });
  const publishedAlumni = (await api("/public")).data.members.find(member => member.role === "alumni");
  assert.equal(publishedAlumni.graduationYear, alumniProfile.graduationYear);
  assert.equal(publishedAlumni.graduationTerm, "下");
  assert.equal(publishedAlumni.entryYear,"","Public alumni profiles hide admission years");
  assert.deepEqual(publishedAlumni.rgbBadges, [{ kind: "interest", value: "高效能運算" }]);
  // Simulate the first upgrade of an existing service with published members.
  await stop();
  const directoryDb = await open({ filename: path.join(dataDir, "members.sqlite"), driver: sqlite3.Database });
  await directoryDb.run("DELETE FROM directory_migrations");
  await directoryDb.close();
  await start();
  const migrated = (await api("/directory")).data.members;
  assert.equal(migrated.length, 2, "Published member names migrate without creating new accounts");
  assert.ok(migrated.every(item => item.studyStart === "" && item.studyEnd === ""), "Unknown study months must not be invented");
  const directoryEntry = { name: "新名單成員", role: "master1", graduationYear: "", studyStart: "2025-09", studyEnd: "" };
  const createdId = (await api("/admin/directory", { method: "POST", expected: 201, body: directoryEntry })).data.id;
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...directoryEntry, name: " " } });
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...directoryEntry, role: "other" } });
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...directoryEntry, studyEnd: "2024-09" } });
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...directoryEntry, studyStart: "2025-13" } });
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...directoryEntry, studyStart: "", studyEnd: "2026-06" } });
  const updatedEntry = { ...directoryEntry, name: "修改後姓名", role: "alumni", graduationYear: "2026", studyEnd: "2026-06" };
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...directoryEntry, cohortGroup: -1 } });
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...directoryEntry, cohortGroup: 100 } });
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...directoryEntry, cohortGroup: "1" } });
  await api(`/admin/directory/${createdId}`, { method: "PUT", body: updatedEntry });
  assert.deepEqual((await api("/directory")).data.members.find(item => item.id === createdId), { id: createdId, ...updatedEntry, studyStart: "", cohortGroup: 0, displayOrder: 0, yearEstimated: false });
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...updatedEntry, displayOrder: -1 } });
  await api("/admin/directory", { method: "POST", expected: 400, body: { ...updatedEntry, yearEstimated: "true" } });
  await api(`/admin/directory/${createdId}`, { method: "PUT", body: { ...updatedEntry, cohortGroup: 3, displayOrder: 20, yearEstimated: true } });
  assert.equal((await api("/directory")).data.members.find(item => item.id === createdId).cohortGroup, 3);
  const earlierId = (await api("/admin/directory", {method:"POST",expected:201,body:{...updatedEntry,name:"較早顯示成員",graduationYear:"2003",studyStart:"2001-09",studyEnd:"2003-06",displayOrder:10}})).data.id;
  const orderedIds=(await api("/directory")).data.members.filter(m=>m.role==="alumni").map(m=>m.id);
  assert.ok(orderedIds.indexOf(earlierId)<orderedIds.indexOf(createdId), "Explicit order takes priority over graduation year");
  await api(`/admin/directory/${earlierId}`, {method:"DELETE"});
  assert.deepEqual(Object.keys((await api("/directory")).data.members[0]).sort(), ["id","name","role","graduationYear","studyStart","studyEnd","cohortGroup","displayOrder","yearEstimated"].sort(), "Public directory only exposes the minimal fields");
  await stop(); await start();
  assert.equal((await api("/directory")).data.members.find(item => item.id === createdId).cohortGroup, 3, "Source groups persist across restart");
  assert.equal((await api("/directory")).data.members.find(item => item.id === createdId).displayOrder, 20);
  assert.equal((await api("/directory")).data.members.find(item => item.id === createdId).yearEstimated, true);
  assert.equal((await api("/directory")).data.members.length, 3, "Restart must preserve edits without duplicating migration");
  const phdId=(await api("/admin/directory",{method:"POST",expected:201,body:{...directoryEntry,name:"博士在學測試",role:"phd",graduationYear:"2026",yearEstimated:true}})).data.id;
  const phdAlumniId=(await api("/admin/directory",{method:"POST",expected:201,body:{...directoryEntry,name:"博士畢業測試",role:"phdAlumni",graduationYear:"2026",displayOrder:1,yearEstimated:true}})).data.id;
  await stop();await start();
  const doctoral=(await api("/directory")).data.members;
  assert.equal(doctoral.find(m=>m.id===phdAlumniId).studyStart,"","Public alumni records hide admission dates");
  assert.equal((await api("/admin/directory")).data.members.find(m=>m.id===phdAlumniId).studyStart,"2025-09","Admin retains alumni admission dates");
  assert.equal(doctoral.find(m=>m.id===phdId).studyStart,"2025-09","Current students still display admission dates");
  assert.equal(doctoral.find(m=>m.id===phdId).graduationYear,"");
  assert.equal(doctoral.find(m=>m.id===phdId).yearEstimated,false);
  assert.equal(doctoral.find(m=>m.id===phdAlumniId).graduationYear,"2026");
  assert.equal(doctoral.find(m=>m.id===phdAlumniId).yearEstimated,true);
  await api(`/admin/directory/${phdAlumniId}`,{method:"PUT",body:{...directoryEntry,name:"博士畢業測試",role:"phdAlumni",graduationYear:"2026",studyStart:"",studyEnd:"2026-06"}});
  assert.equal((await api("/directory")).data.members.find(m=>m.id===phdAlumniId).studyEnd,"2026-06","Alumni can record a verified end date with an unknown start date");
  await api(`/admin/directory/${phdAlumniId}`,{method:"PUT",expected:400,body:{...directoryEntry,name:"博士畢業測試",role:"phdAlumni",graduationYear:"2025",studyStart:"",studyEnd:"2026-06"}});
  await api(`/admin/directory/${phdAlumniId}`,{method:"PUT",body:{...directoryEntry,name:"博士畢業測試",role:"phdAlumni",graduationYear:""}});
  assert.equal((await api("/directory")).data.members.find(m=>m.id===phdAlumniId).graduationYear,"");
  for (const item of (await api("/directory")).data.members) await api(`/admin/directory/${item.id}`, { method: "DELETE" });
  await api(`/admin/directory/${createdId}`, { method: "DELETE", expected: 404 });
  await stop(); await start();
  assert.equal((await api("/directory")).data.members.length, 0, "Deleted names must not reappear after restart");
  assert.equal((await api("/public")).data.members.length, 2, "Old account profiles remain intact");
  assert.equal((await fetch(`${base}/admin/directory`)).status, 401, "Unauthenticated directory access must fail");
  assert((await api('/publications')).data.publications.length>0);
  assert.equal((await fetch(`${base}/admin/publications/status`)).status,401);
  await stop();
  const publicationDb=await open({filename:path.join(dataDir,'members.sqlite'),driver:sqlite3.Database});
  const cached=await publicationDb.get('SELECT snapshot_json FROM publication_cache WHERE id=1');
  const cachedSnapshot=JSON.parse(cached.snapshot_json);cachedSnapshot.publications[0].title='Saved publication survives service restart';
  await publicationDb.run('UPDATE publication_cache SET snapshot_json=? WHERE id=1',JSON.stringify(cachedSnapshot));await publicationDb.close();
  await start();assert.equal((await api('/publications')).data.publications[0].title,'Saved publication survives service restart','Persistent bibliography must win over the image seed on restart');
  console.log("member publishing and directory: migration, CRUD, date validation, persistence, minimal public data and authentication passed");
} finally {
  await stop();
  const target = path.resolve(dataDir);
  if (path.dirname(target) !== tempRoot || !path.basename(target).startsWith("hpclab-members-test-")) {
    throw new Error("Unexpected test directory; refusing cleanup");
  }
  await rm(target, { recursive: true, force: true });
}
