// Console walk-through (plan 92). Runs INSIDE the navigator container:
//   docker cp testing/console/panel-walk.mjs navigator:/tmp/ && docker exec -e PW="$CONSOLE_PASSWORD" navigator node /tmp/panel-walk.mjs
// Screenshots every console page (desktop light+dark, phone light) to /tmp/panel and logs
// page errors, HTTP >= 400 responses and horizontal overflow. Its own browser is closed at the end.
import { createRequire } from "node:module"; const puppeteer = createRequire("/app/")("puppeteer-core");
const PW = process.env.PW, OUT = "/tmp/panel";
const pages = [["status","/console"],["manage","/console/manage"],["tools","/console/tools"],["keys","/console/keys"],["hints","/console/hints"],["hint-new","/console/hints/new"]];
const sizes = [["desk",1300,900],["phone",390,844]];
const browser = await puppeteer.launch({ executablePath: "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
try {
  for (const theme of ["light","dark"]) for (const [sz,w,h] of sizes) {
    if (theme === "dark" && sz === "phone") continue;
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
    await page.setExtraHTTPHeaders({ "x-console-password": PW });
    page.on("pageerror", (e) => console.log(`[${sz}/${theme}] pageerror ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") console.log(`[${sz}/${theme}] console.${m.type()} ${m.text().slice(0,300)}`); });
    page.on("response", (r) => { if (r.status() >= 400) console.log(`[${sz}/${theme}] HTTP ${r.status()} ${r.url()}`); });
    await page.goto("http://localhost:1994/console", { waitUntil: "networkidle2" });
    await page.evaluate((t) => localStorage.setItem("navigator-theme", t), theme);
    for (const [name, path] of pages) {
      await page.goto("http://localhost:1994" + path, { waitUntil: "networkidle2" }).catch((e) => console.log("goto", path, e.message));
      await new Promise((r) => setTimeout(r, 1500));
      const info = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, h: document.documentElement.scrollHeight, title: document.title }));
      if (info.sw > info.cw + 1) console.log(`[${sz}/${theme}] ${name}: horizontal overflow ${info.sw} > ${info.cw}`);
      console.log(`[${sz}/${theme}] ${name}: height ${info.h} title ${info.title}`);
      await page.screenshot({ path: `${OUT}/${name}-${sz}-${theme}.jpg`, type: "jpeg", quality: 70, fullPage: true });
    }
    await page.close();
  }
} finally { await browser.close(); }
