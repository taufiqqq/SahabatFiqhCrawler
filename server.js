import express from "express";
import dotenv from "dotenv";
import fetch from "node-fetch";
import fetchCookie from "fetch-cookie";
import { CookieJar } from "tough-cookie";
import puppeteer from "puppeteer-core";
import chromium from "@sparticuz/chromium";

dotenv.config();

const app = express();
app.use(express.json());

const URL = "https://www.bnm.gov.my/banking-islamic-banking";
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === "production";

/* ================= API ================= */

app.post("/scrape/bnm", async (req, res) => {
  let browser;

  try {
    console.log("ENV:", process.env.NODE_ENV);

    /* ===== Launch Browser ===== */

    if (IS_PROD) {
      console.log("PROD: Serverless Chromium");

      browser = await puppeteer.launch({
        args: chromium.args,
        defaultViewport: chromium.defaultViewport,
        executablePath: await chromium.executablePath(),
        headless: chromium.headless,
      });
    } else {
      console.log("DEV: Local Chrome");

      const puppeteerLocal = await import("puppeteer");

      browser = await puppeteerLocal.default.launch({
        headless: false,
        defaultViewport: null,
      });
    }

    const page = await browser.newPage();

    console.log("Navigating...");
    await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });

    console.log("Interacting...");
    await page.waitForSelector('select[name="filta_length"]', { timeout: 60000 });
    await page.select('select[name="filta_length"]', "100");
    await sleep(1500);

    console.log("Scraping...");
    let results = [];
    let pageNum = 1;

    while (true) {
      console.log("Page", pageNum);

      const pageData = await page.$$eval('a[href^="/documents/"]', els =>
        els.map(el => ({
          title: el.innerText.trim(),
          url: "https://www.bnm.gov.my" + el.getAttribute("href"),
        }))
      );

      results.push(...pageData);

      const nextBtn = await page.$(
        `a.paginate_button[data-dt-idx="${pageNum + 1}"]`
      );

      if (!nextBtn) break;

      await nextBtn.click();
      await sleep(1500);
      pageNum++;
    }

    res.json({ success: true, count: results.length, data: results });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    if (browser) await browser.close();
  }
});

const jar = new CookieJar();
const cookieFetch = fetchCookie(fetch, jar);

app.get("/fetch", async (req, res) => {
  const { url: pdfUrl } = req.query;
  if (!pdfUrl || typeof pdfUrl !== "string") {
    return res.status(400).json({ success: false, error: "URL is required" });
  }

  let browser;
  let page;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    // Launch browser
    if (IS_PROD) {
      browser = await puppeteer.launch({
        args: chromium.args,
        defaultViewport: chromium.defaultViewport,
        executablePath: await chromium.executablePath(),
        headless: chromium.headless,
      });
    } else {
      const puppeteerLocal = await import("puppeteer");
      browser = await puppeteerLocal.default.launch({
        headless: false,
        defaultViewport: null,
      });
    }

    page = await browser.newPage();

    const USER_AGENT =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

    await page.setUserAgent(USER_AGENT);
    await page.setExtraHTTPHeaders({
      "Accept": "application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
    });

    const ORIGIN = "https://www.bnm.gov.my/";
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 60000 });
    await sleep(120);

    // Warm the PDF URL once (dom only) to let the origin/CDN set cookies/redirect state
    try {
      await page.goto(pdfUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await sleep(120);
    } catch (e) {
      // non-fatal; continue
    }

    // Collect cookies that apply to the PDF URL
    const cookies = await page.cookies(pdfUrl);
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");

    const baseHeaders = {
      "User-Agent": USER_AGENT,
      "Accept": "application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
      "Referer": ORIGIN,
      "Range": "bytes=0-",
      "Accept-Language": "en-US,en;q=0.9",
      "Accept-Encoding": "identity",
      "Connection": "keep-alive",
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    };

    // Manual redirect-following with retries
    async function followWithHeaders(url, headers, maxHops = 5) {
      let currentUrl = url;
      let resp = await fetch(currentUrl, { method: "GET", headers, redirect: "manual" });
      let hops = 0;

      while ([301, 302, 303, 307, 308].includes(resp.status) && hops < maxHops) {
        const loc = resp.headers.get("location");
        if (!loc) break;
        currentUrl = new URL(loc, currentUrl).toString();
        resp = await fetch(currentUrl, { method: "GET", headers, redirect: "manual" });
        hops++;
      }
      return resp;
    }

    // Try streaming approach with a couple of retries for transient errors
    let finalResp;
    let attempts = 0;
    const maxAttempts = 3;
    let lastErr;

    while (attempts < maxAttempts) {
      try {
        finalResp = await followWithHeaders(pdfUrl, baseHeaders, 5);
        if (finalResp.ok || finalResp.status === 206) break;

        if ([429, 500, 502, 503, 504].includes(finalResp.status)) {
          throw new Error(`Transient HTTP ${finalResp.status}`);
        } else {
          throw new Error(`HTTP ${finalResp.status}`);
        }
      } catch (e) {
        lastErr = e;
        await sleep(Math.min(1500 * Math.pow(2, attempts) + Math.random() * 250, 7000));
      }
      attempts++;
    }

    if (finalResp && (finalResp.ok || finalResp.status === 206)) {
      // Stream to client
      const contentType = finalResp.headers.get("content-type") || "application/pdf";
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "no-store");
      const len = finalResp.headers.get("content-length");
      if (len) res.setHeader("Content-Length", len);

      // ReadableStream → Node stream
      const reader = finalResp.body.getReader();
      res.on("close", () => {
        try { reader.cancel(); } catch {}
      });

      async function pump() {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.write(Buffer.from(value))) {
              await new Promise((r) => res.once("drain", r));
            }
          }
          res.end();
        } catch (e) {
          console.error("Streaming error:", e);
          try { res.destroy(e); } catch {}
        }
      }
      await pump();

      // If nothing was written (very rare), fallback to puppeteer buffer
      if (!res.writableEnded) {
        throw new Error("Stream did not complete");
      }
      return;
    }

    // Fallback: Puppeteer does full navigation and buffers
    const navResp = await page.goto(pdfUrl, { waitUntil: "networkidle2", timeout: 60000 });
    if (!navResp || !navResp.ok()) {
      throw new Error(`Puppeteer goto failed: ${navResp ? navResp.status() : "no response"}`);
    }
    const buf = await navResp.buffer();
    if (!buf || buf.length === 0) {
      throw new Error("Empty PDF body (puppeteer fallback)");
    }
    res.setHeader("Content-Type", navResp.headers()["content-type"] || "application/pdf");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", buf.length);
    res.end(buf);

  } catch (err) {
    console.error("Cookie-assisted PDF Fetch Error:", err);
    res.status(500).json({
      success: false,
      error: err.message || "PDF fetch failed",
    });
  } finally {
    try { if (page) await page.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
  }
});

//working but got a bit of bug
// app.get("/fetch", async (req, res) => {
//   const { url: pdfUrl } = req.query;
//   if (!pdfUrl || typeof pdfUrl !== "string") {
//     return res.status(400).json({ success: false, error: "URL is required" });
//   }

//   let browser;
//   let page;

//   // small helper
//   const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

//   try {
//     console.log("ENV:", process.env.NODE_ENV);

//     // --- Launch Browser (reuse your existing logic) ---
//     if (IS_PROD) {
//       console.log("PROD: Serverless Chromium");
//       browser = await puppeteer.launch({
//         args: chromium.args,
//         defaultViewport: chromium.defaultViewport,
//         executablePath: await chromium.executablePath(),
//         headless: chromium.headless,
//       });
//     } else {
//       console.log("DEV: Local Chrome");
//       const puppeteerLocal = await import("puppeteer");
//       browser = await puppeteerLocal.default.launch({
//         headless: false, // keep your dev setting
//         defaultViewport: null,
//       });
//     }

//     page = await browser.newPage();

//     const USER_AGENT =
//       "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
//       "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

//     await page.setUserAgent(USER_AGENT);
//     await page.setExtraHTTPHeaders({
//       "Accept": "application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
//     });

//     // 1) Prime the origin so cookies/session are set
//     const ORIGIN = "https://www.bnm.gov.my/";
//     console.log("Priming origin:", ORIGIN);
//     await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 60000 });
//     // tiny tick for any async cookie scripts
//     await sleep(100);

//     // 2) Extract cookies that apply to the PDF URL
//     const cookies = await page.cookies(pdfUrl); // important: pass pdfUrl, not origin
//     const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join("; ");
//     console.log("Cookies collected for PDF:", cookies.map(c => c.name).join(", "));

//     // 3) Fetch the PDF on the server with the real browser cookies
//     //    This avoids CORS and attachment-download issues.
//     const headers = {
//       "User-Agent": USER_AGENT,
//       "Accept": "application/pdf,application/octet-stream;q=0.9,*/*;q=0.8",
//       "Referer": ORIGIN,
//       "Range": "bytes=0-",               // 🔑 many BNM endpoints need this
//       "Accept-Language": "en-US,en;q=0.9",
//     };
//     if (cookieHeader) headers["Cookie"] = cookieHeader;

//     console.log("Fetching PDF via server with cookies:", pdfUrl);
//     let response = await fetch(pdfUrl, {
//       method: "GET",
//       headers,
//       redirect: "follow", // follow redirects and keep headers
//     });

//     // If the server played with redirects and stripped headers, refetch once.
//     if (!response.ok && (response.status === 302 || response.status === 301)) {
//       const loc = response.headers.get("location");
//       if (loc) {
//         console.log("Following redirect manually to:", loc);
//         response = await fetch(new URL(loc, pdfUrl).toString(), {
//           method: "GET",
//           headers,
//           redirect: "follow",
//         });
//       }
//     }

//     if (!response.ok) {
//       throw new Error(`HTTP ${response.status}`);
//     }

//     const contentType = response.headers.get("content-type") || "application/pdf";
//     const ab = await response.arrayBuffer();
//     const buffer = Buffer.from(ab);

//     if (!buffer || buffer.length === 0) {
//       // some servers insist on Range; try one more time without Range
//       console.warn("Empty body with Range; retrying without Range…");
//       const { Range, ...headersNoRange } = headers;
//       const resp2 = await fetch(pdfUrl, {
//         method: "GET",
//         headers: headersNoRange,
//         redirect: "follow",
//       });
//       if (!resp2.ok) throw new Error(`HTTP ${resp2.status} (no-range retry)`);
//       const ab2 = await resp2.arrayBuffer();
//       const buf2 = Buffer.from(ab2);
//       if (!buf2 || buf2.length === 0) throw new Error("Empty PDF body");
//       res.setHeader("Content-Type", contentType);
//       res.setHeader("Cache-Control", "no-store");
//       res.setHeader("Content-Length", buf2.length);
//       return res.send(buf2);
//     }

//     res.setHeader("Content-Type", contentType);
//     res.setHeader("Cache-Control", "no-store");
//     res.setHeader("Content-Length", buffer.length);
//     res.send(buffer);
//   } catch (err) {
//     console.error("Cookie-assisted PDF Fetch Error:", err);
//     res.status(500).json({
//       success: false,
//       error: err.message || "PDF fetch failed",
//     });
//   } finally {
//     try { if (page) await page.close(); } catch {}
//     try { if (browser) await browser.close(); } catch {}
//   }
// });

/* ================= START SERVER (DEV ONLY) ================= */

if (!IS_PROD) {
  app.listen(PORT, () => {
    console.log(`DEV API running at http://localhost:${PORT}`);
  });
}

/* ================= UTILS ================= */

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/* ================= EXPORT FOR VERCEL ================= */

export default app;
