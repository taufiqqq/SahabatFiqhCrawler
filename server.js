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
  let client; // CDP session

  // tiny helper
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    console.log("ENV:", process.env.NODE_ENV);

    // --- Launch Browser (reuse your existing logic) ---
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
        headless: false, // same as your scrape route
        defaultViewport: null,
      });
    }

    page = await browser.newPage();

    // UA + accept
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    );
    await page.setExtraHTTPHeaders({
      "Accept": "application/pdf,application/xhtml+xml,text/html;q=0.9,*/*;q=0.8",
    });

    // (Optional) block heavy resources
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const type = req.resourceType();
      if (["image", "font", "stylesheet"].includes(type)) req.abort();
      else req.continue();
    });

    // 1) Prime same-origin cookies/session
    const ORIGIN_PRIME = "https://www.bnm.gov.my/";
    console.log("Priming origin:", ORIGIN_PRIME);
    await page.goto(ORIGIN_PRIME, { waitUntil: "domcontentloaded", timeout: 60000 });

    // 2) Create a CDP session and enable Network
    client = await page.target().createCDPSession();
    await client.send("Network.enable");

    // If you know the endpoint needs Range, uncomment this to apply to *navigation* request too
    // NOTE: This sets the header for *all* subsequent requests from this page.
    // await client.send("Network.setExtraHTTPHeaders", {
    //   headers: { "Range": "bytes=0-" }
    // });

    // 3) Capture the right responseId for the target PDF request
    let targetRequestId = null;
    let contentTypeSeen = "";
    let statusSeen = 0;

    client.on("Network.responseReceived", (evt) => {
      const resp = evt.response;
      const url = resp.url || "";
      const ctype = (resp.headers && resp.headers["content-type"]) || "";
      // Match the PDF URL (can be strict equality; adjust if redirects)
      if (url === pdfUrl || (url.startsWith(pdfUrl) && /application\/pdf/i.test(ctype))) {
        targetRequestId = evt.requestId;
        contentTypeSeen = ctype;
        statusSeen = resp.status;
        console.log("Matched PDF response:", { url, status: resp.status, contentType: ctype });
      }
    });

    // 4) Trigger the request
    // Prefer navigation first; some servers serve via attachment and goto() returns null
    console.log("Navigating to PDF:", pdfUrl);
    try {
      await page.goto(pdfUrl, { waitUntil: "networkidle2", timeout: 60000 });
    } catch (e) {
      // If navigation throws (e.g., download/attachment), we’ll still catch via Network events
      console.warn("Navigation error (likely attachment):", e.message);
    }

    // Give Chrome a moment to fire network events
    await sleep(200);

    // If we still haven't seen the response, try an iframe load (triggers a normal GET without JS fetch/CORS)
    if (!targetRequestId) {
      console.log("No matching response via navigation, trying iframe injection…");
      await page.evaluate((u) => {
        const ifr = document.createElement("iframe");
        ifr.src = u;
        ifr.style.display = "none";
        document.body.appendChild(ifr);
      }, pdfUrl);

      // Wait up to 10s for responseReceived to fire
      const startedAt = Date.now();
      while (!targetRequestId && Date.now() - startedAt < 10000) {
        await sleep(200);
      }
    }

    if (!targetRequestId) {
      throw new Error("Could not observe PDF response (no requestId).");
    }

    // 5) Read the body via CDP (bypasses CORS/in-page fetch issues)
    const bodyResult = await client.send("Network.getResponseBody", {
      requestId: targetRequestId,
    });

    let buffer;
    if (bodyResult.base64Encoded) {
      buffer = Buffer.from(bodyResult.body, "base64");
    } else {
      // Rare for PDFs, but handle text fallback
      buffer = Buffer.from(bodyResult.body, "utf-8");
    }

    if (!buffer || buffer.length === 0) {
      // Some endpoints demand Range for non-empty content – retry by forcing Range and re-request
      console.warn("Empty body; retrying with Range: bytes=0- …");

      // Set Range header for *subsequent* requests
      await client.send("Network.setExtraHTTPHeaders", {
        headers: { "Range": "bytes=0-" },
      });

      // Trigger again via iframe (so we don’t fight navigation state)
      await page.evaluate((u) => {
        const ifr = document.createElement("iframe");
        ifr.src = u + (u.includes("?") ? "&" : "?") + "_t=" + Date.now();
        ifr.style.display = "none";
        document.body.appendChild(ifr);
      }, pdfUrl);

      // Wait for another response for the same URL
      let retryRequestId = null;
      client.on("Network.responseReceived", (evt) => {
        const resp = evt.response;
        const url = resp.url || "";
        const ctype = (resp.headers && resp.headers["content-type"]) || "";
        if (url.startsWith(pdfUrl) && /application\/pdf/i.test(ctype)) {
          retryRequestId = evt.requestId;
          console.log("Matched PDF response (retry):", { url, status: resp.status, contentType: ctype });
        }
      });

      const retryStart = Date.now();
      while (!retryRequestId && Date.now() - retryStart < 10000) {
        await sleep(200);
      }

      if (!retryRequestId) {
        throw new Error("Retry with Range did not capture a response.");
      }

      const retryBody = await client.send("Network.getResponseBody", {
        requestId: retryRequestId,
      });
      buffer = retryBody.base64Encoded
        ? Buffer.from(retryBody.body, "base64")
        : Buffer.from(retryBody.body, "utf-8");
    }

    if (!buffer || buffer.length === 0) {
      throw new Error("Empty PDF body after CDP strategies");
    }

    // Content type: if we saw it, set it; else default to PDF
    res.setHeader("Content-Type", /pdf/i.test(contentTypeSeen) ? contentTypeSeen : "application/pdf");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", buffer.length);
    res.send(buffer);
  } catch (err) {
    console.error("CDP PDF Fetch Error:", err);
    res.status(500).json({
      success: false,
      error: err.message || "PDF fetch failed",
    });
  } finally {
    try { if (page) await page.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
  }
});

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
