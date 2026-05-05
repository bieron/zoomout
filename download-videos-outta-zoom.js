#!/usr/bin/env node
/**
 * Download Zoom cloud recordings given share URLs and passwords.
 *
 * Usage:
 *   node zoom-dl.js recordings.csv [--out DIR] [--headed]
 *
 * recordings.csv format (with header):
 *   date,title,confluenceUrl,zoomUrl,passwd
 *   "Apr 2, 2026",Topic Name,https://...,https://subdomain.zoom.us/rec/share/XXXXX,password123
 *
 * Also supports legacy two-column format (no header):
 *   https://subdomain.zoom.us/rec/share/XXXXX,password123
 */

const { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } = require("fs");
const { join } = require("path");
const { homedir } = require("os");
const { parseArgs } = require("util");

const playwrightPaths = [
  "playwright",
  join(__dirname, "node_modules/playwright"),
  join(__dirname, "sdet/src/node_modules/playwright"),
];
let firefox;
for (const p of playwrightPaths) {
  try { ({ firefox } = require(p)); break; } catch {}
}
if (!firefox) throw new Error("Could not find playwright. Install it or run from sdet/src/.");

function findFirefoxExecutable() {
  const cacheDir = join(homedir(), ".cache", "ms-playwright");
  try {
    for (const entry of readdirSync(cacheDir).sort().reverse()) {
      if (entry.startsWith("firefox-")) {
        const candidate = join(cacheDir, entry, "firefox", "firefox");
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch {}
  return undefined;
}

function sanitizeDirname(name) {
  return name.replace(/[<>:"/\\|?*]/g, "_").trim().slice(0, 200);
}

function parseCSVLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; }
      else if (ch === '"') { inQuotes = false; }
      else { current += ch; }
    } else {
      if (ch === '"') { inQuotes = true; }
      else if (ch === ',') { fields.push(current); current = ""; }
      else { current += ch; }
    }
  }
  fields.push(current);
  return fields;
}

function parseCSV(filepath) {
  const text = readFileSync(filepath, "utf8");
  const lines = text.split("\n").filter(l => l.trim() && !l.trim().startsWith("#"));
  if (lines.length === 0) return [];

  const header = parseCSVLine(lines[0]);
  const idx = Object.fromEntries(header.map((h, i) => [h.trim(), i]));

  const hasHeader = "zoomUrl" in idx;
  if (!hasHeader) {
    // Legacy two-column format: url,password
    const recordings = [];
    for (const line of lines) {
      const commaIdx = line.trim().lastIndexOf(",");
      if (commaIdx === -1) { console.error(`Skipping malformed line: ${line.trim()}`); continue; }
      recordings.push({
        url: line.trim().slice(0, commaIdx).trim(),
        password: line.trim().slice(commaIdx + 1).trim(),
      });
    }
    return recordings;
  }

  const recordings = [];
  for (let i = 1; i < lines.length; i++) {
    const fields = parseCSVLine(lines[i]);
    const zoomUrl = (fields[idx.zoomUrl] || "").trim();
    const passwd = (fields[idx.passwd] || "").trim();
    if (!zoomUrl || !passwd) continue;
    recordings.push({
      url: zoomUrl,
      password: passwd,
      date: (fields[idx.date] || "").trim(),
      title: (fields[idx.title] || "").trim(),
      confluenceUrl: (fields[idx.confluenceUrl] || "").trim(),
    });
  }
  return recordings;
}

async function downloadFile(url, filepath, cookies) {
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const resp = await fetch(url, {
    headers: { Cookie: cookieHeader, Referer: new URL(url).origin + "/" },
    redirect: "follow",
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} downloading ${filepath}`);
  const total = parseInt(resp.headers.get("content-length") || "0", 10);
  const fileStream = createWriteStream(filepath);
  const reader = resp.body.getReader();
  let downloaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fileStream.write(Buffer.from(value));
    downloaded += value.length;
    if (total) {
      const pct = Math.floor((downloaded * 100) / total);
      const mb = (downloaded / 1024 / 1024).toFixed(1);
      const totalMb = (total / 1024 / 1024).toFixed(1);
      process.stdout.write(`\r    ${mb}/${totalMb} MB (${pct}%)`);
    }
  }

  fileStream.end();
  await new Promise((resolve, reject) => {
    fileStream.on("finish", resolve);
    fileStream.on("error", reject);
  });
  console.log();
}

async function downloadRecording(shareUrl, password, outDir, context, meta) {
  const origin = new URL(shareUrl).origin;
  const hostname = new URL(shareUrl).hostname;

  console.log(`\n${"=".repeat(60)}`);
  console.log(`Downloading: ${shareUrl}`);
  console.log("=".repeat(60));

  const page = await context.newPage();

  try {
    console.log("[1/6] Loading share page...");
    await page.goto(shareUrl, { waitUntil: "networkidle", timeout: 30000 });
    await page.waitForTimeout(2000);

    let needsPassword = false;
    const pwdInput = await page.$('input[type="password"], #passcode, input[name="passwd"]');
    if (pwdInput && (await pwdInput.isVisible())) {
      needsPassword = true;
    } else if (page.url().includes("need-password")) {
      needsPassword = true;
    }

    if (needsPassword) {
      console.log("[2/6] Entering password...");
      const input =
        (await page.$('input[type="password"]')) ||
        (await page.$("#passcode")) ||
        (await page.$('input[name="passwd"]')) ||
        (await page.waitForSelector('input[type="password"], #passcode, input[name="passwd"]', { timeout: 10000 }));

      await input.fill(password);
      await page.waitForTimeout(500);

      const submit =
        (await page.$('button[type="submit"]')) ||
        (await page.$("#passcode_btn")) ||
        (await page.$("button.submit")) ||
        (await page.$('input[type="submit"]'));

      if (submit) {
        await submit.click();
      } else {
        await input.press("Enter");
      }

      await page.waitForLoadState("networkidle", { timeout: 30000 });
      await page.waitForTimeout(3000);

      const stillOnPassword =
        page.url().includes("need-password") || (await page.$('input[type="password"]'));
      if (stillOnPassword) throw new Error("Password was rejected by Zoom");

      console.log("  Password accepted.");
    } else {
      console.log("  No password required.");
    }

    console.log("[3/6] Waiting for recording player to load...");
    await page.waitForTimeout(3000);

    let data = await page.evaluate(() => window.__data__ || {});
    let meetingId = data.meetingId || "";
    let fileId = data.fileId || "";

    if (!meetingId && !fileId) {
      await page.waitForTimeout(5000);
      data = await page.evaluate(() => window.__data__ || {});
      meetingId = data.meetingId || "";
      fileId = data.fileId || "";
    }

    if (!meetingId && !fileId) {
      throw new Error(`Could not find meetingId or fileId. Page URL: ${page.url()}`);
    }

    if (meetingId && !fileId) {
      console.log("[4/6] Getting share info...");
      const shareInfo = await page.evaluate(async (url) => {
        const r = await fetch(url, { credentials: "include", headers: { Accept: "application/json" } });
        return r.json();
      }, `${origin}/nws/recording/1.0/play/share-info/${meetingId}?originDomain=${hostname}&accessLevel=meeting`);

      if (!shareInfo.status) throw new Error(`share-info failed: ${JSON.stringify(shareInfo)}`);

      const redirectUrl = shareInfo.result?.redirectUrl;
      if (redirectUrl) {
        const playUrl = `${origin}${redirectUrl}?accessLevel=meeting&canPlayFromShare=true&from=share_recording_detail&continueMode=true&componentName=rec-play`;
        await page.goto(playUrl, { waitUntil: "networkidle", timeout: 30000 });
        await page.waitForTimeout(3000);
        data = await page.evaluate(() => window.__data__ || {});
        fileId = data.fileId || "";
      }
    } else {
      console.log("[4/6] Already have fileId, skipping share-info.");
    }

    if (!fileId) throw new Error("Could not determine fileId");

    console.log("[5/6] Getting recording info...");
    const infoUrl = `${origin}/nws/recording/1.0/play/info/${fileId}?canPlayFromShare=true&from=share_recording_detail&continueMode=true&componentName=rec-play&originRequestUrl=${encodeURIComponent(shareUrl)}&originDomain=${hostname}`;
    const info = await page.evaluate(async (url) => {
      const r = await fetch(url, { credentials: "include", headers: { Accept: "application/json" } });
      return r.json();
    }, infoUrl);

    if (!info.status) throw new Error(`play/info failed: ${JSON.stringify(info)}`);

    const meet = info.result.meet || {};
    const topic = meet.topic || "Unknown";
    const meetingDate = meet.meetingStartTimeStr || "";
    const encryptMeetingId = meet.encryptMeetingId;
    const fileStartTime = info.result.fileStartTime;

    console.log(`  Topic: ${topic}`);
    console.log(`  Date: ${meetingDate}`);
    console.log(`  Files: ${info.result.numOfClipFile || "?"}`);

    if (!encryptMeetingId) throw new Error("Could not find encryptMeetingId");

    console.log("[6/6] Getting download URLs...");
    const dlData = await page.evaluate(
      async ({ csrfUrl, downloadUrl }) => {
        const csrfResp = await fetch(csrfUrl, { method: "POST", credentials: "include" });
        const csrfText = await csrfResp.text();
        const match = csrfText.match(/ZOOM-CSRFTOKEN:(.*)/);
        const token = match ? match[1] : "";
        const dlResp = await fetch(downloadUrl, {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Requested-With": "XMLHttpRequest, OWASP CSRFGuard Project",
            "ZOOM-CSRFTOKEN": token,
          },
        });
        return dlResp.json();
      },
      {
        csrfUrl: `${origin}/csrf_js?t_x_zm_rid=2`,
        downloadUrl: `${origin}/nws/recording/1.0/download-meeting/${encryptMeetingId}?startTime=${fileStartTime}&originDomain=${hostname}`,
      }
    );

    if (!dlData.status) throw new Error(`download-meeting failed: ${JSON.stringify(dlData)}`);

    const fileUrls = dlData.result.batchDownloadFileList;
    console.log(`  Got ${fileUrls.length} download URLs`);

    const cookies = await context.cookies(origin);
    const dirName = meta?.date && meta?.title
      ? sanitizeDirname(`${meta.date} - ${meta.title}`)
      : sanitizeDirname(`${topic} - ${meetingDate}`);
    const recDir = join(outDir, dirName);
    mkdirSync(recDir, { recursive: true });

    if (meta) {
      const metaPath = join(recDir, "meta.txt");
      const metaLines = [];
      if (meta.date) metaLines.push(`Date: ${meta.date}`);
      if (meta.title) metaLines.push(`Title: ${meta.title}`);
      if (meta.confluenceUrl) metaLines.push(`Confluence: ${meta.confluenceUrl}`);
      metaLines.push(`Zoom: ${shareUrl}`);
      metaLines.push(`Topic (from Zoom): ${topic}`);
      metaLines.push(`Meeting Date (from Zoom): ${meetingDate}`);
      writeFileSync(metaPath, metaLines.join("\n") + "\n");
    }

    for (let i = 0; i < fileUrls.length; i++) {
      const fileUrl = fileUrls[i];
      const match = fileUrl.match(/\/([^/?]+)\?/);
      const filename = match ? match[1] : `recording_${i}`;
      if (filename.endsWith(".m4a")) {
        console.log(`  [${i + 1}/${fileUrls.length}] Skipping (m4a): ${filename}`);
        continue;
      }
      const filepath = join(recDir, filename);

      if (existsSync(filepath)) {
        console.log(`  [${i + 1}/${fileUrls.length}] Skipping (exists): ${filename}`);
        continue;
      }

      console.log(`  [${i + 1}/${fileUrls.length}] Downloading: ${filename}...`);
      await downloadFile(fileUrl, filepath, cookies);
      console.log(`    Saved: ${filepath}`);
    }

    console.log(`\nAll files saved to: ${recDir}`);
  } finally {
    await page.close();
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", default: "." },
      headed: { type: "boolean", default: false },
    },
  });

  if (positionals.length < 1) {
    console.error("Usage: node zoom-dl.js recordings.csv [--out DIR] [--headed]");
    process.exit(1);
  }

  const outDir = values.out;
  mkdirSync(outDir, { recursive: true });

  const recordings = parseCSV(positionals[0]);
  console.log(`Found ${recordings.length} recording(s) to download`);

  const executablePath = findFirefoxExecutable();
  if (executablePath) console.log(`Using Firefox: ${executablePath}`);

  const browser = await firefox.launch({
    headless: !values.headed,
    ...(executablePath && { executablePath }),
  });
  const context = await browser.newContext();

  const failed = [];
  try {
    for (const { url, password, ...meta } of recordings) {
      try {
        await downloadRecording(url, password, outDir, context, meta);
      } catch (e) {
        console.error(`\nERROR downloading ${url}: ${e.message}`);
        failed.push({ url, error: e.message });
      }
    }
  } finally {
    await context.close();
    await browser.close();
  }

  if (failed.length) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`Failed downloads (${failed.length}):`);
    for (const { url, error } of failed) console.log(`  ${url}: ${error}`);
    process.exit(1);
  }

  console.log(`\nDone! All ${recordings.length} recording(s) downloaded successfully.`);
}

main();
